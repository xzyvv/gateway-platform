use super::*;
use crate::engine::write::{RejectReason, WriteOutcome};

struct FakeExecutor {
    results: Vec<PointWriteResult>,
    calls: std::sync::atomic::AtomicUsize,
}

impl PointWriteExecutor for FakeExecutor {
    fn execute_writes<'a>(
        &'a self,
        _writes: Vec<WriteRequest>,
        _operator: Option<String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<PointWriteResult>, String>> + Send + 'a>> {
        self.calls
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let results = self.results.clone();
        Box::pin(async move { Ok(results) })
    }
}

fn ok_result(id: &str, value: f64) -> PointWriteResult {
    PointWriteResult {
        point_id: id.to_string(),
        point_name: None,
        device_id: None,
        bus: "bus1".to_string(),
        value,
        outcome: WriteOutcome::Ok,
        message: None,
        quality: None,
        readback: None,
        verified: None,
        reject: None,
    }
}

fn cfg_with_command() -> MqttConfig {
    let mut cfg = MqttConfig {
        enabled: true,
        ..Default::default()
    };
    cfg.command.enabled = true;
    cfg.command.default_ttl_ms = 5_000;
    cfg.command.max_writes = 2;
    cfg.command.allowed_operators = vec!["alice".to_string()];
    cfg
}

fn processor(exec: Arc<FakeExecutor>) -> CommandProcessor {
    let p = CommandProcessor::new(cfg_with_command(), Arc::new(Metrics::new()));
    p.set_executor(Some(exec));
    p
}

fn cmd_json(rid: &str, sent_at_ms: u64, ttl: u64, operator: &str, writes: &str) -> Vec<u8> {
    format!(
        r#"{{"version":2,"request_id":"{rid}","gateway_id":"gateway","operation":"write_points","sent_at_ms":{sent_at_ms},"ttl_ms":{ttl},"operator":"{operator}","writes":{writes}}}"#
    )
    .into_bytes()
}

#[tokio::test]
async fn ok_write_returns_ok_and_dedups_request_id() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 12.5)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec.clone());
    let now = now_ms();
    let payload = cmd_json(
        "r1",
        now,
        5000,
        "alice",
        r#"[{"point_id":"p1","value":12.5}]"#,
    );
    let r1 = p.handle(&payload).await;
    assert_eq!(r1.status, "ok");
    assert_eq!(r1.code, "OK");
    assert_eq!(r1.results.len(), 1);
    assert_eq!(r1.results[0].outcome, "ok");
    let r2 = p.handle(&payload).await;
    assert_eq!(r1, r2, "重复 request_id 必须回放首次响应");
    assert_eq!(
        exec.calls.load(std::sync::atomic::Ordering::Relaxed),
        1,
        "重复投递不得二次执行写入"
    );
    let health = p.health_snapshot();
    assert!(health.last_received_at_ms.is_some());
    assert!(health.last_processed_at_ms.is_some());
    assert_eq!(health.last_request_id, "r1");
    assert_eq!(health.last_status, "ok");
    assert_eq!(health.last_code, "OK");
}

#[tokio::test]
async fn expired_ttl_is_rejected_without_executing() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec.clone());
    let now = now_ms();
    let payload = cmd_json(
        "r-exp",
        now.saturating_sub(10_000),
        1_000,
        "alice",
        r#"[{"point_id":"p1","value":1}]"#,
    );
    let r = p.handle(&payload).await;
    assert_eq!(r.status, "rejected");
    assert_eq!(r.code, "EXPIRED");
    assert_eq!(exec.calls.load(std::sync::atomic::Ordering::Relaxed), 0);
}

