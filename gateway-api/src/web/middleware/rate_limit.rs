//! 速率限制中间件：全局固定窗口 + 规则（分钟/小时）限速 + 访问日志旁路写。
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：中间件入口、客户端 IP 提取、TTL 缓存 / 单飞刷新、访问日志缓冲
//! - `limiter`：`RateLimiter` 状态容器（分桶计数 / 规则缓存 / 日志缓冲）
//! - `rules`：全局限速与规则限速判定
//! - `reject`：429 拒绝响应与访问日志入口
//! - `access_log`：访问日志批量落库与刷盘定时器

use std::sync::Arc;

use axum::response::Response;

use crate::web::types::AppState;

mod access_log;
mod limiter;
mod reject;
mod rules;

pub use limiter::RateLimiter;

use reject::{log_access, reject_request};
use rules::{check_global_limit, check_rule_limits};

/// 访问日志写缓冲上限（条）。库变慢/被锁时缓冲会堆积，超过即丢弃并计数，
/// 防止旁路观测数据反噬主流程内存。
const ACCESS_LOG_BUFFER_MAX: usize = 4096;
/// 缓冲达到该条数立即触发一次刷盘（不等定时器）。
const ACCESS_LOG_FLUSH_THRESHOLD: usize = 64;
/// 定时刷盘间隔：低流量下一条日志的最坏落库延迟。
const ACCESS_LOG_FLUSH_INTERVAL: std::time::Duration = std::time::Duration::from_millis(200);

/// 访问日志写缓冲（批量落库，见 `access_log::write_access_log`）。
///
/// 原实现每个 `/api/*` 请求都 `spawn_blocking` 一次并单条 INSERT。SQLite 自动提交下
/// 每条 INSERT 就是一次事务，`synchronous=FULL` 时还要 fsync —— 管理台并发轮询多个
/// 端点时，这些写会在连接互斥后串行，且每次各付一次提交开销（Bug 171）。
///
/// 改为「缓冲 + 批量单事务」：
/// - 请求路径只做一次 `Vec::push`（O(1)，不碰 IO）；
/// - 达到 `ACCESS_LOG_FLUSH_THRESHOLD` 由该请求顺带触发刷盘；
/// - 低流量由懒启动的定时器兜底（`ACCESS_LOG_FLUSH_INTERVAL`），保证日志不会
///   无限期停留在内存里（测试/低频管理台只发一两个请求时也能落库）。
#[derive(Default)]
struct AccessLogBuffer {
    pending: parking_lot::Mutex<Vec<gateway_core::config::ApiAccessLog>>,
    /// 是否已有刷盘任务在跑：避免并发请求各自把同一个缓冲刷一遍（双花/空转）
    flushing: std::sync::atomic::AtomicBool,
    /// 定时器是否已启动（每实例一次）
    ticker_started: std::sync::atomic::AtomicBool,
    /// 因缓冲满而丢弃的条数（观测用）
    dropped: std::sync::atomic::AtomicU64,
}

impl AccessLogBuffer {
    /// 入缓冲；返回是否应「立即」刷盘（达到批量阈值）。
    fn push(&self, entry: gateway_core::config::ApiAccessLog) -> bool {
        let mut pending = self.pending.lock();
        if pending.len() >= ACCESS_LOG_BUFFER_MAX {
            self.dropped
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            return false;
        }
        pending.push(entry);
        pending.len() >= ACCESS_LOG_FLUSH_THRESHOLD
    }

    /// 取走全部待写条目（`mem::take`：保留容量，避免反复分配）
    fn take(&self) -> Vec<gateway_core::config::ApiAccessLog> {
        std::mem::take(&mut *self.pending.lock())
    }

    fn is_empty(&self) -> bool {
        self.pending.lock().is_empty()
    }

    /// 因缓冲满被丢弃的累计条数
    fn dropped(&self) -> u64 {
        self.dropped.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// 复位「正在刷盘」标志。用 RAII 保证 blocking 任务 panic 时也不会把标志永久
/// 卡在 `true`（那会让访问日志从此再也不落库）。
struct FlushInFlight<'a>(&'a std::sync::atomic::AtomicBool);

impl Drop for FlushInFlight<'_> {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}

pub(crate) async fn rate_limit(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let started = std::time::Instant::now();
    let method = req.method().clone();
    let path = req.uri().path().to_string();

    // 仅对 /api/* 生效：静态资源、SPA fallback、/health 探活不参与限速。
    // 否则一次页面加载（数十个静态文件）或高频探活会被 429——典型的自我伤害。
    if !path.starts_with("/api/") {
        return next.run(req).await;
    }

    // P2: 按客户端 IP 分桶；无 ConnectInfo 时归入 None 桶（全局限速兜底）。
    let key = client_ip(
        req.extensions()
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
            .map(|ci| ci.0),
        req.headers()
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok()),
    );

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    // 1. 全局限速（config.web.rate_limit_per_sec，可选）
    if !check_global_limit(&state, key, now) {
        return reject_request(&state, &method, &path, key, started, "global");
    }
    // 2. 规则限速（RateRuleStore 中启用的规则，按路径/方法匹配）
    if let Some(rule_id) = check_rule_limits(&state, key, &method, &path, now).await {
        return reject_request(&state, &method, &path, key, started, &rule_id);
    }

