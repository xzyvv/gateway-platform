//! 带 Webhook 的北向定向压测（T4-2 决策依据）。
//!
//! 目的：验证「慢 connector 是否会跨批阻塞」——即 Webhook 的 outbox 写盘是否会把
//! `NorthDispatcher::fanout` 拖住，进而让 NorthFeed 积压、反压采集。
//!
//! 装配与生产同构，零新增基建：
//! - 真实 `WebhookClient`（含真实 outbox SQLite）注册进真实 `NorthDispatcher`；
//! - 本地 HTTP 桩承接 POST，可配置响应延迟，模拟「慢端点」；
//! - 真实采集农场（Modbus RTU 节流串口桩）经真实 Pipeline 投递 NorthFeed。
//!
//! 证据口径：
//! - `gateway_north_connector_publish_*{connector="webhook"}`：fanout 实际等待时间；
//! - `gateway_north_webhook_outbox_persist_*`：outbox 单片写盘时间；
//! - `gateway_north_feed_backpressure_events_total` / `pending_batches`：是否反压；
//! - HTTP 桩实收请求数：数据是否真的走到端点。
//!
//! 运行：
//! ```text
//! cargo test -p gateway-core --test load load_webhook_head_of_line_soak -- --ignored --test-threads=1 --nocapture
//! ```
//! 规模沿用 `LOAD_*`；另可设 `WEBHOOK_SOAK_SECS`、`WEBHOOK_STUB_DELAY_MS`。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use gateway_core::config::WebhookConfig;
use gateway_core::north::mqtt::outbox::OutboxStore;
use gateway_core::north::webhook::WebhookClient;
use gateway_core::north::{NorthConnector, NorthDispatcher};

use super::farm::{Farm, FarmSpec};

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// 本地 HTTP 桩：读完整请求（含 body）后按配置延迟返回 200，并计数。
///
/// 延迟模拟慢端点，用来区分「HTTP 慢」与「outbox 写盘慢」：flush 是独立任务，
/// HTTP 延迟不应出现在 fanout 的 publish 耗时里。
struct HttpStub {
    addr: std::net::SocketAddr,
    requests: Arc<AtomicU64>,
    _handle: tokio::task::JoinHandle<()>,
}

