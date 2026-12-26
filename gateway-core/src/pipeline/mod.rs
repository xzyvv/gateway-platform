//! 处理管道（采集与处理解耦）
//!
//! 将采集循环中的后处理步骤（上报策略 → 虚拟点 → 实时广播 → 入队）剥离到
//! 独立的异步任务中，通过 mpsc 通道接收采集到的原始数据点。
//!
//! 关键语义：
//! - 本地历史与 WebSocket 实时永远保留原始样本（不受上报策略影响）；
//! - 上报策略只决定样本是否/何时进入北向上行（`history_only` / `periodic` / `urgent`）；
//! - 周期类策略（最新快照 / 周期合并 / 窗口聚合 / 心跳）由 [`ProcessingPipeline::tick_policies`]
//!   按 `mqtt.publish_interval` 或独立窗口节拍驱动。

pub mod point_cache;
pub mod policy;
pub mod vformula;
pub mod virtual_point;

pub use policy::{EdgeProcessor, PolicyEmit, PolicyTickResult};
pub use virtual_point::VirtualPointEngine;

use std::sync::Arc;

use tokio::sync::{mpsc, watch};
use tracing::Instrument;

use crate::config::{PointConfig, ReportPolicy};
use crate::engine::model::DataPoint;
use crate::north::NorthSender;
use crate::queue::{ClassifiedPoint, DataQueue, UplinkClass};

/// 采集侧发送给处理管道的消息
#[derive(Debug)]
pub struct CollectedBatch {
    /// 原始采集结果（point + dp 配对，用于策略处理时读取点位配置）
    pub items: Vec<(PointConfig, DataPoint)>,
    /// 采集周期 span，作为 process_batch 的 parent（tracing feature 开启时有效）。
    pub parent_span: tracing::Span,
}

impl CollectedBatch {
    /// 构造时 capture 当前 span 作为 parent（常规采集批）
    pub fn new(items: Vec<(PointConfig, DataPoint)>) -> Self {
        Self {
            items,
            parent_span: tracing::Span::current(),
        }
    }
}

/// NorthFeed 满时延迟发送的批次。持有发送端克隆，避免停机 close_north_feed
/// 清掉 Pipeline 内句柄后丢失当前批。
struct PendingNorthSend {
    tx: NorthSender,
    batch: Arc<Vec<DataPoint>>,
}

impl PendingNorthSend {
    async fn send(self) {
        if let Err(e) = self.tx.send(self.batch).await {
            tracing::warn!(
                target: "pipeline",
                "[hot-path] north feed closed, batch dropped: {}",
                e
            );
        }
    }
}

struct ProcessedBatch {
    /// 原始样本（含虚拟点派生）：按策略分类后的待入队条目
    classified: Vec<ClassifiedPoint>,
    north_pending: Option<PendingNorthSend>,
}

/// 无论正常返回还是 panic unwind，都向停机序发布 Pipeline 已完成信号。
struct PipelineDoneGuard(watch::Sender<bool>);

