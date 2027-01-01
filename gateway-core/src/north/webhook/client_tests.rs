//! Webhook **客户端级**回归测试
//!
//! 与 `tests.rs`（纯函数级：游标推进 / data_id 唯一）不同，本文件跑真实链路：
//! 真实 SQLite outbox + 本机 TCP 桩端点 + 真实 reqwest 请求。
//!
//! 为什么必须补这一层：4xx 永久失败 / 重试用尽时的终态清理逻辑都在
//! `flush_pending` 的分支里。outbox 单测只能证明 `remove` / `drop_exhausted_pending`
//! 这些 SQL 操作本身正确，**无法证明收到 404 时 `flush_pending` 真的会调用它**——
//! 若某次重构改错分支（例如把 Permanent 误当 Retriable），outbox 单测全绿，而现场
//! 实际行为退化为「无限重发后静默丢弃」。本文件覆盖两条最关键路径：
//!   1. 永久失败 4xx → outbox 行删除、data_lost 计数递增
//!   2. 持续 5xx → 重试到上限 → outbox 行删除、giveup/data_lost 计数递增
//!
//! 桩服务是几十行 TCP + 手写 HTTP/1.1 应答，不引第三方 mock crate
//! （本 crate 的 dev-dependencies 只有 tempfile / rand）。

use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::super::retry::RetryState;
use super::*;
use crate::north::NorthConnector;

/// 测试用固定 data_id（各用例各自独立 outbox，不会互相撞唯一索引）。
const TEST_DATA_ID: i64 = 7_700_001;

/// 在 127.0.0.1:0 起一个最小 HTTP/1.1 桩：对每个请求返回 `status` 指定的状态码。
///
/// 返回 `(url, 可热切换的状态码, 命中计数)`——状态码用 `AtomicU16` 是为了让
/// 「重投」用例能在同一个桩上从 404 切到 200，模拟现场把接收端配置修好。
async fn spawn_stub(status: u16) -> (String, Arc<AtomicU16>, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind stub listener");
    let addr = listener.local_addr().expect("stub local_addr");
    let now_status = Arc::new(AtomicU16::new(status));
    let hits = Arc::new(AtomicUsize::new(0));
    let (st, hits_in_task) = (now_status.clone(), hits.clone());
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            let code = st.load(Ordering::SeqCst);
            hits_in_task.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                // 必须把请求体读干净再应答：写完响应就 close，会让 reqwest 在
                // 「写 body」阶段撞 RST，从而被归类为 transport error（Retriable），
                // 而不是本文件要覆盖的 http status 分类。
                if read_full_request(&mut sock).await.is_ok() {
                    let reason = match code {
                        200 => "OK",
                        404 => "Not Found",
                        503 => "Service Unavailable",
                        _ => "Stub",
                    };
                    let resp = format!(
                        "HTTP/1.1 {code} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
                let _ = sock.shutdown().await;
            });
        }
    });
    (format!("http://{addr}/ingest"), now_status, hits)
}

/// 缺陷 #2：返回 302 并指向给定 Location 的桩，用于验证重定向逐跳校验。
/// 返回 `(首跳 URL, 首跳命中计数)`。
async fn spawn_redirect_stub(location: &str) -> (String, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind redirect stub listener");
    let addr = listener.local_addr().expect("redirect stub local_addr");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_in_task = hits.clone();
    let location = location.to_string();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            hits_in_task.fetch_add(1, Ordering::SeqCst);
            if read_full_request(&mut sock).await.is_ok() {
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
            let _ = sock.shutdown().await;
        }
    });
    (format!("http://{addr}/ingest"), hits)
}

/// 读到「请求头结束 + Content-Length 声明的 body 全部到齐」为止。
async fn read_full_request(sock: &mut tokio::net::TcpStream) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..pos]).to_ascii_lowercase();
            let len = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .and_then(|v| v.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if buf.len() >= pos + 4 + len {
                return Ok(());
            }
        }
    }
}

