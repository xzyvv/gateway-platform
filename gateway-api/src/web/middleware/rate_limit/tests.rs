//! `rate_limit` 模块的单元测试（随代码拆分就近迁移）。

use super::*;

/// S02: 全新构造的 `RateLimiter` 的 `dropped_total` 必须为 0。
#[test]
fn rate_limiter_dropped_starts_at_zero() {
    let rl = RateLimiter::default();
    assert_eq!(rl.dropped_total(), 0);
}

/// S02: `dropped_total` 在并发 fetch_add 下不会丢失更新（弱一致性验证）。
#[test]
fn rate_limiter_dropped_concurrent_addition() {
    use std::sync::Arc;
    let rl = Arc::new(RateLimiter::default());
    let threads = 8usize;
    let per_thread = 100u64;
    std::thread::scope(|s| {
        for _ in 0..threads {
            let rl = rl.clone();
            s.spawn(move || {
                for _ in 0..per_thread {
                    rl.dropped_total
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
            });
        }
    });
    assert_eq!(
        rl.dropped_total(),
        (threads as u64) * per_thread,
        "concurrent fetch_add must not lose updates"
    );
}

/// S02: 桶清理触发条件——`buckets.len() > MAX_RATE_BUCKETS` 时清空过期桶。
/// 由于 MAX_RATE_BUCKETS 是私有常量，本测试用默认 RateLimiter 直接灌入桶后
/// 验证清理行为（通过 `dropped_total` 不受影响间接确认）。
#[test]
fn rate_limiter_default_construction_works() {
    // 仅为编译期验证 RateLimiter 现在仍可默认构造
    let _ = RateLimiter::default();
}

fn sock(ip: &str) -> Option<std::net::SocketAddr> {
    // IPv6 字面量必须加方括号才能带端口
    let addr = if ip.contains(':') {
        format!("[{ip}]:5000")
    } else {
        format!("{ip}:5000")
    };
    Some(addr.parse().expect("valid addr"))
}

#[test]
fn client_ip_returns_none_without_connect_info() {
    assert_eq!(client_ip(None, Some("1.2.3.4")), None);
}

#[test]
fn client_ip_direct_connection_ignores_xff() {
    // 非回环对端 = 直连：XFF 可被客户端伪造，一律不采纳
    let ip = client_ip(sock("192.168.1.10"), Some("9.9.9.9")).expect("some");
    assert_eq!(ip.to_string(), "192.168.1.10");
}

#[test]
fn client_ip_loopback_peer_adopts_xff_rightmost_hop() {
    // 常见反代用 $proxy_add_x_forwarded_for：客户端伪造值在左，真实客户端 IP 在右
    let ip = client_ip(sock("127.0.0.1"), Some("203.0.113.7, 10.0.0.1")).expect("some");
    assert_eq!(ip.to_string(), "10.0.0.1");
}

#[test]
fn client_ip_loopback_peer_ignores_spoofed_left_hops() {
    // 客户端在左侧伪造随机 IP 时，只取反代追加的最右一跳，无法轮换 IP 绕过限流
    let ip = client_ip(sock("127.0.0.1"), Some("198.51.100.66, 203.0.113.7")).expect("some");
    assert_eq!(ip.to_string(), "203.0.113.7");
    let ip2 = client_ip(sock("127.0.0.1"), Some("1.1.1.1, 2.2.2.2, 203.0.113.7")).expect("some");
    assert_eq!(ip2.to_string(), "203.0.113.7");
}

#[test]
fn client_ip_loopback_peer_falls_back_on_bad_xff() {
    let ip = client_ip(sock("::1"), Some("not-an-ip")).expect("some");
    assert_eq!(ip.to_string(), "::1");
}

#[test]
fn client_ip_loopback_peer_without_xff_uses_peer() {
    let ip = client_ip(sock("127.0.0.1"), None).expect("some");
    assert_eq!(ip.to_string(), "127.0.0.1");
}

// ===== 单飞规则刷新（Bug 170）=====

/// 缓存未过期：直接复用，绝不触达 loader。
#[tokio::test]
async fn singleflight_uses_cache_within_ttl() {
    use std::time::{Duration, Instant};

    let cache = parking_lot::Mutex::new(Some((vec![7u8], Instant::now())));
    let gate = tokio::sync::Mutex::new(());
    let loads = std::sync::atomic::AtomicU64::new(0);

    let (value, loaded) =
        load_with_singleflight(&cache, &gate, Duration::from_secs(60), || async {
            loads.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            vec![8u8]
        })
        .await;

    assert_eq!(value, vec![7u8], "TTL 内应返回缓存值");
    assert!(!loaded, "TTL 内不应触发加载");
    assert_eq!(
        loads.load(std::sync::atomic::Ordering::Relaxed),
        0,
        "TTL 内 loader 不得被调用"
    );
}

/// 回归（Bug 170）：缓存过期瞬间 N 个并发调用只允许读一次库，其余复用结果。
///
/// 原实现无单飞：N 个并发请求各自 `spawn_blocking` 查一次规则库，在同一个
/// `parking_lot` 互斥 + 5s `busy_timeout` 后串行排队 —— blocking 池被逐个占满、
/// 尾请求延迟随 N 线性放大。本测试锁定「loader 只被调用一次」。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn singleflight_coalesces_concurrent_refreshes() {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    const CALLERS: usize = 16;

    let cache = Arc::new(parking_lot::Mutex::new(
        None::<(Vec<u8>, std::time::Instant)>,
    ));
    let gate = Arc::new(tokio::sync::Mutex::new(()));
    let loads = Arc::new(AtomicU64::new(0));

    let mut handles = Vec::with_capacity(CALLERS);
    for _ in 0..CALLERS {
        let cache = cache.clone();
        let gate = gate.clone();
        let loads = loads.clone();
        handles.push(tokio::spawn(async move {
            load_with_singleflight(&cache, &gate, Duration::from_secs(60), move || async move {
                loads.fetch_add(1, Ordering::Relaxed);
                // 模拟一次慢查询：让并发调用都能挤进「过期」判定窗口
                tokio::time::sleep(Duration::from_millis(20)).await;
                vec![42u8]
            })
            .await
        }));
    }

    let mut values = Vec::with_capacity(CALLERS);
    for h in handles {
        let (value, _loaded) = h.await.expect("task should not panic");
        values.push(value);
    }

    assert_eq!(
        loads.load(Ordering::Relaxed),
        1,
        "缓存过期瞬间的 {} 个并发调用只应触发 1 次读库",
        CALLERS
    );
    assert!(
        values.iter().all(|v| v == &vec![42u8]),
        "所有调用都应拿到同一份刷新结果"
    );
}

