//! 被动速率限流单元测试：令牌桶、分层策略、来源隔离、有界桶表与 IP 提取。

use super::*;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};

fn ip(last: u8) -> Option<IpAddr> {
    Some(IpAddr::V4(Ipv4Addr::new(10, 0, 0, last)))
}

fn sock(ip: &str) -> Option<SocketAddr> {
    let addr = if ip.contains(':') {
        format!("[{ip}]:5000")
    } else {
        format!("{ip}:5000")
    };
    Some(addr.parse().expect("valid addr"))
}

fn small_policy() -> PassiveRatePolicy {
    PassiveRatePolicy {
        api: BucketPolicy {
            capacity: 5.0,
            refill_per_sec: 10.0,
        },
        write: BucketPolicy {
            capacity: 2.0,
            refill_per_sec: 1.0,
        },
        heavy: BucketPolicy {
            capacity: 2.0,
            refill_per_sec: 1.0,
        },
        auth: BucketPolicy {
            capacity: 2.0,
            refill_per_sec: 0.5,
        },
    }
}

#[test]
fn token_bucket_allows_burst_then_rejects_with_retry_after() {
    let policy = BucketPolicy {
        capacity: 2.0,
        refill_per_sec: 1.0,
    };
    let mut b = Bucket::full(policy, 1_000);
    assert!(b.take(policy, 1_000).is_ok());
    assert!(b.take(policy, 1_000).is_ok());
    assert_eq!(b.take(policy, 1_000), Err(1));
    // 过 1 秒补 1 个令牌后恢复放行
    assert!(b.take(policy, 2_000).is_ok());
    // 再过 500ms 只补半个令牌，不足 1 个 → 仍需等 1 秒
    assert_eq!(b.take(policy, 2_500), Err(1));
}

#[test]
fn token_bucket_refill_is_capped_at_capacity() {
    let policy = BucketPolicy {
        capacity: 2.0,
        refill_per_sec: 10.0,
    };
    let mut b = Bucket::full(policy, 0);
    // 空闲很久后最多仍只有 2 个突发令牌
    assert!(b.take(policy, 60_000).is_ok());
    assert!(b.take(policy, 60_000).is_ok());
    assert!(b.take(policy, 60_000).is_err());
}

#[test]
fn api_bucket_limits_burst_and_refills_over_time() {
    let limiter = RateLimiter::with_policy(small_policy());
    let m = Method::GET;
    for _ in 0..5 {
        assert!(limiter.check(ip(1), &m, "/api/status", 1_000).is_ok());
    }
    assert!(limiter.check(ip(1), &m, "/api/status", 1_000).is_err());
    // 10 次/秒：过 100ms 补 1 个令牌
    assert!(limiter.check(ip(1), &m, "/api/status", 1_100).is_ok());
    assert!(limiter.check(ip(1), &m, "/api/status", 1_100).is_err());
}

#[test]
fn clients_are_isolated_by_ip() {
    let limiter = RateLimiter::with_policy(small_policy());
    let m = Method::GET;
    for _ in 0..5 {
        assert!(limiter.check(ip(1), &m, "/api/status", 1_000).is_ok());
    }
    assert!(limiter.check(ip(1), &m, "/api/status", 1_000).is_err());
    // 另一个来源独立计数，不受影响
    assert!(limiter.check(ip(2), &m, "/api/status", 1_000).is_ok());
}

#[test]
fn write_requests_have_stricter_bucket_than_reads() {
    let limiter = RateLimiter::with_policy(small_policy());
    let m = Method::POST;
    assert!(limiter.check(ip(1), &m, "/api/config", 1_000).is_ok());
    assert!(limiter.check(ip(1), &m, "/api/config", 1_000).is_ok());
    // 写桶只有 2 个突发令牌，第 3 个写请求被拒（此时通用读桶仍有余额）
    assert!(limiter.check(ip(1), &m, "/api/config", 1_000).is_err());
    // 读请求不消耗写桶，仍可放行
    assert!(limiter
        .check(ip(1), &Method::GET, "/api/status", 1_000)
        .is_ok());
}

#[test]
fn heavy_reads_are_classified_and_limited() {
    let limiter = RateLimiter::with_policy(small_policy());
    let m = Method::GET;
    for _ in 0..2 {
        assert!(limiter
            .check(ip(1), &m, "/api/history/query", 1_000)
            .is_ok());
    }
    assert!(limiter
        .check(ip(1), &m, "/api/history/export", 1_000)
        .is_err());
    // 普通读接口不受重查询桶影响
    assert!(limiter.check(ip(1), &m, "/api/status", 1_000).is_ok());
    // 日志下载与健康报告同属重查询（各自独立来源，便于验证分类）
    assert!(limiter
        .check(ip(2), &m, "/api/diagnostics/logs/download", 1_000)
        .is_ok());
    assert!(limiter
        .check(ip(2), &m, "/api/diagnostics/logs/download", 1_000)
        .is_ok());
    assert!(limiter
        .check(ip(2), &m, "/api/diagnostics/logs/download", 1_000)
        .is_err());
    assert!(limiter
        .check(ip(3), &m, "/api/health/report", 1_000)
        .is_ok());
    assert!(limiter
        .check(ip(3), &m, "/api/health/report", 1_000)
        .is_ok());
    assert!(limiter
        .check(ip(3), &m, "/api/health/report", 1_000)
        .is_err());
}