/// 构造一个指向桩端点的客户端（真实 sqlite outbox）。
///
/// 返回的 `TempDir` 必须活到用例结束：outbox 库文件被删除后连接仍在写，
/// 断言会看到「另一张空表」这种难以定位的假失败。
fn new_client(
    url: &str,
    interval_ms: u64,
) -> (
    WebhookClient,
    Arc<crate::engine::metrics::Metrics>,
    tempfile::TempDir,
) {
    let dir = tempfile::TempDir::new().expect("create tempdir");
    let store = OutboxStore::open(&dir.path().join("outbox.db")).expect("open outbox db");
    // 降级到内存模式时行为一致，但会让「重投后持久化」的语义失真——直接失败更诚实。
    assert!(!store.is_degraded(), "测试必须跑在 sqlite 文件模式");
    let cfg = WebhookConfig {
        enabled: true,
        url: url.to_string(),
        headers: Default::default(),
        timeout_secs: 5,
        batch_size: 100,
        interval_ms,
        max_retries: 3,
        ..WebhookConfig::default()
    };
    let metrics = Arc::new(crate::engine::metrics::Metrics::new());
    (
        WebhookClient::new(cfg, store, metrics.clone()),
        metrics,
        dir,
    )
}

/// 往 outbox 灌一条 `protocol='http'` 的 pending 行（等价 `persist_batch` 的产物）。
fn seed_pending(client: &WebhookClient, payload: &[u8]) {
    let id = client
        .outbox
        .lock()
        .persist(&OutgoingMsg {
            data_id: TEST_DATA_ID,
            data_ids: Vec::new(),
            topic: client.config.url.clone(),
            payload: payload.to_vec(),
            qos: 1,
            protocol: "http".into(),
        })
        .expect("persist pending");
    assert!(id > 0, "pending 行必须真的写入 outbox，实际 rowid={id}");
}

/// 4xx 永久失败：outbox 行删除，并计一次 data_lost。
#[tokio::test]
async fn permanent_4xx_drops_outbox_row_and_counts_data_lost() {
    let (url, _status, hits) = spawn_stub(404).await;
    let (client, metrics, _dir) = new_client(&url, 1_000);
    seed_pending(&client, b"[{\"p\":1}]");

    client.flush_pending().await;

    assert_eq!(hits.load(Ordering::SeqCst), 1, "应当真的发出过一次请求");
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        0,
        "4xx 之后 pending 行必须删除，否则会无限重发"
    );
    assert_eq!(
        metrics.webhook.data_lost.load(Ordering::Relaxed),
        1,
        "4xx 永久失败必须计入 data_lost"
    );
}

/// A2：可重试失败行不得被游标跳过。
///
/// 首轮 503 让两条 pending 都进入退避重试；端点恢复后，下一轮 flush 必须
/// **立刻**重新取到并发送这两行。旧实现 send_once 前就标记 processed=true，
/// 游标越过失败行；只要后续持续有新数据，这两行就永远查不到、最终被上限淘汰。
#[tokio::test]
async fn retriable_rows_are_not_skipped_by_cursor_after_endpoint_recovers() {
    let (url, status, hits) = spawn_stub(503).await;
    let (client, _metrics, _dir) = new_client(&url, 0);
    for data_id in [TEST_DATA_ID, TEST_DATA_ID + 1] {
        let id = client
            .outbox
            .lock()
            .persist(&OutgoingMsg {
                data_id,
                data_ids: Vec::new(),
                topic: url.clone(),
                payload: b"payload".to_vec(),
                qos: 1,
                protocol: "http".into(),
            })
            .expect("persist pending");
        assert!(id > 0);
    }

    // 首轮：两次请求都返回 503，两条进入可重试状态，仍留在 outbox。
    client.flush_pending().await;
    assert_eq!(hits.load(Ordering::SeqCst), 2, "首轮应尝试发送两条 pending");
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        2,
        "可重试失败后 pending 行必须保留"
    );

    // 端点恢复：下一轮 flush 必须直接从 outbox 头部重新取到失败行并送达，
    // 不能因游标已越过它们而先返回空批。
    status.store(200, Ordering::SeqCst);
    client.flush_pending().await;
    assert_eq!(
        hits.load(Ordering::SeqCst),
        4,
        "恢复后的首轮必须立刻重试两条失败行"
    );
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        0,
        "重试成功后 pending 行必须被 ack 删除"
    );
}

