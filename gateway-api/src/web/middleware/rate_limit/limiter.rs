//! `RateLimiter` 状态容器：分桶计数、规则缓存句柄、访问日志缓冲。
//!
//! 从 `rate_limit.rs` 拆出（C24 行数预算），行为不变。

/// 单个来源的固定窗口计数
#[derive(Debug, Clone, Copy)]
pub(super) struct WindowCounter {
    /// 当前窗口起始时间戳（UNIX 秒）
    pub(super) window_start: u64,
    /// 当前窗口请求计数
    pub(super) count: u64,
}

/// 单条限流规则在某客户端上的双窗口计数（分钟 + 小时）
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct RuleWindowCounter {
    pub(super) minute_window: u64,
    pub(super) minute_count: u64,
    pub(super) hour_window: u64,
    pub(super) hour_count: u64,
}

/// 按调用方标识（客户端 IP）分桶的固定窗口限速状态。
///
/// P2 修复：原实现是「全进程单一计数器」——任何单个客户端刷接口都会把
/// 全局配额一并耗尽，等效于对其他客户端拒绝服务。改为按客户端 IP 分桶：
/// 每个来源独立计数、互不影响。
///
/// 无 `ConnectInfo`（如集成测试用 `app.oneshot()` 直接驱动 Router）时统一
/// 归入 `None` 桶，退化为单一全局限速——与旧行为一致，保证既有测试兼容。
///
/// 计数器挂在 AppState（Arc 共享），避免多 Router / 多实例之间原子串扰。
///
/// S02: 内置 `dropped_total` 计数器——`rate_limit` 中间件在拒绝请求时
/// `fetch_add(1)`，用于 `/api/metrics` 暴露 `api_rate_limit_dropped_total`
/// 趋势指标。运维可据此发现「某来源持续触发限速」而无需翻日志。
/// `RateLimiter` 不实现 `Clone`：`Mutex` 与 `AtomicU64` 均为内部状态，
/// 不存在有意义的所有权复制语义。共享通过外部 `Arc<RateLimiter>` 完成
/// （见 `web::AppState::rate_limiter`），且 `Arc<T>` 本身就实现 `Clone`。
pub struct RateLimiter {
    pub(super) buckets:
        parking_lot::Mutex<std::collections::HashMap<Option<std::net::IpAddr>, WindowCounter>>,
    /// S02: 累计被限速中间件拒绝的请求数（按全部来源累加，不分 IP）
    pub(super) dropped_total: std::sync::atomic::AtomicU64,
    /// 按规则分桶的窗口计数：key = (rule_id, client_ip)，内含分钟/小时两个固定窗口
    pub(super) rule_buckets: parking_lot::Mutex<
        std::collections::HashMap<(String, Option<std::net::IpAddr>), RuleWindowCounter>,
    >,
    /// 启用规则缓存：避免每请求一次 SQLite 查询。TTL 内直接复用。
    pub(super) rules_cache:
        parking_lot::Mutex<Option<(Vec<gateway_core::config::RateRule>, std::time::Instant)>>,
    /// 规则刷新闸门（单飞 / singleflight）。
    ///
    /// 缓存过期瞬间若并发 N 个请求同时进入，原实现会各自 `spawn_blocking` 查一次
    /// 规则库 —— N 次串行化在同一个 `parking_lot` 互斥 + 5s `busy_timeout` 后面，
    /// 既拖垮 blocking 池（池线程被逐个占满），又让尾请求耗时随 N 线性增长。
    /// 加本闸门后：同一时刻只有一个任务真正读库，其余在闸门上排队，拿到锁后
    /// 发现缓存已被填新、直接复用。
    ///
    /// 用 `tokio::sync::Mutex` 而非 `parking_lot`：需要**跨 await 持有**（等待
    /// blocking 池返回查询结果），`parking_lot` 的锁 guard 不是 Send 且阻塞线程。
    pub(super) rules_refresh_gate: tokio::sync::Mutex<()>,
    /// 访问日志写缓冲（批量落库，避免每请求一次事务 + fsync）
    pub(super) access_logs: super::AccessLogBuffer,
}

impl std::fmt::Debug for RateLimiter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RateLimiter")
            .field("buckets", &"<Mutex<HashMap>>")
            .field("dropped_total", &self.dropped_total)
            .finish()
    }
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self {
            buckets: parking_lot::Mutex::new(std::collections::HashMap::new()),
            dropped_total: std::sync::atomic::AtomicU64::new(0),
            rule_buckets: parking_lot::Mutex::new(std::collections::HashMap::new()),
            rules_cache: parking_lot::Mutex::new(None),
            rules_refresh_gate: tokio::sync::Mutex::new(()),
            access_logs: super::AccessLogBuffer::default(),
        }
    }
}

impl RateLimiter {
    /// S02: 累计被拒绝的请求数（供 /api/metrics 读取）。
    pub fn dropped_total(&self) -> u64 {
        self.dropped_total
            .load(std::sync::atomic::Ordering::Relaxed)
    }
}