impl HttpStub {
    async fn start(delay: Duration) -> Self {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("webhook stub bind");
        let addr = listener.local_addr().expect("webhook stub addr");
        let requests = Arc::new(AtomicU64::new(0));
        let counter = requests.clone();

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let counter = counter.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::with_capacity(8192);
                    let mut tmp = [0u8; 4096];
                    let header_end = loop {
                        match stream.read(&mut tmp).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&tmp[..n]),
                        }
                        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                            break pos + 4;
                        }
                        // 非 HTTP 或超长头部：直接断开，避免测试挂死。
                        if buf.len() > 1 << 20 {
                            return;
                        }
                    };
                    let content_length = String::from_utf8_lossy(&buf[..header_end])
                        .to_ascii_lowercase()
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:").map(str::trim))
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(0);
                    while buf.len() < header_end + content_length {
                        match stream.read(&mut tmp).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&tmp[..n]),
                        }
                    }
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    counter.fetch_add(1, Ordering::Relaxed);
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        Self {
            addr,
            requests,
            _handle: handle,
        }
    }

    fn url(&self) -> String {
        format!("http://{}/hook", self.addr)
    }

    fn requests(&self) -> u64 {
        self.requests.load(Ordering::Relaxed)
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// 从 Prometheus 文本里取某条指标的值（精确匹配指标名 + 标签前缀）。
fn metric_value(text: &str, key: &str) -> Option<f64> {
    text.lines()
        .filter(|line| !line.starts_with('#'))
        .find_map(|line| {
            let (name, value) = line.rsplit_once(' ')?;
            if name == key {
                value.parse().ok()
            } else {
                None
            }
        })
}

/// 定向压测：真实 Webhook 参与 fanout 时，跨批是否被 outbox 写盘拖住。
///
/// 结论判据（同时打印实测值）：
/// - `publish` / `persist` 平均耗时远小于采集批间隔；
/// - `persist` 最大值有界，结束后 `active=0`；
/// - `backpressure_events=0` 且 `pending_batches` 收干到 0；
/// - HTTP 桩实收请求 > 0（数据真实送达，而不是只写 outbox）。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "T4-2 Webhook 定向压测，手动运行：cargo test -p gateway-core --test load load_webhook_head_of_line_soak -- --ignored --test-threads=1 --nocapture"]
async fn load_webhook_head_of_line_soak() {
    let spec = FarmSpec::from_env();
    let secs = env_u64("WEBHOOK_SOAK_SECS", env_u64("LOAD_SOAK_SECS", 30));
    let stub_delay = Duration::from_millis(env_u64("WEBHOOK_STUB_DELAY_MS", 200));

    let mut farm = Farm::build(spec).await;
    let feed_tx = farm.north_tx.clone().expect("north feed sender probe");
    let north_rx = farm.north_rx.take().expect("north feed receiver");

    let stub = HttpStub::start(stub_delay).await;
    let outbox_dir = tempfile::tempdir().expect("outbox tempdir");
    let outbox = OutboxStore::open(&outbox_dir.path().join("outbox.db")).expect("outbox open");
    let webhook_cfg = WebhookConfig {
        enabled: true,
        url: stub.url(),
        batch_size: 100,
        interval_ms: 200,
        max_retries: 2,
        ..WebhookConfig::default()
    };
    let webhook = Arc::new(WebhookClient::new(
        webhook_cfg,
        outbox,
        farm.metrics.clone(),
    ));

    // flush 循环独立运行：HTTP 慢只影响 flush，不进入 fanout 路径。
    let webhook_run = tokio::spawn({
        let webhook = webhook.clone();
        async move { webhook.run().await }
    });

    // 与生产一致：真实 NorthDispatcher 消费 NorthFeed，Webhook 是唯一的 feed connector。
    let dispatcher = NorthDispatcher::new(north_rx);
    dispatcher.register_connector(webhook.clone() as Arc<dyn NorthConnector>);
    let dispatcher_run = tokio::spawn({
        let dispatcher = dispatcher.clone();
        async move { dispatcher.run().await }
    });

    farm.start();
    let started = Instant::now();
    let collect_t0 = farm.metrics.collect.collect_total.load(Ordering::Relaxed);
    let fail_t0 = farm
        .metrics
        .collect
        .collect_failures
        .load(Ordering::Relaxed);
    let decode_t0 = farm
        .metrics
        .collect
        .protocol_decode_errors
        .load(Ordering::Relaxed);

    tokio::time::sleep(Duration::from_secs(secs)).await;

    let collect_delta = farm
        .metrics
        .collect
        .collect_total
        .load(Ordering::Relaxed)
        .saturating_sub(collect_t0);
    let failures = farm
        .metrics
        .collect
        .collect_failures
        .load(Ordering::Relaxed)
        .saturating_sub(fail_t0);
    let decode_errors = farm
        .metrics
        .collect
        .protocol_decode_errors
        .load(Ordering::Relaxed)
        .saturating_sub(decode_t0);

    farm.stop().await;
    // 给 pipeline 排空、dispatcher 消费完最后一批、webhook 写盘收尾留出时间。
    tokio::time::sleep(Duration::from_secs(2)).await;

    let text = dispatcher.prometheus_lines();
    let feed = feed_tx.stats();
    let elapsed = started.elapsed().as_secs_f64();

    webhook.stop().await;
    let stopped = tokio::time::timeout(Duration::from_secs(10), webhook_run).await;
    dispatcher_run.abort();

    let label = "{connector=\"webhook\"}";
    let publish_calls = metric_value(
        &text,
        &format!("gateway_north_connector_publish_calls_total{label}"),
    )
    .unwrap_or(0.0);
    let publish_errors = metric_value(
        &text,
        &format!("gateway_north_connector_publish_errors_total{label}"),
    )
    .unwrap_or(0.0);
    let publish_total = metric_value(
        &text,
        &format!("gateway_north_connector_publish_duration_seconds_total{label}"),
    )
    .unwrap_or(0.0);
    let publish_max = metric_value(
        &text,
        &format!("gateway_north_connector_publish_max_duration_seconds{label}"),
    )
    .unwrap_or(0.0);
    let publish_active = metric_value(
        &text,
        &format!("gateway_north_connector_publish_active{label}"),
    )
    .unwrap_or(0.0);

    let persist_calls = metric_value(
        &text,
        "gateway_north_webhook_outbox_persist_calls_total{connector=\"webhook\"}",
    )
    .unwrap_or(0.0);
    let persist_errors = metric_value(
        &text,
        "gateway_north_webhook_outbox_persist_errors_total{connector=\"webhook\"}",
    )
    .unwrap_or(0.0);
    let persist_total = metric_value(
        &text,
        "gateway_north_webhook_outbox_persist_duration_seconds_total{connector=\"webhook\"}",
    )
    .unwrap_or(0.0);
    let persist_max = metric_value(
        &text,
        "gateway_north_webhook_outbox_persist_max_duration_seconds{connector=\"webhook\"}",
    )
    .unwrap_or(0.0);
    let persist_active = metric_value(
        &text,
        "gateway_north_webhook_outbox_persist_active{connector=\"webhook\"}",
    )
    .unwrap_or(0.0);
    let cleanup_max = metric_value(
        &text,
        "gateway_north_webhook_outbox_cleanup_max_duration_seconds{connector=\"webhook\"}",
    )
    .unwrap_or(0.0);

    let publish_avg_ms = if publish_calls > 0.0 {
        publish_total / publish_calls * 1000.0
    } else {
        0.0
    };
    let persist_avg_ms = if persist_calls > 0.0 {
        persist_total / persist_calls * 1000.0
    } else {
        0.0
    };

    println!(
        "规模: {} 总线 × {} 点 = {} 点, {} baud, interval={}s, 时长 {:.1}s, 端点延迟 {}ms",
        farm.spec.buses,
        farm.spec.points_per_bus,
        farm.total_points(),
        farm.spec.baud,
        farm.spec.interval_secs,
        elapsed,
        stub_delay.as_millis(),
    );
    println!(
        "采集: {} 事务 ({:.1}/s) | 失败 {} | 解码错误 {}",
        collect_delta,
        collect_delta as f64 / elapsed.max(1e-6),
        failures,
        decode_errors
    );
    println!(
        "webhook fanout: calls={} errors={} avg={:.3}ms max={:.3}ms active={}",
        publish_calls,
        publish_errors,
        publish_avg_ms,
        publish_max * 1000.0,
        publish_active
    );
    println!(
        "outbox persist: calls={} errors={} avg={:.3}ms max={:.3}ms active={} | cleanup max={:.3}ms",
        persist_calls,
        persist_errors,
        persist_avg_ms,
        persist_max * 1000.0,
        persist_active,
        cleanup_max * 1000.0
    );
    println!(
        "NorthFeed: sent={} 批/{} 点, pending={} 批/{} 点, 背压事件={}, capacity={}",
        feed.sent_batches,
        feed.sent_points,
        feed.pending_batches,
        feed.pending_points,
        feed.backpressure_events,
        feed.capacity
    );
    println!("HTTP 桩实收请求: {}", stub.requests());

    // 采集侧必须正常推进。
    assert!(collect_delta > 0, "采集事务必须发生");
    assert_eq!(failures, 0, "稳态不应有采集失败");
    assert_eq!(decode_errors, 0, "稳态不应有解码错误");

    // 数据必须真实入 outbox 并走到端点。
    assert!(publish_calls > 0.0, "Webhook 必须被 fanout 调用");
    assert!(persist_calls > 0.0, "Webhook 必须发生 outbox 写盘");
    assert!(
        stub.requests() > 0,
        "HTTP 桩必须实收请求，证明数据不只停在 outbox"
    );

    // 写盘路径健康：无错误、无残留 active。
    assert_eq!(publish_errors, 0.0, "fanout 不应报错");
    assert_eq!(persist_errors, 0.0, "outbox 写盘不应报错");
    assert_eq!(publish_active, 0.0, "压测结束后不应仍有阻塞中的 publish");
    assert_eq!(persist_active, 0.0, "压测结束后不应仍有阻塞中的写盘");

    // 跨批队头阻塞的直接判据：NorthFeed 全程未触发背压，结束后积压收干。
    assert_eq!(
        feed.backpressure_events, 0,
        "Webhook 参与时不应对采集形成跨批背压"
    );
    assert_eq!(
        feed.pending_batches, 0,
        "停机后 NorthFeed 必须被 dispatcher 消费干净"
    );

    // 上界断言保守，避免 CI 抖动误报；精确值已在上面打印。
    assert!(
        persist_avg_ms < 200.0,
        "outbox 平均写盘 {:.3}ms 过大，已具备阻塞采集的风险",
        persist_avg_ms
    );
    assert!(
        persist_max < 2000.0,
        "outbox 最大写盘 {:.3}ms 过大，需要评估是否做 connector 隔离",
        persist_max * 1000.0
    );

    // 停机链路必须真的退出（与 gatewayd 停机序同型）。
    assert!(stopped.is_ok(), "webhook run 必须在 stop 后退出");
}