/// 持续 5xx（可重试）→ 重试到 `max_retries` → outbox 行删除 + 指标递增。
///
/// `interval_ms = 0` 让指数退避恒为 0，用例无需真等 1s/2s/4s…；
/// 退避闸门 `now < next_at` 在 `next_at == now` 时放行，所以每轮都能立即重试。
#[tokio::test]
async fn retriable_5xx_exhausts_attempts_then_drops_row() {
    let (url, _status, hits) = spawn_stub(503).await;
    let max_retries = 3u32;
    let (client, metrics, _dir) = new_client(&url, 0);
    seed_pending(&client, b"payload");

    let mut flushes = 0;
    while client.outbox.lock().pending_count(Some("http")).unwrap() > 0 {
        client.flush_pending().await;
        flushes += 1;
        assert!(
            flushes < 64,
            "5xx 重试 {flushes} 轮后 pending 行仍未清理，尝试上限失效（会无限重发）"
        );
    }

    assert_eq!(
        hits.load(Ordering::SeqCst),
        max_retries as usize,
        "实际请求次数应等于尝试上限"
    );
    assert_eq!(
        metrics.webhook.giveup.load(Ordering::Relaxed),
        1,
        "重试用尽必须计入 giveup"
    );
    assert_eq!(
        metrics.webhook.data_lost.load(Ordering::Relaxed),
        1,
        "重试用尽丢弃批次必须计入 data_lost"
    );
}

/// P1 回归：启动顺序必须「先清理已耗尽 pending，再 flush」；且 max_retries=0
/// 不能把从未尝试过的新行在启动清理阶段直接删除（仍应尝试首次发送一次）。
#[tokio::test]
async fn startup_cleans_exhausted_before_flush_and_zero_retries_keeps_fresh_row() {
    let (url, _status, hits) = spawn_stub(503).await;
    let (mut client, _metrics, _dir) = new_client(&url, 10_000);
    client.config.max_retries = 0;

    // fresh 行：attempt_count = 0，必须被发送一次（503 后可丢弃）
    let fresh_id = client
        .outbox
        .lock()
        .persist(&OutgoingMsg {
            data_id: TEST_DATA_ID,
            data_ids: Vec::new(),
            topic: url.clone(),
            payload: b"fresh".to_vec(),
            qos: 1,
            protocol: "http".into(),
        })
        .expect("persist fresh");
    assert!(fresh_id > 0);

    // exhausted 行：已尝试过 1 次（max_attempts=1），启动清理应先删掉，不能发请求
    let exhausted_id = client
        .outbox
        .lock()
        .persist(&OutgoingMsg {
            data_id: TEST_DATA_ID + 1,
            data_ids: Vec::new(),
            topic: url.clone(),
            payload: b"exhausted".to_vec(),
            qos: 1,
            protocol: "http".into(),
        })
        .expect("persist exhausted");
    client
        .outbox
        .lock()
        .record_attempt(exhausted_id)
        .expect("mark exhausted attempted");
    assert_eq!(client.outbox.lock().pending_count(Some("http")).unwrap(), 2);

    let client = Arc::new(client);
    let run_handle = {
        let c = client.clone();
        tokio::spawn(async move { c.run().await })
    };

    // 等启动清理 + 首轮 flush 完成：pending 清零且 fresh 已被尝试一次
    let mut waited = 0;
    loop {
        let pending = client.outbox.lock().pending_count(Some("http")).unwrap();
        if pending == 0 && hits.load(Ordering::SeqCst) >= 1 {
            break;
        }
        assert!(waited < 100, "启动清理/首轮 flush 超时，pending={pending}");
        waited += 1;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    // 留一个窗口捕获旧顺序 bug：若先 flush，会把 exhausted 行也 POST 一次
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    client.stop().await;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), run_handle).await;

    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "只应尝试发送 fresh 行；exhausted 行必须在 flush 前被清理且不得发请求"
    );
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        0,
        "fresh 行在 max_retries=0、503 失败后应清理，不残留"
    );
}

