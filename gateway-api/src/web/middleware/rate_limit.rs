//! 内置被动速率限流中间件（纯内存、无配置项、无管理页面）。
//!
//! 主流工业网关不会为 HTTP 管理面单独设计「访问控制」配置页，因此这里采用
//! 内置分层令牌桶，默认开启、无需现场配置，仅保护 `/api/*` 请求（静态资源、
//! SPA fallback 与 `/health/*` 探活不参与，避免页面加载或探活被误伤）。
//!
//! 分层策略（均按客户端 IP 独立计数，桶容量 = 允许的短时突发，refill = 持续速率）：
//! - 通用 API：突发 120，持续 10 次/秒 —— 覆盖管理台首屏并发拉取与常规轮询；
//! - 写操作（POST/PUT/DELETE/PATCH）：突发 60，持续 5 次/秒 —— 限制批量写/误操作刷写；
//! - 重查询（历史数据查询/导出、日志下载、健康报告）：突发 30，持续 1 次/秒；
//! - 登录尝试：突发 20，持续 0.25 次/秒 —— 在进入 PBKDF2 校验前挡住登录洪水。
//!
//! 加固点：
//! - 仅内存计数，不写 SQLite、不做任何磁盘 IO，不会因磁盘慢/库锁反噬请求路径；
//! - 一次请求命中的所有桶先以副本试算，全部通过才提交扣减，被拒绝请求不消耗任何层令牌；
//! - 桶表有界（最多 4096 个来源），按最近访问时间以 O(log n) 淘汰最久未访问来源，防内存耗尽；
//! - 计时使用进程启动起的单调毫秒时钟，不受 NTP/人工调整系统时间影响；
//! - 无 `ConnectInfo` 的调用方归入 `None` 桶，不放开限制；
//! - 429 响应带 `Retry-After`（按令牌补齐所需秒数向上取整）与稳定业务码 4290，
//!   且日志按秒降频（只在真正打印时推进节流时间），避免被刷接口时反过来刷爆运行日志。
//!
//! 说明：登录失败锁定（按用户名 / IP / 全局失败窗口）在 `api/auth` 中独立维护，
//! 与本中间件叠加生效。

use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::{
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};

use crate::web::error_codes::RATE_LIMITED;
use crate::web::types::AppState;

/// 单个来源同时跟踪的桶表上限；超出后按最近访问时间淘汰最久未访问来源，防止大量来源撑爆内存。
const MAX_TRACKED_CLIENTS: usize = 4096;
/// 拒绝告警日志的最小间隔，避免攻击流量把运行日志刷爆。
const REJECT_LOG_INTERVAL_MS: u64 = 1000;

/// 单个令牌桶的容量与补充速率。
#[derive(Debug, Clone, Copy)]
struct BucketPolicy {
    /// 桶容量（短时突发允许的最大请求数）
    capacity: f64,
    /// 每秒补充令牌数
    refill_per_sec: f64,
}

/// 内置被动限流策略（当前不允许配置，修改需改代码并评审）。
#[derive(Debug, Clone, Copy)]
struct PassiveRatePolicy {
    api: BucketPolicy,
    write: BucketPolicy,
    heavy: BucketPolicy,
    auth: BucketPolicy,
}