impl Drop for PipelineDoneGuard {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

/// 处理管道
pub struct ProcessingPipeline {
    edge: Arc<EdgeProcessor>,
    /// 虚拟点位引擎（广播/入队之前求值公式派生量）
    virtual_points: Arc<VirtualPointEngine>,
    queue: Arc<DataQueue>,
    realtime_bus: Option<Arc<RealtimeBus>>,
    /// 北向专用无损队列发送端（队列满时在此 await 施加背压）。
    north_tx: parking_lot::Mutex<Option<NorthSender>>,
    /// 采集侧 → 处理侧 的通道
    tx: mpsc::Sender<CollectedBatch>,
    /// M2: 优雅退出信号
    shutdown_tx: watch::Sender<bool>,
    /// run 任务真实结束信号（正常退出或 panic unwind 都会置位）
    done_tx: watch::Sender<bool>,
    /// 1.1: 指标实例（替代全局 metrics::get()）
    metrics: Arc<crate::engine::metrics::Metrics>,
    /// micro-batch 暂存区。放在共享 Mutex 中，使策略 tick 能先冲刷历史行
    /// 再执行「升级历史行为待上行」命令，保证队列 actor 内命令顺序正确。
    accum: parking_lot::Mutex<Vec<ClassifiedPoint>>,
}

/// `ProcessingPipeline::spawn` 的入参集合：装配点唯一，
/// 用结构体承载以避免超长参数列表（clippy::too_many_arguments）。
pub struct PipelineSpawnInputs {
    pub edge: Arc<EdgeProcessor>,
    /// 虚拟点位引擎（无配置时传 `VirtualPointEngine::empty()`）
    pub virtual_points: Arc<VirtualPointEngine>,
    pub queue: Arc<DataQueue>,
    pub realtime_bus: Option<Arc<RealtimeBus>>,
    /// 北向专用无损队列发送端（`None` = 无北向 fan-out，仅广播）
    pub north_tx: Option<NorthSender>,
    /// 通道缓冲区大小，满时采集侧 send 将阻塞（背压）
    pub buffer: usize,
    pub metrics: Arc<crate::engine::metrics::Metrics>,
}

impl ProcessingPipeline {
    /// 创建处理管道并启动后台处理任务
    pub fn spawn(inputs: PipelineSpawnInputs) -> Arc<Self> {
        let PipelineSpawnInputs {
            edge,
            virtual_points,
            queue,
            realtime_bus,
            north_tx,
            buffer,
            metrics,
        } = inputs;
        let (tx, rx) = mpsc::channel(buffer);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (done_tx, _) = watch::channel(false);
        let pipeline = Arc::new(Self {
            edge,
            virtual_points,
            queue,
            realtime_bus,
            north_tx: parking_lot::Mutex::new(north_tx),
            tx,
            shutdown_tx,
            done_tx,
            metrics,
            accum: parking_lot::Mutex::new(Vec::new()),
        });

        let p = pipeline.clone();
        crate::engine::supervision::spawn_catch_unwind("pipeline_run", async move {
            let _done_guard = PipelineDoneGuard(p.done_tx.clone());
            p.run(rx, shutdown_rx).await;
        });

        pipeline
    }

    /// 热更新策略配置（全局默认策略 + 上报周期）。
    pub fn configure_policy(&self, default_policy: ReportPolicy, publish_interval_secs: u64) {
        self.edge.configure(default_policy, publish_interval_secs);
    }