#[test]
fn login_attempts_have_dedicated_stricter_bucket() {
    let mut policy = small_policy();
    // 放宽通用/写桶，确保第 3 次登录被拒来自独立的登录桶
    policy.api.capacity = 10.0;
    policy.write.capacity = 10.0;
    let limiter = RateLimiter::with_policy(policy);
    let m = Method::POST;
    assert!(limiter.check(ip(1), &m, "/api/auth/login", 1_000).is_ok());
    assert!(limiter.check(ip(1), &m, "/api/auth/login", 1_000).is_ok());
    assert!(limiter.check(ip(1), &m, "/api/auth/login", 1_000).is_err());
    // 其他普通读写请求仍可使用各自桶余额
    assert!(limiter.check(ip(1), &m, "/api/config", 1_000).is_ok());
    assert!(limiter
        .check(ip(1), &Method::GET, "/api/status", 1_000)
        .is_ok());
}

#[test]
fn rejected_auth_attempt_does_not_consume_write_tokens() {
    let mut policy = small_policy();
    policy.api.capacity = 10.0;
    policy.write.capacity = 3.0;
    policy.auth.capacity = 2.0;
    let limiter = RateLimiter::with_policy(policy);
    let m = Method::POST;
    assert!(limiter.check(ip(1), &m, "/api/auth/login", 1_000).is_ok());
    assert!(limiter.check(ip(1), &m, "/api/auth/login", 1_000).is_ok());
    // 第 3 次登录被 auth 桶拒绝：不应扣减 write 令牌
    assert!(limiter.check(ip(1), &m, "/api/auth/login", 1_000).is_err());
    assert!(
        limiter.check(ip(1), &m, "/api/config", 1_000).is_ok(),
        "被拒登录不得消耗写桶令牌"
    );
    // 写桶的最后一个令牌已被上一条合法写请求用完
    assert!(limiter.check(ip(1), &m, "/api/config", 1_000).is_err());
}

#[test]
fn rejected_api_request_does_not_consume_write_tokens() {
    let mut policy = small_policy();
    policy.api.capacity = 2.0;
    policy.api.refill_per_sec = 10.0;
    policy.write.capacity = 1.0;
    policy.write.refill_per_sec = 0.001;
    let limiter = RateLimiter::with_policy(policy);
    let get = Method::GET;
    assert!(limiter.check(ip(1), &get, "/api/status", 1_000).is_ok());
    assert!(limiter.check(ip(1), &get, "/api/status", 1_000).is_ok());
    // 通用桶已耗尽：该写请求失败，但不得消耗 write 桶令牌
    assert!(limiter
        .check(ip(1), &Method::POST, "/api/config", 1_000)
        .is_err());
    // 100ms 后 api 桶补 1 个令牌；若上一步白扣了 write 令牌，这里会失败
    assert!(limiter
        .check(ip(1), &Method::POST, "/api/config", 1_100)
        .is_ok());
}

#[test]
fn reject_log_throttle_only_advances_when_logging() {
    let slot = std::sync::atomic::AtomicU64::new(0);
    // 首次拒绝（含单调时钟初始为 0 的场景）必须打印一次
    assert!(should_log_reject_at(&slot, 0));
    // 持续高频拒绝：未打印的请求不得刷新节流时间戳
    for t in [100, 500, 999, 1_000] {
        assert!(!should_log_reject_at(&slot, t), "t={t} 不应重复打印");
    }
    // 距首次打印满 1s 后恢复打印
    assert!(should_log_reject_at(&slot, 1_001));
    assert!(!should_log_reject_at(&slot, 1_500));
}

#[test]
fn missing_connect_info_is_still_limited() {
    let limiter = RateLimiter::with_policy(small_policy());
    let m = Method::GET;
    for _ in 0..5 {
        assert!(limiter.check(None, &m, "/api/status", 1_000).is_ok());
    }
    assert!(limiter.check(None, &m, "/api/status", 1_000).is_err());
}

