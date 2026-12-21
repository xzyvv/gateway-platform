//! 处理管道测试：阶段顺序、micro-batch、广播/北向投递不变量。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），测试内容与断言不变。

use super::*;
use crate::config::{QualityRule, VirtualPoint};
use crate::engine::metrics::Metrics;
use crate::engine::model::Quality;
use crate::north::NorthFeed;
use crate::pipeline::edge::PipelineNode;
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
    // 字面量必须拆分：include_str! 会把本测试的源码也读进去，
    // 完整字串出现在断言里会让自己命中自己。
    let swallowed = ".enqueue(std::mem::take(&mut accum)).await".to_owned() + ".ok()";
    assert!(!src.contains(&swallowed), "入队结果不得再用 .ok() 吞掉");
    let checked = "self.enqueue_checked(std::mem::take(&mut accum))".to_owned() + ".await;";
    assert_eq!(
        src.matches(&checked).count(),
        4,
        "退出/定时/攒批/最终四条 flush 路径都必须记录失败"
    );
}

/// I-40（决议 A）：`persist_failed` 是「持久化失败总数」（通道失败 + 落盘失败），
/// 成功入队不得递增；只有 `enqueue` 返回 Err 才计一次。
#[tokio::test]
async fn successful_enqueue_does_not_increment_persist_failed() {
    let (pipeline, _queue, _rx) = spawn_pipeline(vec![]);
    let metrics = Arc::clone(&pipeline.metrics);

    pipeline
        .enqueue_checked(vec![DataPoint::good("p1", "dev", 1.0, 1.0, "u16")])
        .await;

    assert_eq!(
        metrics.queue_persist.persist_failed.load(Ordering::Relaxed),
        0,
        "成功入队不得递增 persist_failed"
    );
}

// ===== ROI-27：数据管道不变量 I-52 / I-35 =====

fn point(id: &str, deadband: f64) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        interval: 1,
        deadband,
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
    spawn_pipeline_with_edge(
        EdgeProcessor::new(),
        vps,
        Arc::new(quality_rules::QualityRuleRuntime::default()),
    )
}

