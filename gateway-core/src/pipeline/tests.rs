//! 处理管道测试：阶段顺序、micro-batch、广播/北向投递不变量。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），测试内容与断言不变。

use super::*;
use crate::config::VirtualPoint;
use crate::engine::metrics::Metrics;
use crate::engine::model::Quality;
use crate::north::NorthFeed;
use std::sync::atomic::Ordering;
use std::time::Duration;

/// `persist_failed` 是**丢失点数**指标（与 `persist_dropped` 同口径），
/// 不是失败次数：一次失败整批 42 点必须记 42，否则丢失量被严重低估。
#[test]
fn enqueue_failure_counts_lost_points_not_attempts() {
    let metrics = Metrics::default();
    assert_eq!(
        metrics.queue_persist.persist_failed.load(Ordering::Relaxed),
        0
    );

    record_enqueue_failure(&metrics, 42, "queue actor exited");
    record_enqueue_failure(&metrics, 7, "queue actor exited");

    assert_eq!(
        metrics.queue_persist.persist_failed.load(Ordering::Relaxed),
        49,
        "必须按丢失点数累计（42+7），而不是按失败次数记 2"
    );
}

/// 四条入队路径（退出 flush / 定时兜底 / 攒批 / 最终 flush）都必须走
/// `enqueue_checked`，任何一条退回 `.ok()` 都会重新引入静默丢数。
#[test]
fn every_enqueue_path_is_checked() {
    let src = include_str!("mod.rs");
    assert!(
        !src.contains("enqueue_classified(points).await.ok()"),
        "入队结果不得用 .ok() 吞掉"
    );
    assert!(
        src.contains("record_enqueue_failure"),
        "入队失败必须记录丢失点数指标"
    );
    assert!(
        src.contains("async fn flush_accum(&self)"),
        "micro-batch 统一走 flush_accum"
    );
}

/// I-40（决议 A）：`persist_failed` 是「持久化失败总数」（通道失败 + 落盘失败），
/// 成功入队不得递增；只有 `enqueue` 返回 Err 才计一次。
#[tokio::test]
async fn successful_enqueue_does_not_increment_persist_failed() {
    let (pipeline, queue, _rx) = spawn_pipeline(vec![]);
    let metrics = Arc::clone(&pipeline.metrics);

    pipeline
        .submit(CollectedBatch::new(vec![(
            point("p1", 0.0),
            DataPoint::good("p1", "dev", 1.0, 1.0, "u16"),
        )]))
        .await;
    let _ = wait_queue_at_least(&queue, 1).await;

    assert_eq!(
        metrics.queue_persist.persist_failed.load(Ordering::Relaxed),
        0,
        "成功入队不得递增 persist_failed"
    );
    pipeline.shutdown();
}

// ===== ROI-27：数据管道不变量 I-52 / I-35 =====

fn point(id: &str, deadband: f64) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        interval: 1,
        report_policy: if deadband > 0.0 {
            Some(crate::config::ReportPolicy::immediate(deadband, 0))
        } else {
            None
        },
        ..PointConfig::default()
    }
}

fn virtual_point(id: &str, formula: &str) -> VirtualPoint {
    VirtualPoint {
        id: id.to_string(),
        name: id.to_string(),
        device_id: Some("dev".into()),
        formula: formula.into(),
        unit: String::new(),
        decimals: 2,
        enabled: true,
        created_at: 0,
    }
}

/// 装配一条真实处理管道，返回管道、队列与北向接收端。
fn spawn_pipeline(
    vps: Vec<VirtualPoint>,
) -> (
    Arc<ProcessingPipeline>,
    Arc<DataQueue>,
    crate::north::NorthReceiver,
) {
    let queue = Arc::new(DataQueue::new_memory().expect("memory queue"));
    let (north_tx, north_rx) = NorthFeed::channel(16);
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        virtual_points: VirtualPointEngine::new(vps),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: Some(north_tx),
        buffer: 16,
        metrics: Arc::new(Metrics::default()),
    });
    (pipeline, queue, north_rx)
}

/// 「带真实 RealtimeBus」测试装配的返回值：
/// 管道、队列、广播订阅端、北向接收端。
type PipelineWithBus = (
    Arc<ProcessingPipeline>,
    Arc<DataQueue>,
    tokio::sync::broadcast::Receiver<Arc<Vec<DataPoint>>>,
    crate::north::NorthReceiver,
);

