//! 北向第 5 层队列（`NorthFeed`）的四条**行为**契约（不只是计数）。
//!
//! 1. 背压策略：队列满时 `send` 挂起等待空位（阻塞），既不丢最旧也不丢最新，
//!    且投递顺序保持 FIFO。本文件用「生产任务是否真的停住 + 批次内容是否原样」
//!    来断言策略，而不是只看 `backpressure_events > 0`。
//! 2. 断线收敛：北向上行中断（消费者停摆）时，积压封顶在容量、生产端被挂起；
//!    链路恢复后积压回落至 0，全部批次按序恰好投递一次（不丢、不重）。
//! 3. 全链路隔离边界：NorthFeed 堵满时，当前批及此前微批先交给 DataQueue，
//!    再等待北向空位；恢复后两路必须按序收齐全部点位，不得丢失或重复。
//! 4. 停机边界：pending send 期间触发停机后，NorthDispatcher drain 必须让
//!    等待中的批次继续交付并退出，不能用 select 直接取消未交付批次。
//!
//! 与 MQTT 协议层的断线重连（`tests/chaos/scenarios.rs` 场景 26：broker 主动断开
//! → 客户端退避重连 → outbox replay → 队列排空）互补：本文件锁定**队列这一层**
//! 的收敛性，不依赖真实 broker，可在常规 CI（非 chaos job）中稳定运行。

use std::sync::Arc;
use std::time::Duration;

use gateway_core::config::PointConfig;
use gateway_core::engine::metrics::Metrics;
use gateway_core::engine::model::DataPoint;
use gateway_core::north::{NorthDispatcher, NorthFeed};
use gateway_core::pipeline::quality_rules::QualityRuleRuntime;
use gateway_core::pipeline::{
    CollectedBatch, ConvertEngine, EdgeProcessor, PipelineSpawnInputs, ProcessingPipeline,
    VirtualPointEngine,
};
use gateway_core::queue::DataQueue;

/// 构造一批只含 1 个点位的批次，便于用 `point_id` 断言顺序与内容。
fn batch(i: u64) -> Arc<Vec<DataPoint>> {
    Arc::new(vec![DataPoint::good(
        &format!("p{i}"),
        "d1",
        i as f64,
        i as f64,
        "u16",
    )])
}

/// 取批次内第一个点位的 id（本文件每批只有 1 个点）。
fn only_point_id(batch: &[DataPoint]) -> String {
    assert_eq!(batch.len(), 1, "本测试的批次应只含 1 个点位");
    batch[0].point_id.clone()
}

fn point_config(id: &str) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        bus: "bus0".to_string(),
        protocol: "modbus".to_string(),
        address: "1".to_string(),
        interval: 1,
        ..Default::default()
    }
}