    let response = next.run(req).await;
    // 3. 访问日志：仅记录 /api/*（静态资源与 SPA fallback 无排障价值）
    log_access(
        &state,
        &method,
        &path,
        key,
        started,
        response.status().as_u16(),
    );
    response
}

/// 提取客户端真实 IP：仅当 TCP 对端为回环地址（反代与网关同机）时采纳
/// `X-Forwarded-For` 的**最右一跳**（反代追加的真实客户端地址）；直连场景一律用对端 IP。
///
/// 为什么不无条件信任 XFF：直连部署下任何客户端都能伪造该头，
/// 绕过按 IP 分桶的限流并污染访问日志。回环对端意味着流量来自本机反代，
/// 该反代受同一台机器的运维控制，可信。
///
/// 为什么不取首跳：常见 nginx 配置 `$proxy_add_x_forwarded_for` 会保留客户端
/// 自带的 XFF 并在末尾追加真实 IP（`伪造值, 真实IP`）。若取首跳，攻击者每次
/// 伪造随机 IP 即可绕过限流与登录失败锁定；取最右一跳才是反代实际看到的来源。
pub(crate) fn client_ip(
    peer: Option<std::net::SocketAddr>,
    xff: Option<&str>,
) -> Option<std::net::IpAddr> {
    let peer = peer?;
    if peer.ip().is_loopback() {
        if let Some(last) = xff.and_then(|v| v.rsplit(',').next()) {
            if let Ok(ip) = last.trim().parse::<std::net::IpAddr>() {
                return Some(ip);
            }
        }
    }
    Some(peer.ip())
}

/// 读一次新鲜缓存（TTL 内）；过期/为空返回 None。
fn cached_fresh<T: Clone>(
    cache: &parking_lot::Mutex<Option<(T, std::time::Instant)>>,
    ttl: std::time::Duration,
) -> Option<T> {
    let guard = cache.lock();
    match guard.as_ref() {
        Some((value, at)) if at.elapsed() < ttl => Some(value.clone()),
        _ => None,
    }
}

/// TTL 缓存 + 单飞（singleflight）刷新。
///
/// 语义：
/// - 缓存未过期 → 直接克隆返回，不触达 `load`；
/// - 缓存过期 → 抢到 `gate` 的任务执行 `load` 并回写缓存；其余并发任务在
///   `gate` 上排队，拿到锁后**重新检查**缓存（通常已被前一个任务填新），
///   直接复用，不再各自读库。
///
/// 为什么需要单飞：规则库读是「同步 SQLite 查询 + 无超时的 parking_lot 互斥 +
/// 5s busy_timeout」。缓存 3s 过期的那一刻若有 N 个并发请求，N 次查询会在该
/// 互斥后串行排队，既占满 blocking 池（池线程数有限，被占满后其它
/// `spawn_blocking` 任务全部饥饿），又让尾请求延迟随 N 线性放大。
///
/// 返回 `(值, 本次调用是否真正执行了 load)`；第二个分量供测试与排障使用，
/// 生产路径可忽略。
async fn load_with_singleflight<T, F, Fut>(
    cache: &parking_lot::Mutex<Option<(T, std::time::Instant)>>,
    gate: &tokio::sync::Mutex<()>,
    ttl: std::time::Duration,
    load: F,
) -> (T, bool)
where
    T: Clone,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = T>,
{
    if let Some(hit) = cached_fresh(cache, ttl) {
        return (hit, false);
    }

    // 单飞闸门：同一时刻只允许一个任务真正读库。
    // `_gate` 跨 `load().await` 持有 —— 这正是必须用 tokio 异步锁的原因。
    let _gate = gate.lock().await;

    // 双检：排队期间前一个任务可能已经读库并回填了缓存。
    if let Some(hit) = cached_fresh(cache, ttl) {
        return (hit, false);
    }

    let value = load().await;
    *cache.lock() = Some((value.clone(), std::time::Instant::now()));
    (value, true)
}

#[cfg(test)]
mod tests;