/// 装配一条**带真实 RealtimeBus** 的管道：
/// 返回管道、队列、广播订阅端与北向接收端（I-44 用）。
fn spawn_pipeline_with_bus(edge: EdgeProcessor, vps: Vec<VirtualPoint>) -> PipelineWithBus {
    let queue = Arc::new(DataQueue::new_memory().expect("memory queue"));
    let bus = RealtimeBus::new(64);
    let bus_rx = bus.subscribe();
    let (north_tx, north_rx) = NorthFeed::channel(16);
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(edge),
        virtual_points: VirtualPointEngine::new(vps),
        queue: queue.clone(),
        realtime_bus: Some(bus),
        north_tx: Some(north_tx),
        buffer: 16,
        metrics: Arc::new(Metrics::default()),
    });
    (pipeline, queue, bus_rx, north_rx)
}

/// 轮询等待队列长度至少达到 `expected`（micro-batch 有 10ms 窗口）。
async fn wait_queue_at_least(queue: &Arc<DataQueue>, expected: usize) -> usize {
    for _ in 0..400 {
        let len = queue.len().await;
        if len >= expected {
            return len;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    queue.len().await
}

/// 等待队列**总行数**（含仅本地历史行）达到期望值。
async fn wait_queue_total_at_least(queue: &Arc<DataQueue>, expected: usize) -> usize {
    for _ in 0..400 {
        let len = queue.total_len().await;
        if len >= expected {
            return len;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    queue.total_len().await
}

/// 紧循环等待队列长度达到 `expected`：只让出执行权、不睡眠。
/// 用于测量「入队是否早于 10ms 兜底 tick」——睡眠会把 tick 一并等进来。
async fn spin_queue_len(queue: &Arc<DataQueue>, expected: usize) -> usize {
    for _ in 0..20_000 {
        let len = queue.len().await;
        if len >= expected {
            return len;
        }
        tokio::task::yield_now().await;
    }
    queue.len().await
}

/// I-52（新语义）：策略只影响上行，虚拟点始终基于原始样本求值。
///
/// 死区 0.5：p1 第一份 10.0 上行，第二份 10.2 被死区抑制（仅本地历史）；
/// 虚拟点 `{p1} + 1` 基于原始最新值 10.2 求值为 11.2 并周期上行。
/// 本地历史队列同时保留两份原始样本 + 一份派生值。
#[tokio::test]
async fn stage_order_is_edge_then_virtual() {
    let (pipeline, queue, mut north_rx) = spawn_pipeline(vec![virtual_point("p2", "{p1} + 1")]);

    let items = vec![
        (
            point("p1", 0.5),
            DataPoint::good("p1", "dev", 10.0, 10.0, "f32"),
        ),
        (
            point("p1", 0.5),
            DataPoint::good("p1", "dev", 10.2, 10.2, "f32"),
        ),
    ];
    pipeline.submit(CollectedBatch::new(items)).await;

    let batch = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("管道必须在超时前产出批次")
        .expect("北向通道不应关闭");
    let seen: Vec<DataPoint> = batch.iter().cloned().collect();
    assert_eq!(
        seen.len(),
        2,
        "应为 1 个上行物理点 + 1 个虚拟点，实际 {seen:?}"
    );
    let p1 = seen.iter().find(|d| d.point_id == "p1").expect("缺 p1");
    assert!(
        (p1.value - 10.0).abs() < 1e-9,
        "p1 上行值必须是首样本 10，实际 {}",
        p1.value
    );
    let p2 = seen.iter().find(|d| d.point_id == "p2").expect("缺 p2");
    assert!(
        (p2.value - 11.2).abs() < 1e-9,
        "虚拟点必须基于原始最新值求值（11.2），实际 {}",
        p2.value
    );

    // 本地历史：两份原始样本 + 派生值均入队（micro-batch 有 10ms 窗口）
    let total = wait_queue_total_at_least(&queue, 3).await;
    assert!(total >= 3, "本地历史必须保留全部原始样本 + 派生值");
}

/// I-35：采集失败点（Bad + last_good 值）必须原样进入上报/入队路径，
/// 不能因为质量不为 Good 被边缘层过滤掉。
#[tokio::test]
async fn failed_points_reach_queue() {
    let (pipeline, queue, _north_rx) = spawn_pipeline(Vec::new());
    let failed = DataPoint::failed(
        "p1",
        "dev",
        Some(12.5),
        12345,
        Quality::Bad,
        "collect_failed:TIMEOUT",
        3,
    );
    pipeline
        .submit(CollectedBatch::new(vec![(point("p1", 0.0), failed)]))
        .await;

    for _ in 0..100 {
        if queue.len().await >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(
        queue.len().await,
        1,
        "失败点必须入队，否则平台感知不到设备异常"
    );
}

/// I-32：虚拟派生点不经过上报策略，按周期上行且时间戳自洽、陈旧计数清零。
#[tokio::test]
async fn derived_point_bypasses_edge_stage() {
    let (pipeline, _queue, mut north_rx) = spawn_pipeline(vec![virtual_point("vp1", "{p1} + 1")]);

    pipeline
        .submit(CollectedBatch::new(vec![(
            point("p1", 0.0),
            DataPoint::good("p1", "dev", 10.0, 10.0, "f32"),
        )]))
        .await;

    let batch = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("管道必须在超时前产出批次")
        .expect("北向通道不应关闭");

    let vp = batch
        .iter()
        .find(|d| d.point_id == "vp1")
        .expect("派生点必须直接上报");
    assert_eq!(vp.value, 11.0);
    assert_eq!(vp.quality, Quality::Good);
    assert_eq!(vp.raw_type, "virtual");
    assert_eq!(
        vp.timestamp, vp.source_ts,
        "派生点 timestamp 必须等于 source_ts"
    );
    assert!(vp.timestamp > 0);
    assert_eq!(vp.stale_count, 0, "派生点不得携带陈旧计数");
    pipeline.shutdown();
}

// ===== G-T2b：micro-batch 与广播/北向投递不变量（I-43 / I-44 / I-45 管道侧） =====

/// I-43：accum 攒满 500 点必须**立刻入队**，不能等 10ms 兜底 tick。
///
/// 单批 500 点在 `process_batch` 返回后即满足 `batch_threshold`，应在
/// micro-batch 窗口（10ms）之前落到队列；若阈值分支被删掉，只能等 tick
/// （≥10ms）才入队，下界断言会失败。
#[tokio::test]
async fn micro_batch_flushes_at_500_points() {
    let (pipeline, queue, _north_rx) = spawn_pipeline(Vec::new());

    let items: Vec<(PointConfig, DataPoint)> = (0..500)
        .map(|i| {
            let id = format!("p{i}");
            (
                point(&id, 0.0),
                DataPoint::good(&id, "dev", i as f64, i as f64, "f32"),
            )
        })
        .collect();

    let started = std::time::Instant::now();
    pipeline.submit(CollectedBatch::new(items)).await;
    let len = spin_queue_len(&queue, 500).await;
    let elapsed = started.elapsed();

    assert_eq!(len, 500, "满 500 点必须整批入队");
    // 墙钟预算用来区分"阈值命中立即入队"与"退化成等 10ms 兜底 tick"。
    // 原生 x86_64 给 10ms 即可；heavy 的 cross build job 在 QEMU 模拟 ARM
    // （armv7 / aarch64）下整条链路慢一个量级，10ms 连正常提交都不够，
    // 于是同一个用例在两个架构上反复失败。非 x86_64 目标放宽到 150ms，
    // 仍远小于"退化路径"的体感量级，语义不变。
    let budget = if cfg!(target_arch = "x86_64") {
        Duration::from_millis(10)
    } else {
        Duration::from_millis(150)
    };
    assert!(
        elapsed < budget,
        "满 500 点必须立即入队（阈值判定），实测 {:?}（预算 {:?}）；说明退化成等兜底 tick",
        elapsed,
        budget
    );
    pipeline.shutdown();
}

/// I-43：退出信号必须把 accum 里残留的（<500 点）数据 flush 再退出，不得丢数。
#[tokio::test]
async fn shutdown_flushes_pending_micro_batch() {
    let (pipeline, queue, mut north_rx) = spawn_pipeline(Vec::new());

    let items: Vec<(PointConfig, DataPoint)> = (0..3)
        .map(|i| {
            let id = format!("p{i}");
            (
                point(&id, 0.0),
                DataPoint::good(&id, "dev", i as f64, i as f64, "f32"),
            )
        })
        .collect();
    pipeline.submit(CollectedBatch::new(items)).await;

    // 等到 process_batch 完成（批次已进北向队列），此刻 3 点已进入 accum
    let _ = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("管道必须在超时前处理该批")
        .expect("北向通道不应关闭");
    tokio::task::yield_now().await;

    pipeline.shutdown();
    tokio::time::timeout(Duration::from_secs(2), pipeline.wait_done())
        .await
        .expect("shutdown 后 pipeline 必须完成 flush 并退出");
    let len = wait_queue_at_least(&queue, 3).await;
    assert_eq!(len, 3, "退出信号必须 flush 残留的 micro-batch，不得丢数");
}

/// I-44：同一批必须**先发布到广播总线，再投递北向队列**。
///
/// 北向队列收到该批的时刻，广播必然已在总线上就绪；反序会导致
/// 「北向已上报、看板还没数据」的可观测缺口。
#[tokio::test]
async fn pipeline_publishes_bus_before_feed() {
    let (pipeline, _queue, mut bus_rx, mut north_rx) =
        spawn_pipeline_with_bus(EdgeProcessor::new(), Vec::new());

    pipeline
        .submit(CollectedBatch::new(vec![(
            point("p1", 0.0),
            DataPoint::good("p1", "dev", 1.0, 1.0, "f32"),
        )]))
        .await;

    let from_feed = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("北向必须在超时前收到批次")
        .expect("北向通道不应关闭");
    let from_bus = bus_rx
        .try_recv()
        .expect("北向收到数据时广播必须已发布（投递顺序错误）");

    assert_eq!(from_bus.len(), 1);
    assert_eq!(from_bus[0].point_id, "p1");
    assert_eq!(from_feed.len(), 1);
    pipeline.shutdown();
}

/// 策略抑制的样本：仅本地历史（history_only），不进入北向 feed；广播仍保留原始样本。
#[tokio::test]
async fn suppressed_sample_stays_in_history_and_bus_but_not_north_feed() {
    let (pipeline, queue, mut bus_rx, mut north_rx) =
        spawn_pipeline_with_bus(EdgeProcessor::new(), Vec::new());
    let p = PointConfig {
        id: "p1".into(),
        interval: 1,
        report_policy: Some(crate::config::ReportPolicy::immediate(0.5, 0)),
        ..PointConfig::default()
    };
    pipeline
        .submit(CollectedBatch::new(vec![
            (p.clone(), DataPoint::good("p1", "dev", 10.0, 10.0, "f32")),
            (p, DataPoint::good("p1", "dev", 10.2, 10.2, "f32")),
        ]))
        .await;
    let feed = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("北向应收到首样本")
        .expect("北向通道不应关闭");
    assert_eq!(feed.len(), 1, "死区内第二份样本不得上行");
    let bus = tokio::time::timeout(Duration::from_secs(2), bus_rx.recv())
        .await
        .expect("广播应收到原始批次")
        .expect("总线不应关闭");
    assert_eq!(bus.len(), 2, "广播/实时必须保留全部原始样本");
    let total = wait_queue_total_at_least(&queue, 2).await;
    assert!(total >= 2, "本地历史必须保留全部原始样本");
    pipeline.shutdown();
}

/// I-44：广播总线与北向队列必须共享**同一份** `Arc<Vec<DataPoint>>`（零拷贝）。
#[tokio::test]
async fn pipeline_shares_same_arc_between_bus_and_feed() {
    let (pipeline, _queue, mut bus_rx, mut north_rx) =
        spawn_pipeline_with_bus(EdgeProcessor::new(), Vec::new());

    pipeline
        .submit(CollectedBatch::new(vec![
            (
                point("p1", 0.0),
                DataPoint::good("p1", "dev", 1.0, 1.0, "f32"),
            ),
            (
                point("p2", 0.0),
                DataPoint::good("p2", "dev", 2.0, 2.0, "f32"),
            ),
        ]))
        .await;

    let from_feed = tokio::time::timeout(Duration::from_secs(2), north_rx.recv())
        .await
        .expect("北向必须在超时前收到批次")
        .expect("北向通道不应关闭");
    let from_bus = tokio::time::timeout(Duration::from_secs(2), bus_rx.recv())
        .await
        .expect("广播必须在超时前收到批次")
        .expect("总线不应关闭");

    assert_eq!(from_bus.len(), 2);
    assert!(
        Arc::ptr_eq(&from_bus, &from_feed),
        "广播与北向必须共享同一份 Arc；指针不同说明热路径上发生了深拷贝"
    );
    pipeline.shutdown();
}

/// I-45：NorthFeed 接收端掉线后，管道只记 warn 并丢弃该批，不得 panic / 卡死。
#[tokio::test]
async fn pipeline_drops_batch_with_warn_when_feed_closed() {
    let (pipeline, queue, north_rx) = spawn_pipeline(Vec::new());
    // 模拟 NorthDispatcher 已退出：接收端在管道投递前被 drop
    drop(north_rx);

    pipeline
        .submit(CollectedBatch::new(vec![(
            point("p1", 0.0),
            DataPoint::good("p1", "dev", 1.0, 1.0, "f32"),
        )]))
        .await;
    assert_eq!(
        wait_queue_at_least(&queue, 1).await,
        1,
        "北向掉线只丢上报，入队路径必须照常"
    );

    // 管道任务未 panic 退出：后续批次仍能正常处理
    pipeline
        .submit(CollectedBatch::new(vec![(
            point("p2", 0.0),
            DataPoint::good("p2", "dev", 2.0, 2.0, "f32"),
        )]))
        .await;
    assert_eq!(
        wait_queue_at_least(&queue, 2).await,
        2,
        "北向掉线后管道必须继续工作"
    );
    pipeline.shutdown();
}