async fn wait_queue_len(queue: &DataQueue, expected: usize) -> usize {
    for _ in 0..200 {
        let len = queue.len().await;
        if len == expected {
            return len;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    queue.len().await
}

/// 场景 A（原 #6）：队列满时必须**阻塞**，而不是丢最旧 / 丢最新。
///
/// 断言方式：
/// - 容量 2 填满后，第 3 次 `send` 在 200ms 后仍未完成（生产任务没结束）；
/// - 挂起期间 `pending_batches` 停在容量值、`sent_batches` 不增长
///   （说明该批既没被"顺手挤掉别人"入队，也没有被丢弃后返回成功）；
/// - 消费端取到的前两批内容仍是 p0 / p1（丢最旧会变成 p1/p2，丢最新会变成 p0/p1
///   但生产端不会阻塞），第 3 批随后按 FIFO 到达（p2）。
#[tokio::test]
async fn feed_full_blocks_instead_of_dropping_and_keeps_fifo_order() {
    let (tx, mut rx) = NorthFeed::channel(2);

    // 填满队列：容量 2 → 两次 send 必须立即成功且不记背压
    tx.send(batch(0))
        .await
        .expect("发送端未关闭，send 不应失败");
    tx.send(batch(1))
        .await
        .expect("发送端未关闭，send 不应失败");
    let filled = tx.stats();
    assert_eq!(filled.capacity, 2, "容量应为构造时传入的值");
    assert_eq!(filled.pending_batches, 2, "两次 send 后应恰好积压 2 批");
    assert_eq!(filled.sent_batches, 2);
    assert_eq!(filled.backpressure_events, 0, "未满时 send 不应记背压事件");

    // 第 3 次 send：队列已满 → 必须挂起。用 clone 出的发送端跑生产任务，
    // 测试侧保留一个句柄读统计。
    let producer = {
        let tx = tx.clone();
        tokio::spawn(async move { tx.send(batch(2)).await.is_ok() })
    };
    // 给生产任务足够时间「如果真的会失败/丢弃，早就返回了」
    tokio::time::sleep(Duration::from_millis(200)).await;

    assert!(
        !producer.is_finished(),
        "队列满时 send 必须挂起等待空位（丢最旧/丢最新都会立即返回）"
    );
    let blocked = tx.stats();
    assert_eq!(
        blocked.pending_batches, 2,
        "挂起期间积压不得变化（不得挤掉旧批或覆盖新批）"
    );
    assert_eq!(blocked.sent_batches, 2, "挂起中的批次不得计入已入队");
    assert_eq!(
        blocked.backpressure_events, 1,
        "满队列 send 必须记一次背压事件"
    );

    // 消费端先取到的必须仍是最早的两批（内容未被覆盖）
    let first = rx.recv().await.expect("队列应仍有数据");
    let second = rx.recv().await.expect("队列应仍有数据");
    assert_eq!(only_point_id(&first), "p0", "FIFO：最早入队的先出");
    assert_eq!(only_point_id(&second), "p1", "FIFO：第二批应原样保留");

    // 空位出现后生产端自动继续，第 3 批按 FIFO 入队
    let third = rx.recv().await.expect("第 3 批应在背压解除后到达");
    assert_eq!(only_point_id(&third), "p2", "FIFO：第 3 批应最后到达");
    assert!(producer.await.expect("生产任务不应 panic"), "send 不应失败");

    let converged = tx.stats();
    assert_eq!(converged.pending_batches, 0, "全部消费后不得残留积压");
    assert_eq!(converged.sent_batches, 3, "3 批应全部成功入队（0 丢失）");
}

/// 场景 B（原 #4）：北向上行中断 → 积压冲高并封顶 → 恢复后回落至 0。
///
/// 「断线」用消费者停摆建模（等价于上行链路不可用期间 NorthDispatcher 无法
/// 把批次交出去）；「重连」即消费者恢复取数。断言：
/// - 中断期间积压停在容量上限（不会无限增长，也不会越过容量）；
/// - 生产端被挂起（背压真实生效，而不是静默丢弃后继续跑）；
/// - 恢复后积压归零，20 批**按序恰好各到一次**（不丢不重）；
/// - 恢复后新的 send 立即返回（队列未死锁）。
#[tokio::test]
async fn north_feed_pending_peaks_at_capacity_then_converges_after_recovery() {
    const CAPACITY: usize = 4;
    const TOTAL: u64 = 20;

    let (tx, mut rx) = NorthFeed::channel(CAPACITY);
    let probe = tx.clone();

    let producer = tokio::spawn(async move {
        for i in 0..TOTAL {
            tx.send(batch(i))
                .await
                .expect("发送端未关闭，send 不应失败");
        }
        tx
    });

    // 断链窗口：无人消费 → 队列填满后生产端被背压挂起
    tokio::time::sleep(Duration::from_millis(300)).await;
    let stalled = probe.stats();
    assert_eq!(stalled.capacity, CAPACITY);
    assert_eq!(
        stalled.pending_batches, CAPACITY,
        "断链期间积压必须封顶在容量，不能无限增长"
    );
    assert_eq!(
        stalled.sent_batches, CAPACITY as u64,
        "断链期间只有容量内的批次能入队"
    );
    assert!(
        stalled.backpressure_events > 0,
        "断链期间必须触发背压（否则说明数据被静默丢弃）"
    );
    assert!(!producer.is_finished(), "队列满时生产端必须被挂起");

    // 链路恢复：消费者开始取数
    let mut received = Vec::new();
    while (received.len() as u64) < TOTAL {
        let b = rx.recv().await.expect("恢复后应能取完所有批次");
        received.push(only_point_id(&b));
    }

    let expected: Vec<String> = (0..TOTAL).map(|i| format!("p{i}")).collect();
    assert_eq!(
        received, expected,
        "恢复后必须按入队顺序恰好各投递一次（不丢批、不重复、不乱序）"
    );

    let tx = producer.await.expect("生产任务不应 panic");
    let converged = tx.stats();
    assert_eq!(converged.pending_batches, 0, "收敛：积压必须回落到 0");
    assert_eq!(converged.sent_batches, TOTAL, "收敛：全部批次都应已入队");

    // 队列未死锁：恢复后新批次可立即入队并取出
    tokio::time::timeout(Duration::from_millis(500), tx.send(batch(999)))
        .await
        .expect("恢复后 send 必须立即完成，而不是继续被背压挂起")
        .expect("发送端仍存活，send 不应失败");
    let tail = rx.recv().await.expect("恢复后新批次应能取出");
    assert_eq!(only_point_id(&tail), "p999");
}

/// 场景 C：NorthFeed 堵满时，当前批及此前微批必须先交给 DataQueue，
/// 再允许 `send().await` 阻塞北向，避免慢北向推迟本地可靠队列接收。
#[tokio::test]
async fn feed_full_flushes_local_enqueue_before_blocking_and_recovers() {
    let queue = Arc::new(DataQueue::new_memory().expect("内存队列初始化失败"));
    let (north_tx, mut north_rx) = NorthFeed::channel(1);
    let feed_probe = north_tx.clone();
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        convert: ConvertEngine::empty(),
        virtual_points: VirtualPointEngine::empty(),
        quality_rules: Arc::new(QualityRuleRuntime::default()),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: Some(north_tx),
        buffer: 16,
        metrics: Arc::new(Metrics::default()),
    });

    // 第一批先占满容量 1 的 NorthFeed；不等待本地 10ms 微批窗口，
    // 让第二批背压同时覆盖「此前 accum + 当前批」的强制 flush。
    pipeline
        .submit(CollectedBatch::new(vec![(
            point_config("p0"),
            DataPoint::good("p0", "d1", 0.0, 0.0, "u16"),
        )]))
        .await;
    for _ in 0..200 {
        let stats = feed_probe.stats();
        if stats.pending_batches == 1 && stats.pending_points == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let first_stats = feed_probe.stats();
    assert_eq!(first_stats.pending_batches, 1);
    assert_eq!(first_stats.pending_points, 1);
    assert_eq!(first_stats.sent_points, 1);

    // 第二批 try_send 发现队列满：run 先 flush 本地微批，再在 NorthFeed.send 等待。
    pipeline
        .submit(CollectedBatch::new(vec![(
            point_config("p1"),
            DataPoint::good("p1", "d1", 1.0, 1.0, "u16"),
        )]))
        .await;
    let mut backpressure_observed = false;
    for _ in 0..200 {
        if feed_probe.stats().backpressure_events > 0 {
            backpressure_observed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(backpressure_observed, "第二批应触发 NorthFeed 背压");
    assert_eq!(
        wait_queue_len(&queue, 2).await,
        2,
        "NorthFeed 等待前必须已 flush 当前批及此前微批"
    );
    let blocked_stats = feed_probe.stats();
    assert_eq!(blocked_stats.pending_batches, 1);
    assert_eq!(blocked_stats.pending_points, 1, "等待中的点不得计入已入队");
    assert_eq!(blocked_stats.sent_points, 1);

    // 消费端恢复后，两批必须按 FIFO 交付，本地队列也只能各收到一次。
    let first = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("恢复后应取出第一批")
        .expect("NorthFeed 不应关闭");
    let second = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("恢复后应取出第二批")
        .expect("NorthFeed 不应关闭");
    assert_eq!(only_point_id(&first), "p0");
    assert_eq!(only_point_id(&second), "p1");
    for _ in 0..200 {
        let stats = feed_probe.stats();
        if stats.pending_points == 0 && stats.sent_points == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(feed_probe.stats().pending_points, 0);
    assert_eq!(feed_probe.stats().sent_points, 2);
    assert_eq!(
        wait_queue_len(&queue, 2).await,
        2,
        "背压解除后本地队列仍只能各收到一次"
    );

    let queued = queue.dequeue(10).await.expect("读取本地队列失败");
    let ids: Vec<String> = queued.into_iter().map(|item| item.point_id).collect();
    assert_eq!(ids, vec!["p0".to_string(), "p1".to_string()]);
    pipeline.shutdown();
}

/// 场景 D：pending send 期间执行生产停机顺序，不取消未交付批次。
///
/// bootstrap 先等待 Pipeline 完成，期间 dispatcher 正常消费并释放 pending send；
/// 随后才通知 dispatcher drain，不再依赖固定 500ms 猜测或承担提前退出竞态。
#[tokio::test]
async fn feed_full_shutdown_drains_pending_batch_before_exit() {
    let queue = Arc::new(DataQueue::new_memory().expect("内存队列初始化失败"));
    let (north_tx, north_rx) = NorthFeed::channel(1);
    let feed_probe = north_tx.clone();
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        convert: ConvertEngine::empty(),
        virtual_points: VirtualPointEngine::empty(),
        quality_rules: Arc::new(QualityRuleRuntime::default()),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: Some(north_tx),
        buffer: 16,
        metrics: Arc::new(Metrics::default()),
    });

    for index in 0..2 {
        let point_id = format!("p{index}");
        pipeline
            .submit(CollectedBatch::new(vec![(
                point_config(&point_id),
                DataPoint::good(&point_id, "d1", index as f64, index as f64, "u16"),
            )]))
            .await;
    }
    for _ in 0..200 {
        if feed_probe.stats().backpressure_events > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(feed_probe.stats().backpressure_events > 0);
    assert_eq!(wait_queue_len(&queue, 2).await, 2);

    let dispatcher = NorthDispatcher::new(north_rx);
    let dispatcher_run = dispatcher.clone();
    let handle = tokio::spawn(async move { dispatcher_run.run().await });

    // 与 bootstrap 一致：先通知 pipeline 并等待 run 真实退出，再关闭主发送端，
    // 最后通知 dispatcher drain。dispatcher 在 wait_done 期间仍正常消费，
    // 因而 pending sender 能交付第二批，不会与提前退出形成竞态。
    pipeline.shutdown();
    tokio::time::timeout(Duration::from_secs(2), pipeline.wait_done())
        .await
        .expect("pipeline 必须在背压解除后退出");
    pipeline.close_north_feed();
    dispatcher.shutdown_token().shutdown();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("dispatcher 必须在 drain 后退出")
        .expect("dispatcher task 不应 panic");

    for _ in 0..200 {
        let stats = feed_probe.stats();
        if stats.sent_points == 2 && stats.pending_points == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(feed_probe.stats().sent_points, 2);
    assert_eq!(feed_probe.stats().pending_points, 0);
    assert_eq!(queue.len().await, 2, "本地队列不得因停机重复入队");
}
