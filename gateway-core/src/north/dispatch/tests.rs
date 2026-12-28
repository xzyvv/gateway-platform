use super::*;
use crate::engine::model::DataPoint;
use crate::engine::model::Quality;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// 测试用 connector：累加计数；`fail` 时模拟投递失败（错误只应被记 warn）。
struct TestConnector {
    name_str: String,
    count: AtomicUsize,
    fail: bool,
}

#[async_trait::async_trait]
impl crate::north::NorthConnector for TestConnector {
    fn name(&self) -> &str {
        &self.name_str
    }
    async fn start(&self) -> crate::engine::error::GatewayResult<()> {
        Ok(())
    }
    async fn stop(&self) {}
    async fn publish_batch(&self, _batch: &[DataPoint]) -> crate::engine::error::GatewayResult<()> {
        self.count.fetch_add(1, Ordering::Relaxed);
        if self.fail {
            // 失败 connector：每次投递都报错，验证不影响其它 connector
            return Err(crate::engine::error::GatewayError::Protocol(
                "injected publish failure".into(),
            ));
        }
        Ok(())
    }
    fn health(&self) -> crate::north::ConnectorHealth {
        crate::north::ConnectorHealth::default()
    }
    fn is_enabled(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn test_north_dispatcher_fanout() {
    let (tx, rx) = crate::north::NorthFeed::channel(16);
    let mgr = NorthDispatcher::new(rx);

    let s1 = Arc::new(TestConnector {
        name_str: "s1".into(),
        count: AtomicUsize::new(0),
        fail: false,
    });
    let s2 = Arc::new(TestConnector {
        name_str: "s2".into(),
        count: AtomicUsize::new(0),
        fail: false,
    });
    mgr.register_connector(s1.clone() as Arc<dyn NorthConnector>);
    mgr.register_connector(s2.clone() as Arc<dyn NorthConnector>);
    assert_eq!(mgr.connector_count(), 2);

    let mgr_clone = mgr.clone();
    let run_handle = tokio::spawn(async move { mgr_clone.run().await });
    tokio::task::yield_now().await;

    // 推 5 批（直接投递到北向专用队列）
    for i in 0..5 {
        tx.send(Arc::new(vec![DataPoint::good(
            &format!("p{}", i),
            "d1",
            i as f64,
            i as f64,
            "u16",
        )]))
        .await
        .unwrap();
    }

    // 等 fan-out 跑完
    for _ in 0..100 {
        if s1.count.load(Ordering::Relaxed) == 5 && s2.count.load(Ordering::Relaxed) == 5 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    // 每个 connector 收到 5 批
    assert_eq!(s1.count.load(Ordering::Relaxed), 5);
    assert_eq!(s2.count.load(Ordering::Relaxed), 5);
    let metrics = mgr.prometheus_lines();
    assert!(metrics.contains("gateway_north_connector_publish_calls_total{connector=\"s1\"} 5"));
    assert!(metrics.contains("gateway_north_connector_publish_calls_total{connector=\"s2\"} 5"));
    assert!(metrics.contains("gateway_north_connector_publish_active{connector=\"s1\"} 0"));

    // 触发 shutdown，run 应该退出
    mgr.shutdown_token().shutdown();
    let _ = tokio::time::timeout(std::time::Duration::from_millis(200), run_handle).await;
}

#[tokio::test]
async fn test_north_dispatcher_empty_connectors() {
    let (tx, rx) = crate::north::NorthFeed::channel(16);
    let mgr = NorthDispatcher::new(rx);
    assert_eq!(mgr.connector_count(), 0);

    let mgr_clone = mgr.clone();
    let run_handle = tokio::spawn(async move { mgr_clone.run().await });
    tokio::task::yield_now().await;

    // 推 1 批（无 connector 注册，不应 panic）
    tx.send(Arc::new(vec![DataPoint::good("p", "d", 1.0, 1.0, "u16")]))
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;

    mgr.shutdown_token().shutdown();
    let _ = tokio::time::timeout(std::time::Duration::from_millis(200), run_handle).await;
}

#[tokio::test]
async fn test_connector_publish_batch_no_panic_on_empty() {
    // 验证 publish_batch(&[]) 不会 panic
    let connector = TestConnector {
        name_str: "test".into(),
        count: AtomicUsize::new(0),
        fail: false,
    };
    let _ = connector.publish_batch(&[]).await;
    // TestConnector.publish_batch always increments (regardless of batch size)
    assert_eq!(connector.count.load(Ordering::Relaxed), 1);
    // 关闭 unused 警告
    let _ = Quality::Good;
}

/// r66-SD1 契约：`shutdown_token().shutdown()` 后 NorthDispatcher 的 run
/// JoinHandle 必须在 5s 内 resolve。
///
/// graceful_shutdown 依赖此保证——若 JoinHandle 不 resolve（shutdown 信号丢失
/// / run 循环死锁），停机序会白等 5s 才推进，且 systemd SIGKILL 时 run task
/// 会被硬杀，发送端计数异常。此处锁死该行为。
#[tokio::test]
async fn r66_north_dispatcher_run_exits_after_shutdown() {
    let (_tx, rx) = crate::north::NorthFeed::channel(16);
    let mgr = NorthDispatcher::new(rx);

    let mgr_clone = mgr.clone();
    let run_handle = tokio::spawn(async move { mgr_clone.run().await });
    tokio::task::yield_now().await;

    // 触发 shutdown
    mgr.shutdown_token().shutdown();
    let res = tokio::time::timeout(std::time::Duration::from_secs(5), run_handle).await;
    assert!(
        res.is_ok(),
        "r66: shutdown 后 NorthDispatcher run 循环必须退出（停机序 await 其 JoinHandle）"
    );
    // 句柄应 Ok(())——run 正常 break（非 panic 路径）
    assert!(
        res.unwrap().is_ok(),
        "r66: NorthDispatcher run 应正常结束（Ok），不应是 JoinError"
    );
}

/// 第 5 层验收：发送端全部 drop 后 run 必须自然退出（不依赖 shutdown 信号）。
#[tokio::test]
async fn north_dispatcher_exits_when_feed_closed() {
    let (tx, rx) = crate::north::NorthFeed::channel(4);
    let mgr = NorthDispatcher::new(rx);
    let mgr_clone = mgr.clone();
    let run_handle = tokio::spawn(async move { mgr_clone.run().await });
    tokio::task::yield_now().await;

    drop(tx);
    let res = tokio::time::timeout(std::time::Duration::from_secs(5), run_handle).await;
    assert!(res.is_ok(), "发送端关闭后 run 必须退出，否则停机序会白等");
    assert!(res.unwrap().is_ok(), "run 应正常结束");
}

/// 第 5 层验收：小容量 + 慢消费时 send 背压等待而非丢批，
/// 最终所有批次都到达 connector（对比广播总线会 Lagged 丢帧）。
#[tokio::test]
async fn north_feed_backpressure_delivers_every_batch() {
    let total = 32usize;
    let (tx, rx) = crate::north::NorthFeed::channel(1);
    let mgr = NorthDispatcher::new(rx);
    let connector = Arc::new(TestConnector {
        name_str: "bp".into(),
        count: AtomicUsize::new(0),
        fail: false,
    });
    mgr.register_connector(connector.clone() as Arc<dyn NorthConnector>);

    let mgr_clone = mgr.clone();
    let run_handle = tokio::spawn(async move { mgr_clone.run().await });
    tokio::task::yield_now().await;

    for i in 0..total {
        tx.send(Arc::new(vec![DataPoint::good(
            &format!("p{}", i),
            "d1",
            i as f64,
            i as f64,
            "u16",
        )]))
        .await
        .expect("队列满时应等待而不是失败");
    }

    for _ in 0..200 {
        if connector.count.load(Ordering::Relaxed) == total {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(
        connector.count.load(Ordering::Relaxed),
        total,
        "背压期间不得丢批（广播总线下会被 Lagged 截断）"
    );
    assert!(
        tx.stats().backpressure_events > 0,
        "容量 1 + 连续投递应至少触发一次背压"
    );

    mgr.shutdown_token().shutdown();
    let _ = tokio::time::timeout(std::time::Duration::from_millis(500), run_handle).await;
}

/// I-51：单个 connector 失败只记 warn，不得阻断其它 connector 收齐全部批次。
///
/// `fanout` 用 `join_all` 并发投递，各 connector 的 `publish_batch` 结果彼此独立；
/// 若退化成「一个失败就 return」，健康 connector 会少收批次。
#[tokio::test]
async fn failing_connector_does_not_block_others() {
    let total = 5usize;
    let (tx, rx) = crate::north::NorthFeed::channel(16);
    let mgr = NorthDispatcher::new(rx);

    let failing = Arc::new(TestConnector {
        name_str: "bad".into(),
        count: AtomicUsize::new(0),
        fail: true,
    });
    let healthy = Arc::new(TestConnector {
        name_str: "good".into(),
        count: AtomicUsize::new(0),
        fail: false,
    });
    mgr.register_connector(failing.clone() as Arc<dyn NorthConnector>);
    mgr.register_connector(healthy.clone() as Arc<dyn NorthConnector>);

    let mgr_clone = mgr.clone();
    let run_handle = tokio::spawn(async move { mgr_clone.run().await });
    tokio::task::yield_now().await;

    for i in 0..total {
        tx.send(Arc::new(vec![DataPoint::good(
            &format!("p{}", i),
            "d1",
            i as f64,
            i as f64,
            "u16",
        )]))
        .await
        .unwrap();
    }

    for _ in 0..200 {
        if healthy.count.load(Ordering::Relaxed) == total {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    assert_eq!(
        healthy.count.load(Ordering::Relaxed),
        total,
        "失败 connector 不得阻断其它 connector 收齐全部批次"
    );
    assert_eq!(
        failing.count.load(Ordering::Relaxed),
        total,
        "失败 connector 每批仍会被调用（错误只在 fanout 内记 warn）"
    );
    let metrics = mgr.prometheus_lines();
    assert!(metrics.contains("gateway_north_connector_publish_errors_total{connector=\"bad\"} 5"));
    assert!(metrics.contains("gateway_north_connector_publish_errors_total{connector=\"good\"} 0"));

    mgr.shutdown_token().shutdown();
    let _ = tokio::time::timeout(std::time::Duration::from_millis(500), run_handle).await;
}

/// I-51：停机信号到达时，队列中已积压的批次必须先 drain 再退出。
///
/// 停机窗口里 `run` 若直接 break，末尾几批上行数据会永久丢失；
/// 正确语义是 shutdown 分支先 `try_recv` 把积压全部 fan-out 出去。
#[tokio::test]
async fn dispatcher_drains_pending_batches_before_exit() {
    let total = 5usize;
    let (tx, rx) = crate::north::NorthFeed::channel(16);
    let mgr = NorthDispatcher::new(rx);

    let connector = Arc::new(TestConnector {
        name_str: "drain".into(),
        count: AtomicUsize::new(0),
        fail: false,
    });
    mgr.register_connector(connector.clone() as Arc<dyn NorthConnector>);

    // 先在队列里积压，run 尚未启动（接收端还没被 take 走）
    for i in 0..total {
        tx.send(Arc::new(vec![DataPoint::good(
            &format!("p{}", i),
            "d1",
            i as f64,
            i as f64,
            "u16",
        )]))
        .await
        .unwrap();
    }

    let mgr_clone = mgr.clone();
    let run_handle = tokio::spawn(async move { mgr_clone.run().await });
    // 立刻停机：此时队列仍有积压
    mgr.shutdown_token().shutdown();

    let res = tokio::time::timeout(std::time::Duration::from_secs(5), run_handle)
        .await
        .expect("停机后 run 必须在 5s 内退出");
    assert!(res.is_ok(), "run 应正常结束");

    assert_eq!(
        connector.count.load(Ordering::Relaxed),
        total,
        "停机前已积压的批次必须全部 drain，不得被停机窗口截断"
    );
}

/// 停机 drain 阶段单批限时：connector 在 drain 批次上永久卡死时，
/// run 必须在 `DRAIN_BATCH_TIMEOUT` 后有界退出，且指标记录 interrupted
/// 而不是残留 active。
#[tokio::test]
async fn shutdown_drain_times_out_stuck_connector() {
    use crate::north::NorthFeed;

    /// 第 1 批卡在 gate 上，用于把 dispatcher 钉在普通 fan-out 分支；
    /// 放行后第 2 批必然由 drain 处理，并永久卡死。
    struct GatedConnector {
        calls: AtomicUsize,
        release_first: tokio::sync::Notify,
    }

    #[async_trait::async_trait]
    impl crate::north::NorthConnector for GatedConnector {
        fn name(&self) -> &str {
            "gated"
        }
        async fn publish_batch(
            &self,
            _batch: &[DataPoint],
        ) -> crate::engine::error::GatewayResult<()> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                self.release_first.notified().await;
                return Ok(());
            }
            std::future::pending::<()>().await;
            Ok(())
        }
        fn health(&self) -> crate::north::ConnectorHealth {
            crate::north::ConnectorHealth::default()
        }
        fn is_enabled(&self) -> bool {
            true
        }
    }

    let (tx, rx) = NorthFeed::channel(4);
    let mgr = NorthDispatcher::new(rx);
    let connector = Arc::new(GatedConnector {
        calls: AtomicUsize::new(0),
        release_first: tokio::sync::Notify::new(),
    });
    mgr.register_connector(connector.clone() as Arc<dyn NorthConnector>);

    let runner = mgr.clone();
    let handle = tokio::spawn(async move { runner.run().await });

    // 第 1 批进入 fan-out 后卡在 gate 上，保证 dispatcher 停在普通分支。
    tx.send(Arc::new(vec![DataPoint::good("p1", "d1", 1.0, 1.0, "u16")]))
        .await
        .expect("北向入队失败");
    for _ in 0..100 {
        if connector.calls.load(Ordering::SeqCst) == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(connector.calls.load(Ordering::SeqCst), 1);

    // 第 2 批先入队再触发停机，最后放行第 1 批：dispatcher 回到 select 时
    // shutdown 分支优先（biased），第 2 批只能进入 drain，从而命中批级超时。
    tx.send(Arc::new(vec![DataPoint::good("p2", "d1", 2.0, 2.0, "u16")]))
        .await
        .expect("北向入队失败");
    mgr.shutdown_token().shutdown();
    connector.release_first.notify_one();

    let started = std::time::Instant::now();
    let res = tokio::time::timeout(DRAIN_BATCH_TIMEOUT + Duration::from_secs(2), handle).await;
    let elapsed = started.elapsed();
    assert!(
        res.is_ok(),
        "drain 中卡死的 connector 必须被批级超时截断且有界退出，elapsed={elapsed:?}"
    );
    assert!(res.unwrap().is_ok(), "run 应正常返回");
    assert!(
        elapsed >= DRAIN_BATCH_TIMEOUT,
        "应等到批级超时才放弃，elapsed={elapsed:?}"
    );

    let metrics = mgr.prometheus_lines();
    // 被超时取消的那次也会由 RAII Drop 落账（calls +1），因此是 2 而不是 1；
    // 关键是不能残留 active，且必须记 1 次错误。
    assert!(
        metrics.contains("gateway_north_connector_publish_calls_total{connector=\"gated\"} 2"),
        "正常批与超时批都应落账；实际指标:\n{metrics}"
    );
    assert!(
        metrics.contains("gateway_north_connector_publish_errors_total{connector=\"gated\"} 1"),
        "被超时取消的批次必须按 interrupted 记为错误；实际指标:\n{metrics}"
    );
    assert!(
        metrics.contains("gateway_north_connector_publish_active{connector=\"gated\"} 0"),
        "超时后不得残留 active 状态；实际指标:\n{metrics}"
    );
}

/// 带外部 ShutdownToken 构造、重复 run 保护、以及 connector 默认生命周期钩子。
///
/// `with_shutdown` 供进程级停机协调复用同一令牌；`run` 只能启动一次，
/// 重复调用必须立即返回而不是抢走接收端；`start`/`stop` 的默认实现是 no-op，
/// 不覆盖它们的 connector 也必须能正常完成启动/停止流程。
#[tokio::test]
async fn with_shutdown_duplicate_run_guard_and_default_hooks() {
    use crate::engine::error::GatewayResult;
    use crate::north::{ConnectorHealth, NorthConnector, NorthFeed};

    struct MinimalConnector;

    #[async_trait::async_trait]
    impl NorthConnector for MinimalConnector {
        fn name(&self) -> &str {
            "minimal"
        }
        async fn publish_batch(&self, _batch: &[DataPoint]) -> GatewayResult<()> {
            Ok(())
        }
        fn health(&self) -> ConnectorHealth {
            ConnectorHealth::default()
        }
        fn is_enabled(&self) -> bool {
            true
        }
    }

    let (_tx, rx) = NorthFeed::channel(4);
    let shutdown = ShutdownToken::new();
    let mgr = NorthDispatcher::with_shutdown(rx, shutdown.clone());
    assert_eq!(mgr.connector_count(), 0);

    // 默认 start/stop 走 trait 默认实现（no-op）
    let connector = MinimalConnector;
    connector.start().await.expect("默认 start 应成功");
    connector.stop().await;

    let runner = mgr.clone();
    let handle = tokio::spawn(async move { runner.run().await });
    // 让首轮 run 先 take 走接收端并停在 select 上
    tokio::task::yield_now().await;
    tokio::task::yield_now().await;

    // 重复调用 run 必须立即返回（不得再消费队列）
    tokio::time::timeout(Duration::from_secs(1), mgr.run())
        .await
        .expect("重复 run 应立即返回");

    shutdown.shutdown();
    let res = tokio::time::timeout(Duration::from_secs(1), handle)
        .await
        .expect("shutdown 后首轮 run 应退出");
    assert!(res.is_ok(), "首轮 run 应正常返回");
}
