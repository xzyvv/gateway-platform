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
    let len = limiter.clients.lock().len();
    assert!(len <= MAX_TRACKED_CLIENTS, "桶表必须保持有界，实际 {}", len);
    // 新来源仍能正常获得配额
    assert!(limiter.check(ip(250), &m, "/api/status", 2_000).is_ok());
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
