//! 访问日志旁路写：内存缓冲 + 定时/阈值批量落库。
//!
//! 从 `rate_limit.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use crate::web::types::AppState;

use super::{FlushInFlight, RateLimiter, ACCESS_LOG_FLUSH_INTERVAL};

/// 记录访问日志（limited 由调用方场景决定）。
///
/// 请求路径只入内存缓冲（O(1)，不碰 IO）；真正的 SQLite 写入在 blocking 池里
/// 按批完成（见 `spawn_flush_access_logs`）。写失败仅告警，绝不影响请求结果。
pub(super) fn write_access_log(
    state: &Arc<AppState>,
    method: &axum::http::Method,
    path: &str,
    key: Option<std::net::IpAddr>,
    started: std::time::Instant,
    status: u16,
    limited: bool,
) {
    if !path.starts_with("/api/") {
        return;
    }
    let entry = gateway_core::config::ApiAccessLog {
        id: 0,
        ts: chrono::Utc::now().timestamp_millis(),
        method: method.to_string(),
        path: path.to_string(),
        status,
        latency_ms: started.elapsed().as_millis() as u64,
        client_ip: key.map(|ip| ip.to_string()).unwrap_or_else(|| "-".into()),
        limited,
    };
    let limiter = &state.rate_limiter;
    let threshold_reached = limiter.access_logs.push(entry);
    // 懒启动定时器：低频管理台只发一两个请求时，靠它把缓冲刷下去
    ensure_access_log_ticker(state);
    if threshold_reached {
        spawn_flush_access_logs(limiter.clone(), state.platform.rate_rules.clone());
    }
}

/// 懒启动访问日志刷盘定时器（每个 AppState 一次）。
///
/// **用独立 OS 线程而不是 tokio 任务**：定时刷盘的天职是「不依赖调用方继续活动」，
/// 而 tokio 任务只有在 runtime 被调度时才推进 —— 若 runtime 单线程且被同步阻塞
/// （集成测试常用 `std::thread::sleep` 轮询、生产上某个 handler 卡住），定时器就会
/// 饿死，日志无限期停留在内存里。独立线程不受 runtime 调度影响。
///
/// 只持 `Weak<RateLimiter>`：所属 `AppState` 释放后线程在下一个 tick 自然退出，
/// 不会把状态钉在内存里；也不占用 blocking 池（那会让 runtime 关闭时等它收尾）。
fn ensure_access_log_ticker(state: &Arc<AppState>) {
    if state
        .rate_limiter
        .access_logs
        .ticker_started
        .swap(true, std::sync::atomic::Ordering::AcqRel)
    {
        return;
    }
    let weak = Arc::downgrade(&state.rate_limiter);
    let store = state.platform.rate_rules.clone();
    let spawned = std::thread::Builder::new()
        .name("gw-access-log".into())
        .spawn(move || {
            let mut last_dropped = 0u64;
            loop {
                std::thread::sleep(ACCESS_LOG_FLUSH_INTERVAL);
                let Some(limiter) = weak.upgrade() else {
                    break; // 所属 AppState 已释放
                };
                // 缓冲打满意味着库写入跟不上（或卡住）：如实告警，别让丢弃悄无声息
                let dropped = limiter.access_logs.dropped();
                if dropped > last_dropped {
                    tracing::warn!(
                        "api access log buffer full: {} entries dropped this interval (total {})",
                        dropped - last_dropped,
                        dropped
                    );
                    last_dropped = dropped;
                }
                try_flush_access_logs(&limiter, &store);
            }
        });
    if let Err(e) = spawned {
        // 线程起不来只影响「低频兜底」，阈值触发的即时刷盘仍然工作
        tracing::warn!("failed to start access log flush thread: {}", e);
    }
}

/// 尝试把缓冲整批落库（同步执行，调用方负责所在线程）。
///
/// **单飞**：`flushing` 抢不到说明已有刷盘在跑，直接返回；否则并发请求会各自把
/// 同一个缓冲刷一遍（后到者多半取到空批，纯属浪费线程与事务）。
/// 用 RAII 复位标志，任务 panic 也不会让日志永久停止落库。
fn try_flush_access_logs(limiter: &RateLimiter, store: &gateway_core::config::RateRuleStore) {
    if limiter.access_logs.is_empty() {
        return;
    }
    if limiter
        .access_logs
        .flushing
        .swap(true, std::sync::atomic::Ordering::AcqRel)
    {
        return;
    }
    let _inflight = FlushInFlight(&limiter.access_logs.flushing);
    let batch = limiter.access_logs.take();
    if batch.is_empty() {
        return;
    }
    if let Err(e) = store.append_access_logs(&batch) {
        tracing::warn!(
            "append api access log batch ({} rows) failed: {}",
            batch.len(),
            e
        );
    }
}

/// 在 blocking 池里刷一次（请求路径用，key 达到批量阈值时触发）。
fn spawn_flush_access_logs(
    limiter: Arc<RateLimiter>,
    store: Arc<gateway_core::config::RateRuleStore>,
) {
    if limiter.access_logs.is_empty() {
        return;
    }
    tokio::task::spawn_blocking(move || try_flush_access_logs(&limiter, &store));
}