#[test]
fn bucket_map_is_bounded_under_many_sources() {
    let limiter = RateLimiter::with_policy(small_policy());
    let m = Method::GET;
    // 灌满上限后继续引入新来源：桶表不得无限增长
    for i in 0..(MAX_TRACKED_CLIENTS as u32 + 50) {
        let key = Some(IpAddr::V4(Ipv4Addr::from(0x0a00_0000 + i)));
        assert!(limiter
            .check(key, &m, "/api/status", 1_000 + i as u64)
            .is_ok());
    }
    let len = limiter.state.lock().clients.len();
    assert!(len <= MAX_TRACKED_CLIENTS, "桶表必须保持有界，实际 {}", len);
    // 新来源仍能正常获得配额
    let new_key = Some(IpAddr::V4(Ipv4Addr::new(10, 255, 255, 254)));
    assert!(limiter.check(new_key, &m, "/api/status", 10_000).is_ok());
    let state = limiter.state.lock();
    assert_eq!(state.clients.len(), MAX_TRACKED_CLIENTS);
    assert_eq!(state.lru.len(), state.clients.len());
}

#[test]
fn eviction_removes_least_recently_seen_source() {
    let limiter = RateLimiter::with_policy(small_policy());
    let m = Method::GET;
    for i in 0..MAX_TRACKED_CLIENTS {
        let key = Some(IpAddr::V4(Ipv4Addr::from(0x0a00_0000 + i as u32)));
        assert!(limiter
            .check(key, &m, "/api/status", 1_000 + i as u64)
            .is_ok());
    }
    let touched = Some(IpAddr::V4(Ipv4Addr::from(0x0a00_0000u32)));
    let stale_oldest = Some(IpAddr::V4(Ipv4Addr::from(0x0a00_0001u32)));
    // 刷新最早插入的来源，使其不再是最久未访问
    assert!(limiter.check(touched, &m, "/api/status", 10_000).is_ok());
    let new_key = Some(IpAddr::V4(Ipv4Addr::new(10, 255, 255, 255)));
    assert!(limiter.check(new_key, &m, "/api/status", 10_001).is_ok());
    let state = limiter.state.lock();
    assert_eq!(state.clients.len(), MAX_TRACKED_CLIENTS);
    assert!(
        state.clients.contains_key(&touched),
        "最近访问的来源不应被淘汰"
    );
    assert!(state.clients.contains_key(&new_key));
    assert!(
        !state.clients.contains_key(&stale_oldest),
        "应淘汰最久未访问的来源"
    );
    assert_eq!(state.lru.len(), state.clients.len());
}

#[test]
fn client_ip_returns_none_without_connect_info() {
    assert_eq!(client_ip(None, Some("1.2.3.4")), None);
}

#[test]
fn client_ip_direct_connection_ignores_xff() {
    let ip = client_ip(sock("192.168.1.10"), Some("9.9.9.9")).expect("some");
    assert_eq!(ip.to_string(), "192.168.1.10");
}

#[test]
fn client_ip_loopback_peer_adopts_xff_rightmost_hop() {
    let ip = client_ip(sock("127.0.0.1"), Some("203.0.113.7, 10.0.0.1")).expect("some");
    assert_eq!(ip.to_string(), "10.0.0.1");
}

#[test]
fn client_ip_loopback_peer_ignores_spoofed_left_hops() {
    let ip = client_ip(sock("127.0.0.1"), Some("198.51.100.66, 203.0.113.7")).expect("some");
    assert_eq!(ip.to_string(), "203.0.113.7");
    let ip2 = client_ip(sock("127.0.0.1"), Some("1.1.1.1, 2.2.2.2, 203.0.113.7")).expect("some");
    assert_eq!(ip2.to_string(), "203.0.113.7");
}

#[test]
fn client_ip_loopback_invalid_xff_falls_back_to_peer() {
    let ip = client_ip(sock("127.0.0.1"), Some("not-an-ip")).expect("some");
    assert_eq!(ip.to_string(), "127.0.0.1");
    let ip2 = client_ip(sock("127.0.0.1"), None).expect("some");
    assert_eq!(ip2.to_string(), "127.0.0.1");
}

#[test]
fn client_ip_ipv6_loopback_peer_adopts_xff_rightmost_hop() {
    let ip = client_ip(sock("::1"), Some("203.0.113.9, 2001:db8::1")).expect("some");
    assert_eq!(ip.to_string(), "2001:db8::1");
}

/// 生产策略参数守护：默认策略必须覆盖正常管理台并发拉取（数十个 GET），
/// 且写操作、重查询、登录必须比普通读更严格。
#[test]
fn default_policy_keeps_read_generous_and_specialized_tiers_stricter() {
    let p = PassiveRatePolicy::default();
    assert!(p.api.capacity >= 100.0, "通用读突发容量过低");
    assert!(p.write.capacity <= p.api.capacity);
    assert!(p.heavy.capacity <= p.api.capacity);
    assert!(p.auth.capacity <= p.api.capacity);
    assert!(p.write.refill_per_sec < p.api.refill_per_sec);
    assert!(p.heavy.refill_per_sec < p.api.refill_per_sec);
    assert!(p.auth.refill_per_sec < p.api.refill_per_sec);
    for b in [p.api, p.write, p.heavy, p.auth] {
        assert!(b.capacity >= 1.0 && b.refill_per_sec > 0.0);
    }
}