/// 启动 URL 校验失败（空/非法协议/SSRF 黑名单）后必须停止接收数据：
/// `is_enabled()` 变 false、`publish_batch` 拒绝写入，避免 Dispatcher 继续把数据
/// 灌进无人消费的 outbox。
#[tokio::test]
async fn invalid_url_run_exit_stops_accepting_publish_batch() {
    let (client, _metrics, _dir) = new_client("ftp://example.com/hook", 1_000);
    let client = Arc::new(client);
    assert!(client.is_enabled(), "前置基线：run 校验前按配置处于启用态");

    client.clone().run().await;
    assert!(!client.is_enabled(), "URL 校验失败退出后必须停止接收");

    let err = client
        .publish_batch(&[DataPoint::good("p1", "d1", 1.0, 1.0, "u16")])
        .await;
    assert!(err.is_err(), "run 已退出时 publish_batch 必须拒绝写入");
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        0,
        "被拒绝的批次不得写入 outbox"
    );
}

/// 退避行按 next_at 单独到期重试，不再占用分页窗口；首页 50 条都在退避期时，
/// 后续新 pending 行仍能在下一轮 flush 被发送。
#[tokio::test]
async fn backoff_rows_do_not_starve_later_pending_rows() {
    let (url, _status, hits) = spawn_stub(200).await;
    let (client, _metrics, _dir) = new_client(&url, 1_000);
    let mut backoff_ids = Vec::new();
    for i in 0..50i64 {
        let id = client
            .outbox
            .lock()
            .persist(&OutgoingMsg {
                data_id: TEST_DATA_ID + 100 + i,
                data_ids: Vec::new(),
                topic: url.clone(),
                payload: vec![b'o', b'l', b'd'],
                qos: 1,
                protocol: "http".into(),
            })
            .expect("persist old row");
        backoff_ids.push(id);
    }
    let fresh = client
        .outbox
        .lock()
        .persist(&OutgoingMsg {
            data_id: TEST_DATA_ID + 500,
            data_ids: Vec::new(),
            topic: url.clone(),
            payload: b"fresh".to_vec(),
            qos: 1,
            protocol: "http".into(),
        })
        .expect("persist fresh row");
    assert!(fresh > *backoff_ids.last().unwrap());
    {
        let mut retries = client.retries.lock();
        for id in backoff_ids {
            retries.insert(
                id,
                RetryState {
                    protocol: "http",
                    attempts: 1,
                    next_at: Instant::now() + Duration::from_secs(3600),
                },
            );
        }
    }

    // 第一轮：窗口里 50 条全在退避期，不应发请求，但游标必须越过它们。
    client.flush_pending().await;
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        51
    );

    // 第二轮：后续 fresh 行必须被正常发送并移除，不被前排退避行饿死。
    client.flush_pending().await;
    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "退避中的前 50 行不得阻塞第 51 行发送"
    );
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        50,
        "退避行仍保留待到期重试，fresh 行已确认删除"
    );
}

/// 跨重启沿用 DB attempt_count：旧进程已尝试 2 次（max_retries=3）的行，
/// 新客户端只允许再尝试 1 次，失败后即 give-up，而不是重新获得 3 次额度。
#[tokio::test]
async fn restart_preserves_attempt_budget_from_outbox_attempt_count() {
    let (url, _status, hits) = spawn_stub(503).await;
    let (client, metrics, _dir) = new_client(&url, 0);
    let id = client
        .outbox
        .lock()
        .persist(&OutgoingMsg {
            data_id: TEST_DATA_ID,
            data_ids: Vec::new(),
            topic: url.clone(),
            payload: b"payload".to_vec(),
            qos: 1,
            protocol: "http".into(),
        })
        .expect("persist");
    client.outbox.lock().record_attempt(id).expect("attempt 1");
    client.outbox.lock().record_attempt(id).expect("attempt 2");

    client.flush_pending().await;

    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "已尝试 2 次的行重启后只剩 1 次尝试额度"
    );
    assert_eq!(client.outbox.lock().pending_count(Some("http")).unwrap(), 0);
    assert_eq!(metrics.webhook.giveup.load(Ordering::Relaxed), 1);
}

/// stop() 后正在进行的 flush 在行间及时退出，剩余 pending 行保持原样等待下次启动。
#[tokio::test]
async fn stopping_flag_interrupts_flush_between_rows() {
    let (url, _status, hits) = spawn_stub(200).await;
    let (client, _metrics, _dir) = new_client(&url, 1_000);
    for i in 0..2i64 {
        client
            .outbox
            .lock()
            .persist(&OutgoingMsg {
                data_id: TEST_DATA_ID + i,
                data_ids: Vec::new(),
                topic: url.clone(),
                payload: vec![b'p'],
                qos: 1,
                protocol: "http".into(),
            })
            .expect("persist");
    }
    client.stop().await;
    client.flush_pending().await;
    assert_eq!(hits.load(Ordering::SeqCst), 0, "停机后不再发起新请求");
    assert_eq!(client.outbox.lock().pending_count(Some("http")).unwrap(), 2);
}