    /// 发送一批采集数据到管道（非阻塞，失败则记录日志 + 增 counter）
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self, batch), fields(n = batch.items.len()), level = "debug"))]
    pub async fn submit(&self, batch: CollectedBatch) {
        if self.tx.send(batch).await.is_err() {
            self.metrics
                .pipeline
                .dropped
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            tracing::error!("处理管道已关闭，数据丢失");
        } else {
            self.metrics
                .pipeline
                .submitted
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// 入队失败必须可观测（`persist_failed` 记录丢失点数）。
    async fn enqueue_classified_checked(&self, points: Vec<ClassifiedPoint>) {
        let count = points.len();
        if let Err(e) = self.queue.enqueue_classified(points).await {
            record_enqueue_failure(&self.metrics, count, &e);
        }
    }

    /// 冲刷 micro-batch 暂存区（同时供 run 循环与策略 tick 使用）。
    async fn flush_accum(&self) {
        let points = {
            let mut accum = self.accum.lock();
            if accum.is_empty() {
                return;
            }
            std::mem::take(&mut *accum)
        };
        self.enqueue_classified_checked(points).await;
    }

    /// 后台处理循环
    async fn run(
        &self,
        mut rx: mpsc::Receiver<CollectedBatch>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) {
        use std::time::Duration;

        let batch_threshold = 500; // 攒满 500 点立即 flush
        let window_ms = Duration::from_millis(10);
        let mut last_flush = std::time::Instant::now();
        let mut flush_tick = tokio::time::interval(window_ms);
        flush_tick.tick().await; // 跳过首次立即触发
        let mut prune_tick = tokio::time::interval(Duration::from_secs(60));
        prune_tick.tick().await;

        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        self.flush_accum().await;
                        tracing::info!("处理管道收到退出信号，已 flush");
                        break;
                    }
                }
                _ = flush_tick.tick() => {
                    if !self.accum.lock().is_empty() {
                        self.flush_accum().await;
                        last_flush = std::time::Instant::now();
                    }
                }
                _ = prune_tick.tick() => {
                    self.virtual_points.prune_cache(DataPoint::now());
                }
                Some(batch) = rx.recv() => {
                    let parent_span = batch.parent_span.clone();
                    let ProcessedBatch {
                        classified,
                        north_pending,
                    } = async { self.process_batch(batch).await }
                        .instrument(parent_span)
                        .await;
                    let flush_now = {
                        let mut accum = self.accum.lock();
                        accum.extend(classified);
                        let now = std::time::Instant::now();
                        let due = north_pending.is_some()
                            || accum.len() >= batch_threshold
                            || now.duration_since(last_flush) >= window_ms;
                        if due {
                            last_flush = now;
                        }
                        due && !accum.is_empty()
                    };
                    if flush_now {
                        self.flush_accum().await;
                    }
                    if let Some(pending) = north_pending {
                        pending.send().await;
                    }
                }
                else => break,
            }
        }

        self.flush_accum().await;
        tracing::info!("处理管道退出");
    }

    /// M2: 优雅退出 —— 通知 run 循环 flush 拋留数据并退出
    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    /// 等待 run 任务实际退出。
    pub async fn wait_done(&self) {
        let mut rx = self.done_tx.subscribe();
        loop {
            if *rx.borrow() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    /// 关闭北向专用队列的发送端（停机用）。
    pub fn close_north_feed(&self) {
        self.north_tx.lock().take();
    }

    /// 北向队列发送端的可观测句柄（Web 层读积压/背压用）。
    pub fn north_sender(&self) -> Option<crate::north::NorthSender> {
        self.north_tx.lock().clone()
    }

    /// 处理一批采集数据：
    /// 1. 策略引擎判定每个原始样本的上行分类（历史/周期/紧急）；
    /// 2. 原始样本刷新虚拟点缓存并求值派生量（派生量按周期上行）；
    /// 3. 原始样本（含派生量）广播到实时总线；
    /// 4. 仅策略允许上行的样本投递北向 feed（Webhook 与 MQTT 共用策略输出）。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self, batch), fields(n_in = batch.items.len())))]
    async fn process_batch(&self, batch: CollectedBatch) -> ProcessedBatch {
        let n = batch.items.len();
        let mut raw: Vec<DataPoint> = Vec::with_capacity(n);
        let mut classified: Vec<ClassifiedPoint> = Vec::with_capacity(n);
        let mut uplink: Vec<DataPoint> = Vec::new();
        let mut all_uplink = true;

        for (point, dp) in &batch.items {
            let class = self
                .edge
                .process(point, dp.clone())
                .unwrap_or(UplinkClass::HistoryOnly);
            raw.push(dp.clone());
            if class.is_history_only() {
                all_uplink = false;
            } else {
                uplink.push(dp.clone());
            }
            classified.push(ClassifiedPoint::new(dp.clone(), class));
        }

        // 虚拟点位求值：用原始样本刷新缓存（历史/实时口径始终为原始值）
        self.virtual_points.update_cache(&batch.items, &raw);
        let derived = self.virtual_points.evaluate();
        for dp in derived {
            raw.push(dp.clone());
            uplink.push(dp.clone());
            classified.push(ClassifiedPoint::new(dp, UplinkClass::Periodic));
        }

        // 实时广播（WebSocket / 报警引擎 / 最新值快照）始终拿到原始样本 + 派生量
        let raw_arc = Arc::new(raw);
        if !raw_arc.is_empty() {
            if let Some(bus) = &self.realtime_bus {
                bus.publish(raw_arc.clone());
            }
        }

        // 北向 feed 只拿策略允许上行的样本；全部上行时复用广播 Arc（零拷贝）
        let north_pending = if uplink.is_empty() {
            None
        } else if all_uplink {
            self.try_send_north(raw_arc)
        } else {
            self.try_send_north(Arc::new(uplink))
        };

        ProcessedBatch {
            classified,
            north_pending,
        }
    }

    fn try_send_north(&self, batch: Arc<Vec<DataPoint>>) -> Option<PendingNorthSend> {
        let north_tx = self.north_tx.lock().clone()?;
        match north_tx.try_send(batch) {
            Ok(()) => None,
            Err(mpsc::error::TrySendError::Full(batch)) => Some(PendingNorthSend {
                tx: north_tx,
                batch,
            }),
            Err(mpsc::error::TrySendError::Closed(_)) => {
                tracing::warn!(
                    target: "pipeline",
                    "[hot-path] north feed closed, batch dropped"
                );
                None
            }
        }
    }

    async fn send_north_async(&self, batch: Arc<Vec<DataPoint>>) {
        let north_tx = self.north_tx.lock().clone();
        if let Some(tx) = north_tx {
            if let Err(e) = tx.send(batch).await {
                tracing::warn!(
                    target: "pipeline",
                    "[hot-path] north feed closed, batch dropped: {}",
                    e
                );
            }
        }
    }

    /// 周期 tick：驱动策略引擎输出延迟上行项（窗口聚合 / 快照 / 合并 / 心跳）。
    ///
    /// 先冲刷 micro-batch 历史行，保证随后 `promote_history` 升级的行已落库；
    /// 再投递北向 feed；到达上报周期边界时唤醒 MQTT 周期发布。
    pub async fn tick_policies(&self, points: &[PointConfig]) {
        self.flush_accum().await;
        let now_ms = DataPoint::now();
        let result = self.edge.tick(points, now_ms);
        self.emit_policy_output(result.emits, result.cycle_flushed)
            .await;
    }

    /// 停机前强制冲刷策略引擎中未输出的窗口/待上行样本。
    pub async fn flush_policies(&self, points: &[PointConfig]) {
        self.flush_accum().await;
        let now_ms = DataPoint::now();
        let emits = self.edge.flush_all(points, now_ms);
        self.emit_policy_output(emits, false).await;
    }

    async fn emit_policy_output(&self, emits: Vec<PolicyEmit>, wake_publish: bool) {
        if emits.is_empty() {
            if wake_publish {
                self.queue.notify_publish_tick();
            }
            return;
        }
        let mut promote: Vec<(DataPoint, UplinkClass)> = Vec::new();
        let mut fresh: Vec<ClassifiedPoint> = Vec::new();
        let mut uplink_dps: Vec<DataPoint> = Vec::with_capacity(emits.len());
        for emit in emits {
            uplink_dps.push(emit.point.clone());
            if emit.promote_history {
                promote.push((emit.point, emit.uplink_class));
            } else {
                fresh.push(ClassifiedPoint::new(emit.point, emit.uplink_class));
            }
        }
        if !fresh.is_empty() {
            self.enqueue_classified_checked(fresh).await;
        }
        for (dp, class) in promote {
            self.queue.promote_history(vec![dp], class).await;
        }
        self.send_north_async(Arc::new(uplink_dps)).await;
        if wake_publish {
            self.queue.notify_publish_tick();
        }
    }

    /// 清理已下线点位的管道内部状态（DD-16）
    pub fn prune_state(&self, active: &std::collections::HashSet<String>) {
        self.edge.prune(active);
        self.virtual_points.prune_cache(DataPoint::now());
    }
}

// 实时广播总线契约已下沉到 `engine::bus`（消除 `engine ↔ pipeline` 循环依赖）。
pub use crate::engine::bus::{BusConsumerKind, LaggedCounts, RealtimeBus};

/// 记录一次入队失败：错误日志 + Prometheus counter。
fn record_enqueue_failure(
    metrics: &crate::engine::metrics::Metrics,
    count: usize,
    err: impl std::fmt::Display,
) {
    metrics
        .queue_persist
        .persist_failed
        .fetch_add(count as u64, std::sync::atomic::Ordering::Relaxed);
    tracing::error!(
        "pipeline enqueue failed: {} data points not persisted: {}",
        count,
        err
    );
}

#[cfg(test)]
mod tests;