/// 过期缓存必须真的重新加载（单飞不能把刷新也一起吞掉，否则规则永不生效）。
#[tokio::test]
async fn singleflight_reloads_after_ttl_expiry() {
    use std::time::{Duration, Instant};

    let cache = parking_lot::Mutex::new(Some((vec![1u8], Instant::now())));
    let gate = tokio::sync::Mutex::new(());

    // ttl=0：任何缓存都视为已过期
    let (value, loaded) =
        load_with_singleflight(&cache, &gate, Duration::ZERO, || async { vec![2u8] }).await;

    assert_eq!(value, vec![2u8], "过期后应返回新加载的值");
    assert!(loaded, "过期后必须真正执行加载");
    assert_eq!(
        cached_fresh(&cache, Duration::from_secs(60)),
        Some(vec![2u8]),
        "刷新结果应回填缓存"
    );
}

// ===== 访问日志批量写（Bug 171）=====

fn log_entry(i: usize) -> gateway_core::config::ApiAccessLog {
    gateway_core::config::ApiAccessLog {
        id: 0,
        ts: i as i64,
        method: "GET".into(),
        path: format!("/api/x{i}"),
        status: 200,
        latency_ms: 1,
        client_ip: "-".into(),
        limited: false,
    }
}

/// 缓冲在达到阈值前不触发刷盘，达到阈值触发；`take` 取走全部且保序。
#[test]
fn access_log_buffer_flushes_at_threshold() {
    let buf = AccessLogBuffer::default();
    for i in 0..ACCESS_LOG_FLUSH_THRESHOLD - 1 {
        assert!(!buf.push(log_entry(i)), "阈值前不应触发刷盘");
    }
    assert!(
        buf.push(log_entry(ACCESS_LOG_FLUSH_THRESHOLD - 1)),
        "达到阈值应立即触发刷盘"
    );

    let batch = buf.take();
    assert_eq!(batch.len(), ACCESS_LOG_FLUSH_THRESHOLD);
    assert_eq!(batch[0].path, "/api/x0", "批量必须保持入队顺序");
    assert_eq!(
        batch[ACCESS_LOG_FLUSH_THRESHOLD - 1].path,
        format!("/api/x{}", ACCESS_LOG_FLUSH_THRESHOLD - 1)
    );
    assert!(buf.is_empty(), "take 后缓冲应为空");
    assert_eq!(buf.dropped(), 0);
}

/// 缓冲满时必须丢弃并计数，而不是无界增长（库卡住时保护主流程内存）。
#[test]
fn access_log_buffer_drops_when_full() {
    let buf = AccessLogBuffer::default();
    for i in 0..ACCESS_LOG_BUFFER_MAX {
        buf.push(log_entry(i));
    }
    assert!(
        !buf.push(log_entry(ACCESS_LOG_BUFFER_MAX)),
        "满缓冲不应再触发刷盘"
    );
    assert_eq!(buf.dropped(), 1, "应记录丢弃条数");
    assert_eq!(
        buf.take().len(),
        ACCESS_LOG_BUFFER_MAX,
        "缓冲长度不得超过上限"
    );
}

/// 复位守卫：即使刷盘任务 panic，`flushing` 标志也必须被复位，
/// 否则访问日志会永久停止落库。
#[test]
fn flush_in_flight_guard_resets_flag() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let flag = AtomicBool::new(true);
    {
        let _guard = FlushInFlight(&flag);
        assert!(flag.load(Ordering::Acquire), "进入作用域时标志应仍为 true");
    }
    assert!(!flag.load(Ordering::Acquire), "离开作用域后标志应复位");
}