/// D6：`send_once` 必须把**本条消息**的失败原因随结果返回。
///
/// 旧实现把原因写进共享槽 `last_error`（`health()` 也读它），再由
/// `flush_pending` 在分类后回读——正确性依赖「发送完立刻读」的隐式时序，
/// 一旦同批次或并发路径插入另一次发送，先失败那条的失败原因就会指向别人。
///
/// 这里把该槽预置成无关字符串，再让同一个客户端先后收到 404 与 422：
/// 两次的 reason 必须各自对应，且都不能是预置值。
#[tokio::test]
async fn send_outcome_carries_reason_of_its_own_request() {
    let (url, status, _hits) = spawn_stub(404).await;
    let (client, _metrics, _dir) = new_client(&url, 1_000);
    let msg = OutgoingMsg {
        data_id: TEST_DATA_ID,
        data_ids: Vec::new(),
        topic: url.clone(),
        payload: b"payload".to_vec(),
        qos: 1,
        protocol: "http".into(),
    };
    *client.last_error.write() = Some("stale: http status 500 from another message".into());

    match client.send_once(&msg).await {
        SendOutcome::Permanent(reason) => {
            assert!(
                reason.contains("404"),
                "Permanent 应携带本条消息的 404，实际={reason}"
            );
            assert!(!reason.contains("stale"), "不得回读共享的 last_error");
        }
        _ => panic!("404 应判定为 Permanent"),
    }

    status.store(422, Ordering::SeqCst);
    match client.send_once(&msg).await {
        SendOutcome::Permanent(reason) => {
            assert!(
                reason.contains("422"),
                "状态码变化后原因必须随之变化，实际={reason}"
            );
        }
        _ => panic!("422 应判定为 Permanent"),
    }
}

/// 缺陷 #2：首跳返回 302 指向云元数据地址时，逐跳复检必须拒绝，不能当成投递成功。
#[tokio::test]
async fn redirect_to_cloud_metadata_is_blocked() {
    let (url, hits) = spawn_redirect_stub("http://169.254.169.254/latest/meta-data/").await;
    let (client, _metrics, _dir) = new_client(&url, 1_000);
    let msg = OutgoingMsg {
        data_id: TEST_DATA_ID,
        data_ids: Vec::new(),
        topic: url.clone(),
        payload: b"payload".to_vec(),
        qos: 1,
        protocol: "http".into(),
    };

    match client.send_once(&msg).await {
        SendOutcome::Ack => panic!("指向云元数据的 302 绝不能被当成成功投递"),
        SendOutcome::Retriable(reason) | SendOutcome::Permanent(reason) => {
            assert!(
                reason.contains("redirect"),
                "拒绝应来自重定向逐跳策略，实际={reason}"
            );
        }
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1, "只应打到首跳桩一次");
}

/// 缺陷 #2：被黑名单拦下的跳转目标不会被真正连接。
/// 用本地桩作「内网替身」——把 host 写成 localhost 字面量，既能被域名黑名单
/// 拦下，又能在本地观察到是否真的连了过去。
#[tokio::test]
async fn blocked_redirect_never_connects_to_target() {
    let (internal_url, _internal_status, internal_hits) = spawn_stub(200).await;
    let port = reqwest::Url::parse(&internal_url)
        .expect("parse internal stub url")
        .port()
        .expect("internal stub port");
    let (url, hits) = spawn_redirect_stub(&format!("http://localhost:{port}/secret")).await;
    let (client, _metrics, _dir) = new_client(&url, 1_000);
    let msg = OutgoingMsg {
        data_id: TEST_DATA_ID,
        data_ids: Vec::new(),
        topic: url.clone(),
        payload: b"payload".to_vec(),
        qos: 1,
        protocol: "http".into(),
    };

    assert!(!matches!(client.send_once(&msg).await, SendOutcome::Ack));
    assert_eq!(hits.load(Ordering::SeqCst), 1, "首跳桩应命中一次");
    assert_eq!(
        internal_hits.load(Ordering::SeqCst),
        0,
        "被黑名单拦截的内网地址绝不能被连接"
    );
}

