//! 全局限速与规则限速的判定逻辑。
//!
//! 从 `rate_limit.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use crate::web::types::AppState;

use super::load_with_singleflight;

/// 来源桶数量上限：超过时淘汰已过期窗口，避免大量不同来源 IP 撑爆内存。
const MAX_RATE_BUCKETS: usize = 4096;

/// 规则缓存有效期：规则经管理接口变更后最迟 3s 生效，避免每请求读库
const RULES_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(3);

/// 全局限速（每秒、按来源分桶）。返回 true = 放行。
pub(super) fn check_global_limit(
    state: &Arc<AppState>,
    key: Option<std::net::IpAddr>,
    now: u64,
) -> bool {
    let limit = match &state.web.rate_limit_per_sec {
        Some(n) if *n > 0 => *n as u64,
        _ => return true,
    };
    let mut buckets = state.rate_limiter.buckets.lock();
    // 防御性淘汰：桶数异常增长时清理过期窗口，避免内存无界增长。
    if buckets.len() > MAX_RATE_BUCKETS {
        buckets.retain(|_, w| w.window_start == now);
    }
    let entry = buckets.entry(key).or_insert(super::limiter::WindowCounter {
        window_start: now,
        count: 0,
    });
    if entry.window_start != now {
        // 跨窗口：重置为新窗口的首次请求
        entry.window_start = now;
        entry.count = 1;
        true
    } else {
        entry.count = entry.count.saturating_add(1);
        entry.count <= limit
    }
}

/// 规则限速：返回 Some(rule_id) = 被该规则拒绝；None = 放行。
///
/// 语义：
/// - 分钟窗口允许 `limit_per_minute + burst` 次（burst 为短时突发余量）；
/// - 小时窗口允许 `limit_per_hour` 次；
/// - 多条规则命中同一请求时，任一超限即拒（最严生效）。
pub(super) async fn check_rule_limits(
    state: &Arc<AppState>,
    key: Option<std::net::IpAddr>,
    method: &axum::http::Method,
    path: &str,
    now: u64,
) -> Option<String> {
    let rules = load_enabled_rules(state).await;
    if rules.is_empty() {
        return None;
    }
    let minute_window = now / 60;
    let hour_window = now / 3600;
    let mut buckets = state.rate_limiter.rule_buckets.lock();
    // 防御性淘汰：规则 × 客户端组合过多时清理过期窗口
    if buckets.len() > MAX_RATE_BUCKETS {
        buckets.retain(|_, w| w.minute_window == minute_window || w.hour_window == hour_window);
    }
    let mut rejected: Option<String> = None;
    for rule in rules
        .iter()
        .filter(|r| rule_matches(r, method.as_str(), path))
    {
        let entry = buckets.entry((rule.id.clone(), key)).or_default();
        if entry.minute_window != minute_window {
            entry.minute_window = minute_window;
            entry.minute_count = 0;
        }
        if entry.hour_window != hour_window {
            entry.hour_window = hour_window;
            entry.hour_count = 0;
        }
        entry.minute_count = entry.minute_count.saturating_add(1);
        entry.hour_count = entry.hour_count.saturating_add(1);
        let minute_cap = rule.limit_per_minute.saturating_add(rule.burst) as u64;
        if entry.minute_count > minute_cap || entry.hour_count > rule.limit_per_hour as u64 {
            rejected = Some(rule.id.clone());
            // 不 break：其余命中规则的计数照样累计，保证统计口径一致
        }
    }
    rejected
}

/// 规则与请求的匹配判定：`path` 精确匹配或以 `*` 结尾的前缀匹配；`method` 为 `*` 时全命中。
fn rule_matches(rule: &gateway_core::config::RateRule, method: &str, path: &str) -> bool {
    if rule.method != "*" && !rule.method.eq_ignore_ascii_case(method) {
        return false;
    }
    match rule.path.strip_suffix('*') {
        Some(prefix) => path.starts_with(prefix),
        None => path == rule.path,
    }
}

/// 加载启用规则（带 TTL 缓存 + 单飞刷新，避免每请求一次 SQLite 查询）。
/// 缓存读库失败时返回空表（fail-open）并告警——规则存储故障不应阻断业务请求；
/// 但下一次缓存过期后仍会重试，故障恢复后自动生效。
///
/// 缓存命中走同步快路径；缓存过期时把**同步 SQLite 查询挪到 blocking 池**。
/// 原因：`list_enabled_rules` 底层是 `parking_lot` 互斥（无等待超时）+
/// `busy_timeout` 5s。若它跑在 tokio worker 上、而连接被长写事务压住，
/// 多个并发请求会一起把 worker 占满 → 整个运行时停顿，5s 喂狗任务停转
/// 超过 15s 即触发看门狗 `abort()`。
///
/// TTL 过期瞬间的并发刷新由 `load_with_singleflight` 合并为一次查询。
async fn load_enabled_rules(state: &Arc<AppState>) -> Vec<gateway_core::config::RateRule> {
    let limiter = &state.rate_limiter;
    let store = state.platform.rate_rules.clone();
    let (rules, _loaded) = load_with_singleflight(
        &limiter.rules_cache,
        &limiter.rules_refresh_gate,
        RULES_CACHE_TTL,
        move || async move {
            match tokio::task::spawn_blocking(move || store.list_enabled_rules()).await {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    tracing::warn!(
                        "load rate limit rules failed (fail-open this window): {}",
                        e
                    );
                    Vec::new()
                }
                Err(e) => {
                    // blocking 池任务 panic / 取消：同样 fail-open，仅告警
                    tracing::warn!(
                        "load rate limit rules task failed (fail-open this window): {}",
                        e
                    );
                    Vec::new()
                }
            }
        },
    )
    .await;
    rules
}