#[tokio::test]
async fn operator_whitelist_and_write_limit_enforced() {
    let exec = Arc::new(FakeExecutor {
        results: vec![],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec.clone());
    let now = now_ms();
    let r = p
        .handle(&cmd_json(
            "r-op",
            now,
            5000,
            "bob",
            r#"[{"point_id":"p1","value":1}]"#,
        ))
        .await;
    assert_eq!(r.status, "rejected");
    assert_eq!(r.code, "OPERATOR_NOT_ALLOWED");
    let r = p
        .handle(&cmd_json(
            "r-many",
            now,
            5000,
            "alice",
            r#"[{"point_id":"p1","value":1},{"point_id":"p2","value":2},{"point_id":"p3","value":3}]"#,
        ))
        .await;
    assert_eq!(r.code, "TOO_MANY_WRITES");
    assert_eq!(exec.calls.load(std::sync::atomic::Ordering::Relaxed), 0);
}

#[tokio::test]
async fn partial_and_rejected_results_map_to_status() {
    let mut rejected = PointWriteResult::rejected(
        "p2",
        None,
        None,
        "bus1",
        2.0,
        RejectReason::NotWritable,
        "point not writable",
    );
    rejected.outcome = WriteOutcome::Failed;
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0), rejected],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let now = now_ms();
    let r = p
        .handle(&cmd_json(
            "r-part",
            now,
            5000,
            "alice",
            r#"[{"point_id":"p1","value":1},{"point_id":"p2","value":2}]"#,
        ))
        .await;
    assert_eq!(r.status, "partial");
    assert_eq!(r.code, "PARTIAL");
    assert_eq!(r.results[1].outcome, "failed");
    assert_eq!(r.results[1].code, "NOT_WRITABLE");
    assert!(!r.results[1].retryable, "被拒写为永久错误，不应自动重试");
    assert_eq!(r.results[0].code, "OK");
    assert!(!r.results[0].retryable);
    assert!(r.received_at_ms > 0 && r.completed_at_ms >= r.received_at_ms);
    assert!(r.results[1]
        .message
        .as_deref()
        .unwrap()
        .contains("not_writable"));
}

#[tokio::test]
async fn missing_executor_results_are_filled_as_uncertain() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let now = now_ms();
    let r = p
        .handle(&cmd_json(
            "r-missing",
            now,
            5000,
            "alice",
            r#"[{"point_id":"p1","value":1},{"point_id":"p2","value":2}]"#,
        ))
        .await;
    assert_eq!(r.results.len(), 2, "results 必须与 writes 一一对应");
    assert_eq!(r.results[1].point_id, "p2");
    assert_eq!(r.results[1].outcome, "uncertain");
    assert_eq!(r.results[1].code, "RESULT_MISSING");
    assert!(!r.results[1].retryable);
    assert_eq!(r.results[1].value, 2.0);
    assert_eq!(r.status, "partial");
    assert_eq!(r.results.len(), 2);
}

#[tokio::test]
async fn request_and_response_use_normalized_field_names() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let now = now_ms();
    let payload = format!(
        r#"{{"version":2,"request_id":"r-v2","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now},"ttl_ms":5000,"operator":"alice","writes":[{{"point_id":"p1","value":1}}]}}"#
    );
    let r = p.handle(payload.as_bytes()).await;
    assert_eq!(r.version, 2);
    assert_eq!(r.status, "ok", "{}", r.message);
    let v = serde_json::to_value(&r).expect("response json");
    assert_eq!(v["version"], 2);
    assert_eq!(v["gateway_id"], "gateway");
    assert!(v.get("gw_id").is_none());
    assert_eq!(v["operation"], "write_points");
    assert!(v.get("op").is_none());
    assert!(v.get("received_at_ms").is_some());
    assert!(v.get("completed_at_ms").is_some());
    assert!(v.get("received_ts").is_none());
    assert!(v.get("executed_ts").is_none());
    assert!(v.get("ts").is_none());
    assert_eq!(v["results"][0]["point_id"], "p1");
    assert!(v["results"][0].get("id").is_none());
    assert!(v.get("summary").is_none());
}

#[tokio::test]
async fn requires_gateway_id_and_rejects_legacy_field_names() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let now = now_ms();
    let missing_gw = format!(
        r#"{{"version":2,"request_id":"r-v2-nogw","operation":"write_points","sent_at_ms":{now},"ttl_ms":5000,"writes":[{{"point_id":"p1","value":1}}]}}"#
    );
    let r = p.handle(missing_gw.as_bytes()).await;
    assert_eq!(r.version, 2);
    assert_eq!(r.status, "rejected");
    assert_eq!(r.code, "GATEWAY_ID_REQUIRED");

    /* 旧字段名（gw_id/op/ts/writes[].id）一律按未知字段拒绝 */
    let old_names = format!(
        r#"{{"version":2,"request_id":"r-old","gw_id":"gateway","op":"write_points","ts":{now},"ttl_ms":5000,"writes":[{{"id":"p1","value":1}}]}}"#
    );
    let r = p.handle(old_names.as_bytes()).await;
    assert_eq!(r.version, 2);
    assert_eq!(r.status, "rejected");
    assert_eq!(r.code, "INVALID_PAYLOAD");

    /* 已移除冗余的 idempotency_key：显式拒绝，避免调用方误以为仍生效 */
    let with_idem = format!(
        r#"{{"version":2,"request_id":"r-idem","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now},"ttl_ms":5000,"idempotency_key":"k","writes":[{{"point_id":"p1","value":1}}]}}"#
    );
    let r = p.handle(with_idem.as_bytes()).await;
    assert_eq!(r.version, 2);
    assert_eq!(r.status, "rejected");
    assert_eq!(r.code, "INVALID_PAYLOAD");
}