/// outbox 写失败（SQLITE_READONLY）不得直接计丢失：
/// 分片先暂存内存，故障恢复后必须重写进 outbox，最终可被 flush 投递。
#[tokio::test]
async fn persist_failure_buffers_chunk_then_retries_into_outbox() {
    let (client, metrics, _dir) = new_client("http://127.0.0.1:9/ingest", 10_000);
    // 本用例不启动 run 循环，只验证入队 → 暂存 → 重写这条路径。
    client
        .outbox
        .lock()
        .simulate_write_failure()
        .expect("simulate outbox write failure");

    let points = vec![
        DataPoint::good("p1", "d1", 1.0, 1.0, "u16"),
        DataPoint::good("p2", "d1", 2.0, 2.0, "u16"),
    ];
    assert!(
        client.persist_batch(points).await.is_err(),
        "写库失败必须向上暴露，便于 dispatcher / 日志发现降级"
    );
    assert_eq!(
        client.persist_retry_len(),
        1,
        "失败分片必须暂存内存，而不是直接计入丢失"
    );
    assert_eq!(
        metrics.webhook.data_lost.load(Ordering::Relaxed),
        0,
        "暂存待重写不等于数据丢失"
    );

    client
        .outbox
        .lock()
        .clear_write_failure()
        .expect("clear outbox write failure");
    client.flush_persist_retries().await;
    assert_eq!(client.persist_retry_len(), 0, "恢复后内存队列必须清空");
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http"))
            .expect("count pending"),
        1,
        "暂存分片必须最终落入 outbox"
    );
}

/// 内存重写队列有界：超过 5000 点时按最旧优先丢弃，并计入 data_lost。
#[test]
fn persist_retry_buffer_drops_oldest_beyond_capacity() {
    let (client, metrics, _dir) = new_client("http://127.0.0.1:9/ingest", 10_000);
    // 6 × 1000 = 6000 > 5000 → 丢弃最旧 1 片（1000 点）。
    for i in 0..6 {
        let chunk: Vec<DataPoint> = (0..1000)
            .map(|j| DataPoint::good(&format!("p{i}-{j}"), "d1", 1.0, 1.0, "u16"))
            .collect();
        client.buffer_persist_retry(chunk);
    }
    assert_eq!(
        client.persist_retry_len(),
        5,
        "缓冲必须按点数上限截断到 5 片"
    );
    assert!(
        metrics.webhook.data_lost.load(Ordering::Relaxed) >= 1,
        "按上限淘汰最旧分片必须计入数据丢失"
    );
    assert_eq!(
        metrics.webhook.lost_points.load(Ordering::Relaxed),
        1000,
        "r80: 淘汰的 1000 个点必须计入按点统计的 lost_points"
    );
}

/// r80-WH5：HTTP 2xx 已确认、但 outbox 行删除失败时，
/// 必须计入 outbox_remove_failed 并保留行；恢复后重试删除成功。
#[tokio::test]
async fn acked_remove_failure_is_counted_and_retried() {
    let (client, metrics, _dir) = new_client("http://127.0.0.1:9/ingest", 2);
    client
        .persist_batch(vec![DataPoint::good("p1", "d1", 1.0, 1.0, "u16")])
        .await
        .expect("persist batch");
    let pending = client
        .outbox
        .lock()
        .replay_pending_batch("http", 0, 10)
        .expect("replay pending");
    let outbox_id = pending[0].0;

    client
        .outbox
        .lock()
        .simulate_write_failure()
        .expect("simulate outbox write failure");
    assert!(
        client.remove_acked_row(outbox_id).await.is_err(),
        "删除失败必须向上暴露，让调用方抑制重复发送"
    );
    assert_eq!(
        metrics.webhook.outbox_remove_failed.load(Ordering::Relaxed),
        1,
        "r80: 删除失败必须计数，否则重复上报不可见"
    );
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http"))
            .expect("count pending"),
        1,
        "删除失败的行必须保留，不能被当作已清理"
    );

    client
        .outbox
        .lock()
        .clear_write_failure()
        .expect("clear outbox write failure");
    client
        .remove_acked_row(outbox_id)
        .await
        .expect("恢复后删除必须成功");
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http"))
            .expect("count pending"),
        0,
        "恢复后行必须被真正删除"
    );
    assert_eq!(
        metrics.webhook.outbox_remove_failed.load(Ordering::Relaxed),
        1,
        "成功删除不应再增加失败计数"
    );
}

