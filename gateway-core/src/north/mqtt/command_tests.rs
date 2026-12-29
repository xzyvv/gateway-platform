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

fn cmd_json(rid: &str, ts: u64, ttl: u64, operator: &str, writes: &str) -> Vec<u8> {
    format!(
        r#"{{"version":1,"request_id":"{rid}","gw_id":"gateway","op":"write_points","ts":{ts},"ttl_ms":{ttl},"operator":"{operator}","writes":{writes}}}"#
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
    let payload = cmd_json("r1", now, 5000, "alice", r#"[{"id":"p1","value":12.5}]"#);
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
        r#"[{"id":"p1","value":1}]"#,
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
            r#"[{"id":"p1","value":1}]"#,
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
            r#"[{"id":"p1","value":1},{"id":"p2","value":2},{"id":"p3","value":3}]"#,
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
            r#"[{"id":"p1","value":1},{"id":"p2","value":2}]"#,
        ))
        .await;
    assert_eq!(r.status, "partial");
    assert_eq!(r.code, "PARTIAL");
    assert_eq!(r.results[1].outcome, "failed");
    assert!(r.results[1]
        .message
        .as_deref()
        .unwrap()
        .contains("not_writable"));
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
        r#"{{"version":2,"request_id":"r-ver","op":"write_points","ts":{now},"writes":[]}}"#
    );
    let r = p.handle(payload.as_bytes()).await;
    assert_eq!(r.code, "UNSUPPORTED_VERSION");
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
        version: 1,
        request_id: "w1".into(),
        gw_id: "gateway".into(),
        op: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: "done".into(),
        results: vec![],
        ts: 1,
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
        version: 1,
        request_id: "r-long".into(),
        gw_id: "gateway".into(),
        op: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: String::new(),
        results: vec![],
        ts: 1,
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

#[test]
fn dedup_cache_idempotency_key_replays_or_conflicts() {
    let mut cache = DedupCache::default();
    let resp = CommandResponse {
        version: 1,
        request_id: "r1".into(),
        gw_id: "gateway".into(),
        op: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: String::new(),
        results: vec![],
        ts: 1,
    };
    let now = 1_000_000u64;
    cache.insert("r1".into(), resp.clone(), now, 1_000);
    cache.bind_idem("k1".into(), "fp1".into(), "r1");
    assert_eq!(
        cache.get_idem("k1", now + 1, "fp1"),
        Some(Ok(resp)),
        "同 key 同指纹必须回放首次响应"
    );
    assert_eq!(
        cache.get_idem("k1", now + 1, "fp2"),
        Some(Err(())),
        "同 key 不同内容必须判冲突"
    );
    assert!(cache.get_idem("k2", now + 1, "fp1").is_none());
    assert!(
        cache
            .get_idem("k1", now + DEDUP_TTL_MS + 1, "fp1")
            .is_none(),
        "原请求缓存过期后 key 不再命中"
    );
}

#[tokio::test]
async fn idempotency_key_replays_across_request_ids_and_rejects_conflict() {
    let exec = Arc::new(FakeExecutor {
        results: vec![ok_result("p1", 12.5)],
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let p = processor(exec.clone());
    let now = now_ms();
    let mk = |rid: &str, value: f64| {
        format!(
            r#"{{"version":1,"request_id":"{rid}","gw_id":"gateway","op":"write_points","ts":{now},"ttl_ms":5000,"operator":"alice","idempotency_key":"key-1","writes":[{{"id":"p1","value":{value}}}]}}"#
        )
        .into_bytes()
    };
    let r1 = p.handle(&mk("r-a", 12.5)).await;
    assert_eq!(r1.status, "ok");
    let r2 = p.handle(&mk("r-b", 12.5)).await;
    assert_eq!(r2.status, "ok");
    assert_eq!(
        r2.request_id, "r-b",
        "跨 request_id 回放需回填当前 request_id"
    );
    assert_eq!(
        exec.calls.load(std::sync::atomic::Ordering::Relaxed),
        1,
        "同 idempotency_key 同内容不得二次执行写入"
    );
    let r3 = p.handle(&mk("r-c", 99.0)).await;
    assert_eq!(r3.status, "rejected");
    assert_eq!(r3.code, "IDEMPOTENCY_CONFLICT");
    assert_eq!(
        exec.calls.load(std::sync::atomic::Ordering::Relaxed),
        1,
        "同 idempotency_key 不同内容不得执行写入"
    );
}

#[test]
fn dedup_cache_expired_reinsert_does_not_evict_fresh_entry() {
    let mut cache = DedupCache::default();
    let mk = |rid: &str, ts: u64| CommandResponse {
        version: 1,
        request_id: rid.into(),
        gw_id: "gateway".into(),
        op: "write_points".into(),
        status: "ok".into(),
        code: "OK".into(),
        message: String::new(),
        results: vec![],
        ts,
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