#[tokio::test]
async fn invalid_payload_and_version_are_rejected() {
    let exec = Arc::new(FakeExecutor {
        results: vec![],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let r = p.handle(b"not json").await;
    assert_eq!(r.code, "INVALID_PAYLOAD");
    let now = now_ms();
    let payload = format!(
        r#"{{"version":3,"request_id":"r-ver","operation":"write_points","sent_at_ms":{now},"writes":[]}}"#
    );
    let r = p.handle(payload.as_bytes()).await;
    assert_eq!(r.code, "UNSUPPORTED_VERSION");
    let legacy = format!(
        r#"{{"version":1,"request_id":"r-ver1","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now},"writes":[]}}"#
    );
    let r = p.handle(legacy.as_bytes()).await;
    assert_eq!(r.code, "UNSUPPORTED_VERSION");

    let no_version = format!(
        r#"{{"request_id":"r-no-ver","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now},"writes":[{{"point_id":"p1","value":1}}]}}"#
    );
    let r = p.handle(no_version.as_bytes()).await;
    assert_eq!(r.code, "INVALID_PAYLOAD");
    assert!(r.message.contains("version"), "{}", r.message);

    let no_operation = format!(
        r#"{{"version":2,"request_id":"r-no-op","gateway_id":"gateway","sent_at_ms":{now},"writes":[{{"point_id":"p1","value":1}}]}}"#
    );
    let r = p.handle(no_operation.as_bytes()).await;
    assert_eq!(r.code, "INVALID_PAYLOAD");
    assert!(r.message.contains("operation"), "{}", r.message);

    let no_writes = format!(
        r#"{{"version":2,"request_id":"r-no-writes","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now}}}"#
    );
    let r = p.handle(no_writes.as_bytes()).await;
    assert_eq!(r.code, "INVALID_PAYLOAD");
    assert!(r.message.contains("writes"), "{}", r.message);
}

#[test]
fn broker_debug_waiter_is_unique_and_receives_once() {
    let exec = Arc::new(FakeExecutor {
        results: vec![],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let mut rx = p.register_debug_waiter("w1").expect("首次注册应成功");
    assert!(
        p.register_debug_waiter("w1").is_err(),
        "同一 request_id 不允许并发等待"
    );
    let resp = CommandResponse {
        version: 2,
        request_id: "w1".into(),
        gateway_id: "gateway".into(),
        operation: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: "done".into(),
        results: vec![],
        received_at_ms: 1,
        completed_at_ms: 1,
    };
    p.notify_debug_waiters(&resp, true);
    assert_eq!(rx.try_recv().unwrap(), (resp.clone(), true));
    p.notify_debug_waiters(&resp, true);
    assert!(rx.try_recv().is_err(), "等待者只应被唤醒一次");
    let rx2 = p.register_debug_waiter("w2").expect("通知后可重新注册");
    p.cancel_debug_waiter("w2");
    drop(rx2);
}

#[tokio::test]
async fn oversized_payload_is_rejected_before_parse_or_execute() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec.clone());
    let payload = vec![b' '; MAX_COMMAND_PAYLOAD_BYTES + 1];
    let r = p.handle(&payload).await;
    assert_eq!(r.status, "rejected");
    assert_eq!(r.code, "INVALID_PAYLOAD");
    assert!(r.message.contains("payload 过大"), "{}", r.message);
    assert_eq!(exec.calls.load(std::sync::atomic::Ordering::Relaxed), 0);
}

#[test]
fn reject_pending_fails_head_slot_and_respects_orphan_baseline() {
    let q: PendingAckQueue = Arc::new(parking_lot::Mutex::new(VecDeque::new()));
    let orphan = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let (tx, mut rx) = oneshot::channel();
    q.lock().push_back(PendingAckSlot {
        ack_id: 1,
        data_id: 0,
        tx,
    });
    reject_pending(&q, &orphan, "puback", "NotAuthorized");
    assert!(q.lock().is_empty());
    assert!(
        matches!(rx.try_recv(), Err(oneshot::error::TryRecvError::Closed)),
        "Broker 拒绝发布时等待方必须收到通道关闭（按失败处理）"
    );
    // 孤儿基线存在时，本次拒绝属于已移除槽位：只减孤儿计数，不弹队头
    orphan.store(1, std::sync::atomic::Ordering::Relaxed);
    let (tx2, mut rx2) = oneshot::channel();
    q.lock().push_back(PendingAckSlot {
        ack_id: 2,
        data_id: 0,
        tx: tx2,
    });
    reject_pending(&q, &orphan, "puback", "NotAuthorized");
    assert_eq!(orphan.load(std::sync::atomic::Ordering::Relaxed), 0);
    assert_eq!(q.lock().len(), 1);
    assert!(matches!(
        rx2.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
}

#[test]
fn dedup_cache_retains_at_least_max_command_ttl() {
    let mut cache = DedupCache::default();
    let resp = CommandResponse {
        version: 2,
        request_id: "r-long".into(),
        gateway_id: "gateway".into(),
        operation: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: String::new(),
        results: vec![],
        received_at_ms: 1,
        completed_at_ms: 1,
    };
    let now = 1_000_000u64;
    cache.insert("r-long".into(), resp, now, 1_000);
    assert!(
        cache
            .get("r-long", now + MQTT_COMMAND_TTL_MAX_MS - 1)
            .is_some(),
        "最大 TTL 有效期内重复投递必须仍命中幂等缓存"
    );
    assert!(
        cache.get("r-long", now + MQTT_COMMAND_TTL_MAX_MS).is_none(),
        "超过保底保留期后应过期"
    );
}

struct ErrExecutor;

impl PointWriteExecutor for ErrExecutor {
    fn execute_writes<'a>(
        &'a self,
        _writes: Vec<WriteRequest>,
        _operator: Option<String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<PointWriteResult>, String>> + Send + 'a>> {
        Box::pin(async { Err("bus down".to_string()) })
    }
}

#[tokio::test]
async fn validation_rejections_cover_all_error_codes() {
    let exec = Arc::new(FakeExecutor {
        results: vec![],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let now = now_ms();
    let cases: Vec<(Vec<u8>, &str)> = vec![
        (br#"{"request_id":123}"#.to_vec(), "INVALID_PAYLOAD"),
        (
            cmd_json("", now, 5000, "alice", r#"[{"point_id":"p1","value":1}]"#),
            "INVALID_REQUEST_ID",
        ),
        (
            format!(
                r#"{{"version":2,"request_id":"{}","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now},"ttl_ms":5000,"operator":"alice","writes":[{{"point_id":"p1","value":1}}]}}"#,
                "x".repeat(129)
            )
            .into_bytes(),
            "INVALID_REQUEST_ID",
        ),
        (
            format!(
                r#"{{"version":2,"request_id":"r-ctl\u0001x","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now},"ttl_ms":5000,"operator":"alice","writes":[{{"point_id":"p1","value":1}}]}}"#
            )
            .into_bytes(),
            "INVALID_REQUEST_ID",
        ),
        (
            format!(
                r#"{{"version":2,"request_id":"r-op2","gateway_id":"gateway","operation":"read_points","sent_at_ms":{now},"ttl_ms":5000,"operator":"alice","writes":[{{"point_id":"p1","value":1}}]}}"#
            )
            .into_bytes(),
            "UNSUPPORTED_OPERATION",
        ),
        (
            format!(
                r#"{{"version":2,"request_id":"r-gw","gateway_id":"other-gw","operation":"write_points","sent_at_ms":{now},"ttl_ms":5000,"operator":"alice","writes":[{{"point_id":"p1","value":1}}]}}"#
            )
            .into_bytes(),
            "GATEWAY_ID_MISMATCH",
        ),
        (
            cmd_json("r-ttl0", now, 0, "alice", r#"[{"point_id":"p1","value":1}]"#),
            "INVALID_TTL",
        ),
        (
            cmd_json(
                "r-ttlmax",
                now,
                MQTT_COMMAND_TTL_MAX_MS + 1,
                "alice",
                r#"[{"point_id":"p1","value":1}]"#,
            ),
            "INVALID_TTL",
        ),
        (
            cmd_json(
                "r-op-long",
                now,
                5000,
                &"o".repeat(MQTT_COMMAND_OPERATOR_MAX_LEN + 1),
                r#"[{"point_id":"p1","value":1}]"#,
            ),
            "INVALID_OPERATOR",
        ),
        (
            cmd_json(
                "r-op-ctl",
                now,
                5000,
                "al\\u007fice",
                r#"[{"point_id":"p1","value":1}]"#,
            ),
            "INVALID_OPERATOR",
        ),
        (
            cmd_json("r-no-op", now, 5000, "", r#"[{"point_id":"p1","value":1}]"#),
            "OPERATOR_NOT_ALLOWED",
        ),
        (
            cmd_json("r-empty-writes", now, 5000, "alice", "[]"),
            "INVALID_PAYLOAD",
        ),
        (
            cmd_json("r-bad-id", now, 5000, "alice", r#"[{"point_id":" ","value":1}]"#),
            "INVALID_POINT_ID",
        ),
        (
            cmd_json(
                "r-long-id",
                now,
                5000,
                "alice",
                &format!(r#"[{{"point_id":"{}","value":1}}]"#, "p".repeat(257)),
            ),
            "INVALID_POINT_ID",
        ),
        (
            cmd_json(
                "r-dup-id",
                now,
                5000,
                "alice",
                r#"[{"point_id":"p1","value":1},{"point_id":"p1","value":2}]"#,
            ),
            "DUPLICATE_POINT",
        ),
    ];
    for (payload, expected) in cases {
        let r = p.handle(&payload).await;
        assert_eq!(r.status, "rejected", "期望拒绝：{expected}");
        assert_eq!(
            r.code,
            expected,
            "payload={}",
            String::from_utf8_lossy(&payload)
        );
    }
    let no_exec = CommandProcessor::new(cfg_with_command(), Arc::new(Metrics::new()));
    let r = no_exec
        .handle(&cmd_json(
            "r-noexec",
            now,
            5000,
            "alice",
            r#"[{"point_id":"p1","value":1}]"#,
        ))
        .await;
    assert_eq!(r.code, "EXECUTOR_UNAVAILABLE");
}

#[tokio::test]
async fn executor_error_maps_to_failed() {
    let p = CommandProcessor::new(cfg_with_command(), Arc::new(Metrics::new()));
    p.set_executor(Some(Arc::new(ErrExecutor)));
    let now = now_ms();
    let payload = format!(
        r#"{{"version":2,"request_id":"r-err","gateway_id":"gateway","operation":"write_points","sent_at_ms":{now},"ttl_ms":5000,"operator":"alice","writes":[{{"point_id":"p1","value":1}}]}}"#
    )
    .into_bytes();
    let r = p.handle(&payload).await;
    assert_eq!(r.status, "failed");
    assert_eq!(r.code, "EXECUTOR_ERROR");
    assert!(r.message.contains("bus down"));
    let r2 = p
        .handle(&cmd_json(
            "r-err2",
            now,
            5000,
            "alice",
            r#"[{"point_id":"p1","value":1}]"#,
        ))
        .await;
    assert_eq!(r2.code, "EXECUTOR_ERROR");
}

#[tokio::test]
async fn omitted_optional_fields_use_defaults() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec);
    let payload = r#"{"version":2,"request_id":"r-min","gateway_id":"gateway","operation":"write_points","operator":"alice","writes":[{"point_id":"p1","value":1}]}"#;
    let r = p.handle(payload.as_bytes()).await;
    assert_eq!(r.status, "ok", "{}", r.message);
    assert_eq!(r.request_id, "r-min");
}

#[test]
fn build_write_response_covers_failed_uncertain_and_reject_messages() {
    let writes = vec![
        WriteRequest {
            id: "p1".into(),
            value: 1.0,
        },
        WriteRequest {
            id: "p2".into(),
            value: 2.0,
        },
    ];
    let mut uncertain = ok_result("", 1.0);
    uncertain.outcome = WriteOutcome::Uncertain;
    uncertain.reject = Some(RejectReason::NotWritable);
    uncertain.message = None;
    let failed = ok_result("p2", 2.0);
    let failed = PointWriteResult {
        outcome: WriteOutcome::Failed,
        ..failed
    };
    let r = build_write_response(
        "r-u",
        "gw",
        "write_points",
        &writes,
        vec![uncertain, failed],
        1,
        2,
    );
    assert_eq!(r.status, "failed");
    assert_eq!(r.code, "WRITE_UNCERTAIN");
    assert_eq!(
        r.results[0].point_id, "p1",
        "空 point_id 应回退 writes 对应 id"
    );
    assert_eq!(r.results[0].outcome, "uncertain");
    assert!(!r.results[0].retryable, "结果未知禁止自动重试");
    assert!(r.results[1].retryable, "下发后明确失败可自动重试");
    assert!(r.results[0]
        .message
        .as_deref()
        .unwrap()
        .contains("not_writable"));

    let failed_only = ok_result("p1", 1.0);
    let failed_only = PointWriteResult {
        outcome: WriteOutcome::Failed,
        reject: None,
        message: Some("io error".into()),
        ..failed_only
    };
    let r = build_write_response(
        "r-f",
        "gw",
        "write_points",
        &writes[..1],
        vec![failed_only],
        2,
        3,
    );
    assert_eq!(r.status, "failed");
    assert_eq!(r.code, "WRITE_FAILED");
    assert_eq!(r.results[0].message.as_deref(), Some("io error"));
    assert!(r.results[0].retryable, "下发后明确失败可自动重试");
}

#[test]
fn dedup_cache_capacity_eviction() {
    let mut cache = DedupCache::default();
    let mk = |rid: &str| CommandResponse {
        version: 2,
        request_id: rid.into(),
        gateway_id: "gateway".into(),
        operation: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: String::new(),
        results: vec![],
        received_at_ms: 1,
        completed_at_ms: 1,
    };
    let now = 1_000_000u64;
    for i in 0..DEDUP_MAX_ENTRIES {
        let rid = format!("r-{i}");
        cache.insert(rid.clone(), mk(&rid), now, 1_000);
    }
    assert_eq!(cache.map.len(), DEDUP_MAX_ENTRIES);
    // 更新已存在 request_id 不应扩容淘汰最旧条目
    cache.insert("r-1".into(), mk("r-1"), now + 1, 1_000);
    assert!(cache.get("r-0", now + 1).is_some());
    // 新增条目触发容量淘汰最旧 r-0
    cache.insert("r-new".into(), mk("r-new"), now + 1, 1_000);
    assert!(cache.map.len() <= DEDUP_MAX_ENTRIES);
    assert!(cache.get("r-0", now + 1).is_none());
    assert!(cache.get("r-new", now + 1).is_some());
}

async fn test_client_without_accept(
    command_enabled: bool,
    qos: u8,
    ack_timeout: Option<u64>,
) -> (MqttClient, tokio::net::TcpListener) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind listener");
    let addr = listener.local_addr().expect("listener addr");
    let mut cfg = cfg_with_command();
    cfg.broker = format!("tcp://{addr}");
    cfg.topic = "gw/test/data".to_string();
    cfg.ack_timeout_secs = ack_timeout;
    cfg.command.enabled = command_enabled;
    cfg.command.qos = qos;
    let queue = Arc::new(crate::queue::DataQueue::new_memory().expect("queue"));
    let client =
        MqttClient::new(cfg, queue, None, None, Arc::new(Metrics::new())).expect("MqttClient::new");
    (client, listener)
}

async fn wait_debug_waiter(client: &MqttClient, rid: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if client.command.debug_waiters.lock().contains_key(rid) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("debug waiter registered");
}

#[tokio::test]
async fn mqtt_client_command_accessors_and_side_channel_errors() {
    let (client, _listener) = test_client_without_accept(true, 0, Some(1)).await;
    assert!(!client.command_subscribed());
    assert!(client.command_subscribe_error().is_none());
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 1.0)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    client.set_command_executor(Some(exec));
    let r = client
        .simulate_command(&cmd_json(
            "sim-1",
            now_ms(),
            5000,
            "alice",
            r#"[{"point_id":"p1","value":1}]"#,
        ))
        .await;
    assert_eq!(r.status, "ok");
    assert_eq!(client.command_health().last_request_id, "sim-1");
    // 未连接：响应发布失败且计数
    assert!(
        !client
            .publish_command_response("gw/test/resp", vec![1])
            .await
    );
    // 未连接：侧通道直接报错
    assert!(client
        .publish_side_channel("gw/test/resp", vec![1], 0)
        .await
        .is_err());
    client.stop().await;

    let (client, _listener) = test_client_without_accept(true, 0, Some(1)).await;
    client
        .connected
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(
        client
            .publish_command_response("gw/test/resp", vec![1])
            .await
    );
    client.publish_semaphore.close();
    assert!(client
        .publish_side_channel("gw/test/resp", vec![1], 0)
        .await
        .is_err());
    client.stop().await;
}

#[tokio::test]
async fn mqtt_client_side_channel_qos1_ack_success_and_drop() {
    let (client, _listener) = test_client_without_accept(true, 1, Some(5)).await;
    client
        .connected
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let publish = client.publish_side_channel("gw/test/resp", vec![1], 1);
    let confirm = async {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if !client.pending_ack.lock().is_empty() {
                    confirm_pending(&client.pending_ack, &client.orphan_acks, "puback");
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ack slot registered");
    };
    let (res, _) = tokio::join!(publish, confirm);
    assert!(res.is_ok(), "QoS1 收到确认应成功: {res:?}");
    client.stop().await;

    let (client, _listener) = test_client_without_accept(true, 1, Some(5)).await;
    client
        .connected
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let publish = client.publish_side_channel("gw/test/resp", vec![1], 1);
    let drop_slot = async {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if !client.pending_ack.lock().is_empty() {
                    client.pending_ack.lock().clear();
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ack slot registered");
    };
    let (res, _) = tokio::join!(publish, drop_slot);
    assert!(res.is_err(), "等待确认期间槽位被丢弃应报错");
    client.stop().await;

    let (client, _listener) = test_client_without_accept(true, 1, Some(0)).await;
    client
        .connected
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let res = client
        .publish_side_channel("gw/test/resp", vec![1], 1)
        .await;
    assert!(res.is_err());
    assert!(
        res.unwrap_err().contains("超时"),
        "0s ack_timeout 应走超时回收槽位"
    );
    client.stop().await;
}

#[tokio::test]
async fn broker_loopback_prechecks_and_publish_failure() {
    let (disabled, _l) = test_client_without_accept(false, 0, Some(1)).await;
    let payload = cmd_json(
        "loop-disabled",
        now_ms(),
        5000,
        "alice",
        r#"[{"point_id":"p1","value":1}]"#,
    );
    assert!(disabled
        .broker_loopback_command(&payload)
        .await
        .unwrap_err()
        .contains("未启用"));
    disabled.stop().await;

    let (client, _l) = test_client_without_accept(true, 0, Some(1)).await;
    assert!(client
        .broker_loopback_command(&payload)
        .await
        .unwrap_err()
        .contains("未连接"));
    client
        .connected
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(client
        .broker_loopback_command(&payload)
        .await
        .unwrap_err()
        .contains("尚未完成指令主题订阅"));
    *client.command_subscribe_error.write() = Some("SUBACK 拒绝".to_string());
    assert!(client
        .broker_loopback_command(&payload)
        .await
        .unwrap_err()
        .contains("SUBACK 拒绝"));
    client
        .command_subscribed
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let big = vec![b' '; MAX_COMMAND_PAYLOAD_BYTES + 1];
    assert!(client
        .broker_loopback_command(&big)
        .await
        .unwrap_err()
        .contains("过大"));
    assert!(client
        .broker_loopback_command(b"not json")
        .await
        .unwrap_err()
        .contains("不是合法 JSON"));
    assert!(client
        .broker_loopback_command(br#"{"version":2}"#)
        .await
        .unwrap_err()
        .contains("缺少 request_id"));
    let _rx = client
        .command
        .register_debug_waiter("loop-dup")
        .expect("pre-register");
    let dup = cmd_json(
        "loop-dup",
        now_ms(),
        5000,
        "alice",
        r#"[{"point_id":"p1","value":1}]"#,
    );
    assert!(client
        .broker_loopback_command(&dup)
        .await
        .unwrap_err()
        .contains("已有"));
    client.command.cancel_debug_waiter("loop-dup");
    client.publish_semaphore.close();
    let fail = cmd_json(
        "loop-pubfail",
        now_ms(),
        5000,
        "alice",
        r#"[{"point_id":"p1","value":1}]"#,
    );
    assert!(client
        .broker_loopback_command(&fail)
        .await
        .unwrap_err()
        .contains("发布指令到 Broker 失败"));
    client.stop().await;
}

#[tokio::test]
async fn broker_loopback_waiter_outcomes() {
    let (client, _l) = test_client_without_accept(true, 0, Some(1)).await;
    client
        .connected
        .store(true, std::sync::atomic::Ordering::SeqCst);
    client
        .command_subscribed
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let client = Arc::new(client);
    let mk_resp = |rid: &str| CommandResponse {
        version: 2,
        request_id: rid.into(),
        gateway_id: "gateway".into(),
        operation: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: "done".into(),
        results: vec![],
        received_at_ms: 1,
        completed_at_ms: 1,
    };

    let ok_payload = cmd_json(
        "loop-ok",
        now_ms(),
        5000,
        "alice",
        r#"[{"point_id":"p1","value":1}]"#,
    );
    let c = client.clone();
    let task = tokio::spawn(async move { c.broker_loopback_command(&ok_payload).await });
    wait_debug_waiter(&client, "loop-ok").await;
    let resp = mk_resp("loop-ok");
    client.command.notify_debug_waiters(&resp, true);
    assert_eq!(task.await.expect("join").expect("ok"), resp);

    let fail_payload = cmd_json(
        "loop-fail",
        now_ms(),
        5000,
        "alice",
        r#"[{"point_id":"p1","value":1}]"#,
    );
    let c = client.clone();
    let task = tokio::spawn(async move { c.broker_loopback_command(&fail_payload).await });
    wait_debug_waiter(&client, "loop-fail").await;
    client
        .command
        .notify_debug_waiters(&mk_resp("loop-fail"), false);
    assert!(task
        .await
        .expect("join")
        .unwrap_err()
        .contains("响应发布失败"));

    let cancel_payload = cmd_json(
        "loop-cancel",
        now_ms(),
        5000,
        "alice",
        r#"[{"point_id":"p1","value":1}]"#,
    );
    let c = client.clone();
    let task = tokio::spawn(async move { c.broker_loopback_command(&cancel_payload).await });
    wait_debug_waiter(&client, "loop-cancel").await;
    client.command.cancel_debug_waiter("loop-cancel");
    assert!(task
        .await
        .expect("join")
        .unwrap_err()
        .contains("等待被取消"));
    Arc::try_unwrap(client)
        .ok()
        .expect("unique client")
        .stop()
        .await;
}

#[tokio::test]
async fn command_worker_loop_processes_and_publishes_response() {
    let (client, _l) = test_client_without_accept(true, 0, Some(1)).await;
    let client = Arc::new(client);
    let (tx, rx) = mpsc::channel(2);
    let c = client.clone();
    let handle = tokio::spawn(async move { command_worker_loop(rx, c).await });
    tx.send(b"not json".to_vec()).await.expect("send");
    drop(tx);
    tokio::time::timeout(std::time::Duration::from_secs(3), handle)
        .await
        .expect("worker exit")
        .expect("join");
    Arc::try_unwrap(client)
        .ok()
        .expect("unique client")
        .stop()
        .await;
}

#[test]
fn dedup_cache_expired_reinsert_does_not_evict_fresh_entry() {
    let mut cache = DedupCache::default();
    let mk = |rid: &str, ts: u64| CommandResponse {
        version: 2,
        request_id: rid.into(),
        gateway_id: "gateway".into(),
        operation: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: String::new(),
        results: vec![],
        received_at_ms: ts,
        completed_at_ms: ts,
    };
    let now = 1_000_000u64;
    cache.insert("r1".into(), mk("r1", 1), now, 1_000);
    // 超过去重保留期后过期并被 get 清理
    let later = now + DEDUP_TTL_MS + 1;
    assert!(cache.get("r1", later).is_none());
    // 同 request_id 重新插入，不应在 order 中残留旧项（否则容量淘汰时会误删新鲜缓存）
    cache.insert("r1".into(), mk("r1", 2), later, 1_000);
    assert_eq!(cache.order.iter().filter(|id| *id == "r1").count(), 1);
    assert!(cache.get("r1", later + 1).is_some());
}