/// 记录请求行与 body 的 HTTP 桩：返回 (base_url, 记录表)。
async fn spawn_recording_stub() -> (String, Arc<parking_lot::Mutex<Vec<(String, String)>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind recording stub");
    let addr = listener.local_addr().expect("recording stub local_addr");
    let records: Arc<parking_lot::Mutex<Vec<(String, String)>>> =
        Arc::new(parking_lot::Mutex::new(Vec::new()));
    let records_in_task = records.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            let records = records_in_task.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let Ok(n) = sock.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..pos]).to_string();
                        let len = head
                            .to_ascii_lowercase()
                            .lines()
                            .find_map(|l| {
                                l.strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if buf.len() >= pos + 4 + len {
                            let line = head.lines().next().unwrap_or("").to_string();
                            let body =
                                String::from_utf8_lossy(&buf[pos + 4..pos + 4 + len]).to_string();
                            records.lock().push((line, body));
                            break;
                        }
                    }
                }
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                let _ = sock.shutdown().await;
            });
        }
    });
    (format!("http://{addr}"), records)
}

/// Webhook 报警通道：报警写入独立 `protocol='http_alarm'` outbox，投递到报警回调地址；
/// 数据面 pending 与游标不受影响，报警 flush 也不会动数据面。
#[tokio::test]
async fn alarm_publisher_uses_dedicated_outbox_protocol_and_alarm_url() {
    use crate::engine::ports::AlarmPublisher;
    let (base, records) = spawn_recording_stub().await;
    let data_url = format!("{base}/api/energy");
    let alarm_url = format!("{base}/api/alarm");
    let dir = tempfile::TempDir::new().expect("tempdir");
    let store = OutboxStore::open(&dir.path().join("outbox.db")).expect("open outbox");
    let cfg = WebhookConfig {
        enabled: true,
        url: data_url.clone(),
        alarm_url: Some(alarm_url.clone()),
        headers: Default::default(),
        timeout_secs: 5,
        batch_size: 100,
        interval_ms: 0,
        max_retries: 3,
        ..WebhookConfig::default()
    };
    let client = WebhookClient::new(cfg, store, Arc::new(crate::engine::metrics::Metrics::new()));
    assert_eq!(
        client.resolved_alarm_url().as_deref(),
        Some(alarm_url.as_str())
    );
    seed_pending(&client, b"data-payload");

    client
        .publish_alarm(
            "site/alarm",
            br#"{"version":2,"msg_type":"point_alarm","event":"trigger"}"#.to_vec(),
        )
        .await;
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http_alarm"))
            .expect("count"),
        1,
        "报警必须写入独立 protocol 队列"
    );
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http"))
            .expect("count"),
        1,
        "数据面队列不应被报警写入污染"
    );

    // 仅 flush 报警：只发报警地址，数据 pending 保留
    client.flush_alarm_pending().await;
    {
        let recs = records.lock().clone();
        assert_eq!(recs.len(), 1, "应只发出 1 次报警请求: {recs:?}");
        assert!(
            recs[0].0.contains("POST /api/alarm"),
            "报警请求行: {}",
            recs[0].0
        );
        assert!(
            recs[0].1.contains("point_alarm"),
            "报警 body: {}",
            recs[0].1
        );
        assert!(
            recs[0].1.contains("\"gateway_id\":\"gateway\""),
            "报警 body 应按 Webhook 目标写入 gateway_id: {}",
            recs[0].1
        );
    }
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http_alarm"))
            .expect("count"),
        0,
        "送达后报警行必须删除"
    );
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http"))
            .expect("count"),
        1,
        "数据行必须保留待数据 flush"
    );

    // 数据 flush 仍走数据回调地址
    client.flush_pending().await;
    let recs = records.lock().clone();
    assert_eq!(recs.len(), 2, "数据 flush 后共 2 次请求: {recs:?}");
    assert!(
        recs[1].0.contains("POST /api/energy"),
        "数据请求行: {}",
        recs[1].0
    );
    assert_eq!(recs[1].1, "data-payload");
}