impl Default for PassiveRatePolicy {
    fn default() -> Self {
        Self {
            api: BucketPolicy {
                capacity: 120.0,
                refill_per_sec: 10.0,
            },
            write: BucketPolicy {
                capacity: 60.0,
                refill_per_sec: 5.0,
            },
            heavy: BucketPolicy {
                capacity: 30.0,
                refill_per_sec: 1.0,
            },
            auth: BucketPolicy {
                capacity: 20.0,
                refill_per_sec: 0.25,
            },
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Bucket {
    tokens: f64,
    last_ms: u64,
}

impl Bucket {
    fn full(policy: BucketPolicy, now_ms: u64) -> Self {
        Self {
            tokens: policy.capacity,
            last_ms: now_ms,
        }
    }

    /// 取一个令牌；不足时返回按当前补充速率向上取整的等待秒数（>=1）。
    fn take(&mut self, policy: BucketPolicy, now_ms: u64) -> Result<(), u64> {
        let elapsed = now_ms.saturating_sub(self.last_ms);
        if elapsed > 0 {
            self.tokens = (self.tokens + elapsed as f64 * policy.refill_per_sec / 1000.0)
                .min(policy.capacity);
            self.last_ms = now_ms;
        }
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            Ok(())
        } else {
            let deficit = 1.0 - self.tokens;
            let wait_ms = deficit / policy.refill_per_sec * 1000.0;
            let wait_secs = (wait_ms / 1000.0).ceil().max(1.0) as u64;
            Err(wait_secs.min(3600))
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct ClientBuckets {
    api: Bucket,
    write: Bucket,
    heavy: Bucket,
    auth: Bucket,
    last_seen_ms: u64,
}

impl ClientBuckets {
    fn new(now_ms: u64, policy: &PassiveRatePolicy) -> Self {
        Self {
            api: Bucket::full(policy.api, now_ms),
            write: Bucket::full(policy.write, now_ms),
            heavy: Bucket::full(policy.heavy, now_ms),
            auth: Bucket::full(policy.auth, now_ms),
            last_seen_ms: now_ms,
        }
    }
}

/// 来源桶表 + 按 `(last_seen_ms, key)` 排序的访问时间索引（LRU 淘汰 O(log n)）。
#[derive(Default)]
struct LimiterState {
    clients: HashMap<Option<IpAddr>, ClientBuckets>,
    lru: BTreeSet<(u64, Option<IpAddr>)>,
}

/// 被动限流状态容器：每实例独立（挂在 `AppState`），避免多 Router / 测试串扰。
pub struct RateLimiter {
    policy: PassiveRatePolicy,
    state: parking_lot::Mutex<LimiterState>,
    dropped_total: AtomicU64,
}

impl std::fmt::Debug for RateLimiter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RateLimiter")
            .field("policy", &self.policy)
            .field("dropped_total", &self.dropped_total)
            .finish()
    }
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::with_policy(PassiveRatePolicy::default())
    }
}

impl RateLimiter {
    fn with_policy(policy: PassiveRatePolicy) -> Self {
        Self {
            policy,
            state: parking_lot::Mutex::new(LimiterState::default()),
            dropped_total: AtomicU64::new(0),
        }
    }

    /// 累计被限流中间件拒绝的请求数（观测/测试用）。
    pub fn dropped_total(&self) -> u64 {
        self.dropped_total.load(Ordering::Relaxed)
    }

    /// 按请求语义检查各层令牌桶；任一层不足即拒绝并返回建议等待秒数。
    ///
    /// 先在各来源桶的副本上试算，只有所有命中的层都通过才提交，避免被后续层
    /// 拒绝的请求已消耗前面层的令牌（例如登录桶拒绝却扣掉写桶配额）。
    fn check(
        &self,
        key: Option<IpAddr>,
        method: &Method,
        path: &str,
        now_ms: u64,
    ) -> Result<(), u64> {
        let mut guard = self.state.lock();
        let LimiterState { clients, lru } = &mut *guard;

        if !clients.contains_key(&key) && clients.len() >= MAX_TRACKED_CLIENTS {
            // 淘汰最久未访问来源；正常情况下 lru 与 clients 一一对应，兜底避免表无限增长。
            if let Some((_, oldest)) = lru.pop_first() {
                clients.remove(&oldest);
            } else if let Some(oldest) = clients.keys().next().copied() {
                clients.remove(&oldest);
            }
        }

        if let Some(entry) = clients.get_mut(&key) {
            lru.remove(&(entry.last_seen_ms, key));
            entry.last_seen_ms = now_ms;
            lru.insert((now_ms, key));
            let mut trial = *entry;
            let result = consume_buckets(&mut trial, &self.policy, method, path, now_ms);
            if result.is_ok() {
                *entry = trial;
            }
            result
        } else {
            let mut entry = ClientBuckets::new(now_ms, &self.policy);
            let mut trial = entry;
            let result = consume_buckets(&mut trial, &self.policy, method, path, now_ms);
            if result.is_ok() {
                entry = trial;
            }
            clients.insert(key, entry);
            lru.insert((now_ms, key));
            result
        }
    }
}

/// 在来源桶副本上依次计算各层令牌需求；任一层不足时返回各失败层中最大的等待秒数。
/// 由于调用方只在返回 `Ok` 时提交副本，失败请求不会扣减任何层的令牌。
fn consume_buckets(
    buckets: &mut ClientBuckets,
    policy: &PassiveRatePolicy,
    method: &Method,
    path: &str,
    now_ms: u64,
) -> Result<(), u64> {
    let mut retry_after: Option<u64> = None;
    let mut record = |res: Result<(), u64>| {
        if let Err(wait) = res {
            retry_after = Some(retry_after.map_or(wait, |cur: u64| cur.max(wait)));
        }
    };
    // 登录/写/重查询都同时计入通用桶：既限制单类滥用，也限制总量洪水。
    if is_write(method) {
        record(buckets.write.take(policy.write, now_ms));
    }
    if is_heavy_read(method, path) {
        record(buckets.heavy.take(policy.heavy, now_ms));
    }
    if is_auth_attempt(method, path) {
        record(buckets.auth.take(policy.auth, now_ms));
    }
    record(buckets.api.take(policy.api, now_ms));
    match retry_after {
        Some(wait) => Err(wait),
        None => Ok(()),
    }
}

fn is_write(method: &Method) -> bool {
    matches!(method.as_str(), "POST" | "PUT" | "DELETE" | "PATCH")
}

/// 代价较高的只读查询：历史数据查询/导出、日志文件下载、完整健康报告。
fn is_heavy_read(method: &Method, path: &str) -> bool {
    if method.as_str() != "GET" {
        return false;
    }
    path == "/api/history"
        || path.starts_with("/api/history/")
        || path == "/api/diagnostics/logs/download"
        || path == "/api/health/report"
}

/// 登录尝试（在 PBKDF2 校验前先过令牌桶，挡登录洪水）。
fn is_auth_attempt(method: &Method, path: &str) -> bool {
    method.as_str() == "POST" && path.trim_end_matches('/') == "/api/auth/login"
}

/// 提取客户端真实 IP：仅当 TCP 对端为回环地址（反代与网关同机）时采纳
/// `X-Forwarded-For` 的**最右一跳**（反代追加的真实客户端地址）；直连场景一律用对端 IP。
///
/// 为什么不无条件信任 XFF：直连部署下任何客户端都能伪造该头，绕过按 IP 分桶的限流。
/// 为什么不取首跳：常见 nginx 配置 `$proxy_add_x_forwarded_for` 会保留客户端自带的
/// XFF 并在末尾追加真实 IP（`伪造值, 真实IP`），取首跳可被随机伪造绕过限流。
pub(crate) fn client_ip(peer: Option<SocketAddr>, xff: Option<&str>) -> Option<IpAddr> {
    let peer = peer?;
    if peer.ip().is_loopback() {
        if let Some(last) = xff.and_then(|v| v.rsplit(',').next()) {
            if let Ok(ip) = last.trim().parse::<IpAddr>() {
                return Some(ip);
            }
        }
    }
    Some(peer.ip())
}

/// 进程启动起的单调毫秒时钟：避免系统时间被 NTP/人工调整时令牌桶时间倒流或跳变。
fn now_ms() -> u64 {
    static PROCESS_START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    PROCESS_START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

/// 拒绝告警日志降频：每秒最多打印一条（跨实例共享，避免刷接口刷爆日志）。
/// 0 表示尚未打印；只在真正打印时把时间戳推进到 `now_ms`。
static LAST_REJECT_LOG_MS: AtomicU64 = AtomicU64::new(0);

fn should_log_reject_at(slot: &AtomicU64, now_ms: u64) -> bool {
    let now = now_ms.max(1);
    let mut last = slot.load(Ordering::Relaxed);
    loop {
        if last != 0 && now.saturating_sub(last) < REJECT_LOG_INTERVAL_MS {
            return false;
        }
        match slot.compare_exchange_weak(last, now, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return true,
            Err(actual) => last = actual,
        }
    }
}

fn reject_response(
    state: &Arc<AppState>,
    method: &Method,
    path: &str,
    key: Option<IpAddr>,
    retry_after_secs: u64,
    now_ms: u64,
) -> Response {
    state
        .rate_limiter
        .dropped_total
        .fetch_add(1, Ordering::Relaxed);
    if should_log_reject_at(&LAST_REJECT_LOG_MS, now_ms) {
        tracing::warn!(
            "rate limit exceeded: client={:?} ({} {}) retry_after={}s",
            key,
            method,
            path,
            retry_after_secs
        );
    }
    let body = serde_json::json!({
        "code": RATE_LIMITED,
        "message": "too many requests",
        "error": "too many requests",
    });
    (
        StatusCode::TOO_MANY_REQUESTS,
        [(
            axum::http::header::RETRY_AFTER,
            retry_after_secs.to_string(),
        )],
        axum::Json(body),
    )
        .into_response()
}

/// 被动速率限流中间件入口。
pub(crate) async fn rate_limit(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();

    // 仅对 /api/* 生效：静态资源、SPA fallback、/health 探活不参与限速。
    if !path.starts_with("/api/") {
        return next.run(req).await;
    }

    let key = client_ip(
        req.extensions()
            .get::<axum::extract::ConnectInfo<SocketAddr>>()
            .map(|ci| ci.0),
        req.headers()
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok()),
    );
    let now = now_ms();
    if let Err(retry_after) = state.rate_limiter.check(key, &method, &path, now) {
        return reject_response(&state, &method, &path, key, retry_after, now);
    }
    next.run(req).await
}

#[cfg(test)]
mod tests;