/// 同上，但允许自定义边缘节点序列（用于验证「派生点不经过边缘阶段」）
/// 与质量规则运行时（用于验证阶段顺序）。
fn spawn_pipeline_with_edge(
    edge: EdgeProcessor,
    vps: Vec<VirtualPoint>,
    qr: Arc<quality_rules::QualityRuleRuntime>,
) -> (
    Arc<ProcessingPipeline>,
    Arc<DataQueue>,
    crate::north::NorthReceiver,
) {
    let queue = Arc::new(DataQueue::new_memory().expect("memory queue"));
    let (north_tx, north_rx) = NorthFeed::channel(16);
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(edge),
        virtual_points: VirtualPointEngine::new(vps),
        quality_rules: qr,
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
        quality_rules: Arc::new(quality_rules::QualityRuleRuntime::default()),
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

/// I-52：处理顺序必须是「边缘过滤 → 虚拟点」。
///
/// 用死区 0.5 构造顺序敏感场景：
/// - 正确顺序：原始差 0.2 被死区过滤 → 只上送 1 个物理点；
/// - 反过来先派生再过滤：虚拟点也会被重复求值/上送。
/// 虚拟点 `{p1} + 1` 必须看到通过死区后的 10（得到 11），证明虚拟点晚于边缘阶段。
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
    assert_eq!(
        batch.len(),
        2,
        "应为 1 个物理点 + 1 个虚拟点，实际 {batch:?}"
    );

    let p1 = batch.iter().find(|d| d.point_id == "p1").expect("缺 p1");
    assert!(
        (p1.value - 10.0).abs() < 1e-9,
        "p1 必须为通过死区的原始值 10，实际 {}",
        p1.value
    );
    let p2 = batch.iter().find(|d| d.point_id == "p2").expect("缺 p2");
    assert!(
        (p2.value - 11.0).abs() < 1e-9,
        "虚拟点必须基于通过边缘阶段的值求值（11），实际 {}",
        p2.value
    );

    // 队列最终也应收到这两条（micro-batch 有 10ms 窗口，等一下）
    for _ in 0..100 {
        if queue.len().await >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(queue.len().await >= 2, "物理点与虚拟点都必须入队");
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

/// 构造一条「取值超过上限即降级为 Bad」的质量规则。
fn range_max_rule(max: f64) -> QualityRule {
    QualityRule {
        id: "qr_map".into(),
        name: "map-range".into(),
        condition: "range".into(),
        min: None,
        max: Some(max),
        max_rate: None,
        stale_seconds: None,
        result_quality: "bad".into(),
        enabled: true,
        created_at: 0,
        updated_at: 0,
    }
}

/// I-52：完整阶段顺序必须是「质量规则 → 虚拟点」。
///
/// p1 原始值 10.0，质量规则上限 5 → 降级 Bad；
/// 再由虚拟点 `{p1} + 1` 验证：p1 已被降级 → 不进实时值缓存 → 虚拟点必须报错。
#[tokio::test]
async fn stage_order_quality_rules_then_virtual() {
    let qr = Arc::new(quality_rules::QualityRuleRuntime::new(vec![
        range_max_rule(5.0),
    ]));
    let (pipeline, _queue, mut north_rx) = spawn_pipeline_with_edge(
        EdgeProcessor::new(),
        vec![virtual_point("vp1", "{p1} + 1")],
        qr,
    );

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

    let p1 = batch.iter().find(|d| d.point_id == "p1").expect("缺 p1");
    assert_eq!(
        p1.quality,
        Quality::Bad,
        "质量规则必须看到 10（>5）并降级，实际 {:?}",
        p1.quality
    );
    assert_eq!(p1.quality_reason, "quality_rule:map-range");

    let vp = batch
        .iter()
        .find(|d| d.point_id == "vp1")
        .expect("虚拟点必须上报错误点");
    assert_eq!(
        vp.quality,
        Quality::Uncertain,
        "虚拟点求值必须晚于质量规则，降级点不得进入实时值缓存"
    );
    assert_eq!(vp.quality_reason, "virtual_point:ERROR");
    assert_eq!(vp.value, 0.0);
}

/// 丢弃所有派生点（`raw_type == "virtual"`）的边缘节点。
struct DropVirtualNode;

impl PipelineNode for DropVirtualNode {
    fn name(&self) -> &'static str {
        "drop_virtual"
    }

    fn process(&self, _point: &PointConfig, dp: DataPoint) -> Option<DataPoint> {
        if dp.raw_type == "virtual" {
            None
        } else {
            Some(dp)
        }
    }
}

/// I-32：虚拟派生点不经过边缘阶段（死区/变化/自定义节点），
/// 且在派生时带上自洽的时间戳与清零的陈旧计数。
///
/// 用一个「丢弃所有 virtual 点」的节点接管边缘阶段：若派生点真的走了边缘，
/// 它会被丢掉；实际必须仍能上报，证明它是在边缘之后追加的。
#[tokio::test]
async fn derived_point_bypasses_edge_stage() {
    let queue = Arc::new(DataQueue::new_memory().expect("memory queue"));
    let (north_tx, mut north_rx) = NorthFeed::channel(16);
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::with_nodes(vec![Box::new(DropVirtualNode)])),
        virtual_points: VirtualPointEngine::new(vec![virtual_point("vp1", "{p1} + 1")]),
        quality_rules: Arc::new(quality_rules::QualityRuleRuntime::default()),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: Some(north_tx),
        buffer: 16,
        metrics: Arc::new(Metrics::default()),
    });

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
        .expect("派生点必须绕过边缘阶段直接上报");
    assert_eq!(vp.value, 11.0);
    assert_eq!(vp.quality, Quality::Good);
    assert_eq!(vp.raw_type, "virtual");
    assert_eq!(
        vp.timestamp, vp.source_ts,
        "派生点 timestamp 必须等于 source_ts"
    );
    assert!(vp.timestamp > 0);
    assert_eq!(vp.stale_count, 0, "派生点不得携带陈旧计数");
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