/// 回归 N16：数据（http）与报警（http_alarm）共用 retries 表时，任一协议的 flush
/// 都不得清理另一协议的到期重试状态；持续有新数据让游标越过旧行后，旧行仍必须
/// 通过 deferred 按 id 补取并送达，不能永久滞留 outbox。
#[tokio::test]
async fn retry_states_are_isolated_between_data_and_alarm_flush() {
    use crate::engine::ports::AlarmPublisher;
    let (url, status, hits) = spawn_stub(503).await;
    let (client, _metrics, _dir) = new_client(&url, 0);
    seed_pending(&client, b"data-a");
    client.flush_pending().await;
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert!(
        client
            .retries
            .lock()
            .values()
            .any(|st| st.protocol == "http" && st.attempts == 1),
        "首条数据失败后应写入 http 重试状态"
    );

    client
        .publish_alarm(
            "site/alarm",
            br#"{"version":2,"msg_type":"point_alarm"}"#.to_vec(),
        )
        .await;
    client.flush_alarm_pending().await;
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    {
        let retries = client.retries.lock();
        assert!(
            retries
                .values()
                .any(|st| st.protocol == "http" && st.attempts == 1),
            "报警 flush 不得清掉数据协议的重试状态"
        );
        assert!(
            retries
                .values()
                .any(|st| st.protocol == "http_alarm" && st.attempts == 1),
            "报警自身重试状态应存在"
        );
    }

    let url_for_row = client.config.url.clone();
    client
        .outbox
        .lock()
        .persist(&OutgoingMsg {
            data_id: TEST_DATA_ID + 1,
            data_ids: Vec::new(),
            topic: url_for_row,
            payload: b"data-b".to_vec(),
            qos: 1,
            protocol: "http".into(),
        })
        .expect("persist data-b");
    status.store(200, Ordering::SeqCst);
    client.flush_pending().await;
    assert_eq!(
        client.outbox.lock().pending_count(Some("http")).unwrap(),
        0,
        "旧数据行与新数据行都应送达，旧行不能因重试状态被误删而滞留"
    );
    client.flush_alarm_pending().await;
    assert_eq!(
        client
            .outbox
            .lock()
            .pending_count(Some("http_alarm"))
            .unwrap(),
        0,
        "报警行应送达"
    );
}

/// 未配置报警路径时报警复用数据回调地址。
#[test]
fn alarm_url_defaults_to_data_url_when_unset() {
    let (client, _metrics, _dir) = new_client("http://127.0.0.1:9/ingest", 1_000);
    assert_eq!(
        client.resolved_alarm_url().as_deref(),
        Some("http://127.0.0.1:9/ingest")
    );
}

/// Webhook mTLS：客户端证书/私钥缺失或非 PEM 时不得静默降级，错误写入 last_error。
#[test]
fn mtls_invalid_or_missing_identity_surfaces_last_error() {
    let dir = tempfile::TempDir::new().expect("tempdir");
    let store = OutboxStore::open(&dir.path().join("outbox.db")).expect("open outbox");
    let cfg = WebhookConfig {
        enabled: true,
        url: "https://example.com/api".into(),
        client_cert_path: Some("/nonexistent/client.pem".into()),
        client_key_path: Some("/nonexistent/client.key".into()),
        ..WebhookConfig::default()
    };
    let client = WebhookClient::new(cfg, store, Arc::new(crate::engine::metrics::Metrics::new()));
    let err = client.last_error.read().clone();
    assert!(
        err.as_deref().unwrap_or_default().contains("mTLS"),
        "应记录 mTLS 加载失败: {err:?}"
    );

    // 非 PEM 文件同样报错
    let cert = dir.path().join("bad_cert.pem");
    let key = dir.path().join("bad_key.pem");
    std::fs::write(&cert, "not a certificate").expect("write cert");
    std::fs::write(&key, "not a key").expect("write key");
    let e = load_client_identity(cert.to_str().unwrap(), key.to_str().unwrap()).unwrap_err();
    assert!(e.contains("PEM"), "非 PEM 应明确报错: {e}");
}
