//! 断点续传队列（§10）
//!
//! - SQLite WAL 模式，写入性能高，不阻塞读
//! - 单线程独占 Connection，通过 mpsc 通道串行访问（无 Mutex 死锁风险）
//! - 入队通道有界，1 万条上限，满了丢旧数据
//! - ACK 机制：MQTT QoS1 发布成功 → 删除记录；失败 → 保留重传
//! - in_flight 超时自动释放（5 分钟）, 优雅退出排空等待
//!
//! Bug 111: 所有队列子模块（history / wal / retention / limit）共享约束：
//!   - SQLite WAL 模式允许多读单写，写入路径必须串行化（mpsc 通道 / 单一 owner）
//!   - 长事务会阻塞 checkpoint（默认 1000 页），单事务 INSERT/DELETE 控制在 1000 条内
//!   - 磁盘满（< 10%）时 spawn_disk_monitor 设置 disk_ok=false，DataQueue 入队时拒绝
//!   - 入队失败 / 通道满等异常路径必须要 metric + warn 日志，避免静默丢数据

// 目录分层：
// - `core/`    队列内核（命令循环 / 容量策略 / 记录模型 / 密钥），不依赖具体存储后端
// - `storage/` 存储 SPI（QueueStorage）与实现（memory / sqlite）
// 注意: 若将来需要多连接并发读优化，可新增 pool.rs 并恢复 `mod pool;` 声明
mod backlog_alarm;
mod core;
mod fallback_ops;
mod helpers;
mod storage;
/// DD-52：stored_counts 诊断查询（外移以控制本文件行数预算）。
mod stored_counts_api;

pub use self::core::{ClassifiedPoint, QueuedItem, UplinkClass};
pub use self::storage::MemoryStorage;
pub use self::storage::QueueStorage;
pub use self::storage::SqliteStorage;

#[allow(unused_imports)]
pub(crate) use self::helpers::{
    group_by_mode, push_classified_into_fallback, push_into_fallback, push_points_into_fallback,
};
pub(crate) use self::helpers::{BufferedPoint, FallbackBuffer};
/// P2-1：历史查询结果类型（含降采样样本与分页元信息），供 web 层直接序列化。
pub use self::storage::{HistoryQueryResult, HistorySample, TrendBucket};

use self::core::{queue_task, QueueCommand};

use std::sync::Arc;

use tokio::sync::{mpsc, oneshot, Notify};

use crate::engine::error::{GatewayError, GatewayResult};
use crate::engine::metrics::Metrics;
use crate::engine::model::DataPoint;

/// Bug 170: 内存降级缓冲容量上限（磁盘满或 SQLite 写失败时暂存数据点）
pub(crate) const FALLBACK_CAPACITY: usize = 5000;

/// Bug 183 (N01): fallback 缓冲里同一批数据点允许的最大重试轮次。
///
/// 持久化非磁盘满错误（DB 约束/IO）会触发"写失败 → 回退 fallback → flush_fallback → 又写失败"
/// 的无限反弹，占用 CPU/IO 且无任何告警。达到本轮次上限后该批数据点被强制丢弃，
/// 触发 `queue_persist_dropped_total` 指标增长，提醒运维介入。
/// 设为 5：足以容忍短暂瞬态错误（重启、锁竞争），但能快速阻断病态反弹。
pub(crate) const FALLBACK_MAX_RETRIES: u32 = 5;

/// P0-1：队列健康判定的唯一口径对外导出。
///
/// `/health/ready`（components.queue）、`/api/health/report`（problems）与
/// `/api/watchdog/services`（queue 服务）必须全部调用 [`queue_health`]，
/// 阈值只在 [`self::core::limit`] 里定义一次，禁止各页面再硬编码数字。
pub use self::core::limit::{
    capacity_pressure_rows, max_aggregated_rows_errors, max_rows_errors, queue_health,
    queue_health_with_total, QueueHealth, AGGREGATED_MINUTE_TIER_DAYS, BACKLOG_WARN_ROWS,
    BACKPRESSURE_ROWS, DEFAULT_MAX_QUEUE_ROWS, MAX_AGGREGATED_ROWS, MAX_QUEUE_ROWS, MIN_QUEUE_ROWS,
};

/// 按磁盘总容量计算聚合历史表的自适应行数上限（与存储层 retention 口径一致）。
pub fn adaptive_aggregated_row_cap(disk_total_bytes: u64) -> i64 {
    self::storage::adaptive_aggregated_row_cap(disk_total_bytes)
}

pub fn adaptive_aggregated_row_cap_with_limit(disk_total_bytes: u64, max_rows: i64) -> i64 {
    self::storage::adaptive_aggregated_row_cap_with_limit(disk_total_bytes, max_rows)
}

pub fn adaptive_aggregated_disk_cap(disk_total_bytes: u64) -> i64 {
    self::storage::adaptive_aggregated_disk_cap(disk_total_bytes)
}

/// fallback 恢复结果：保留条目数、因容量淘汰数、恢复后缓冲深度。
struct FallbackRestore {
    retained: usize,
    dropped: usize,
    depth: usize,
}

/// 「当前是否存在北向消费者」的运行期求值探针。
///
/// 消费者（MQTT publish 循环、内置模拟消费者）都是**可运行时启停**的：
/// 启动期一次性求值出的 bool 会在运行期失真——运行期拉起模拟消费者后，
/// 积压告警仍按「无消费者」口径输出，把「有消费者但处理不足」误报成
/// 「本地历史存量」。故监控任务每轮采样时重新求值。
///
/// 用 `Arc<dyn Fn() -> bool>` 而不是直接持 north 引用：`queue` 模块不得依赖
/// `crate::north`（见 `tests/arch_deps.rs` 的分层约束），故由调用方注入
/// 中立的求值闭包，把「消费者有哪些」的知识留在上层。
pub type NorthConsumerProbe = Arc<dyn Fn() -> bool + Send + Sync>;

/// DD-17：把「内存缓冲深度 + 当前是否降级」同步到指标（gauge）。
///
/// 降级期间数据只在内存里，断电即丢；此前没有任何 gauge 暴露这一点，
/// 现场表现为接口 200、指标无异。所有改变 fallback 缓冲 / 持久化能力的
/// 路径（enqueue 降级、flush 成功/失败、磁盘状态切换）都必须调用本函数。
pub(crate) fn sync_degraded_metrics(
    metrics: &Arc<parking_lot::Mutex<Arc<Metrics>>>,
    depth: usize,
    degraded: bool,
) {
    let m = metrics.lock();
    m.queue_persist
        .fallback_depth
        .store(depth as u64, std::sync::atomic::Ordering::Relaxed);
    m.queue_persist
        .degraded
        .store(u64::from(degraded), std::sync::atomic::Ordering::Relaxed);
}

pub struct DataQueue {
    tx: mpsc::Sender<QueueCommand>,
    _handle: tokio::task::JoinHandle<()>,
    /// 磁盘是否可写（由 health_monitor 更新，磁盘满时阻止入队保护SQLite）
    disk_ok: Arc<std::sync::atomic::AtomicBool>,
    /// S2: 磁盘满降级内存环形缓冲    
    ///
    /// Bug 170: 改为 `Arc` 共享给 queue_task——队列任务写 SQLite 失败（磁盘满、    
    /// 非磁盘满、DB 错误）时，由任务侧把整批点回退进该缓冲，避免静默丢数据。
    fallback_buffer: Arc<parking_lot::Mutex<FallbackBuffer>>,
    /// Bug 183 (N01): 共享给 queue_task 写失败路径，用于累计指标。    
    ///
    /// Bug T6: 改为 `Arc<Mutex<Arc<Metrics>>>` 句柄，与 queue_task 共享同一实例——    
    /// 原实现 DataQueue 与 queue_task 各持有一份独立占位 Metrics，bootstrap 阶段
    /// 即使调用 `set_metrics` 也无法影响任务侧，导致任务写失败 / fallback 丢弃计数
    /// 永远写入无人读取的对象，静默丢数不可观测。
    metrics: Arc<parking_lot::Mutex<Arc<crate::engine::metrics::Metrics>>>,
    /// #20-2026：存储后端句柄（trait 对象）。仅用于 enqueue 入口读    
    /// `storage.unsent_overflow()`，与 queue_task 持有的句柄共享同一份状态。    
    /// 不存这份无法在 enqueue 时做"未送达比例超限 → fallback 缓冲"决策。
    storage: Arc<dyn QueueStorage>,
    /// fallback 告警沿标记：false→true 的「进入沿」才 WARN 一次，
    /// 稳态重复入队降为 DEBUG，避免北向无消费者（unsent 比例恒超限）时
    /// 每次 enqueue 都刷屏 "disk full"（实际一条没丢，文案还误导）。
    /// 退出 fallback（磁盘恢复 / unsent 回落）时复位为 false。
    fallback_warned: std::sync::atomic::AtomicBool,
    /// 队列表行数硬上限（配置项 `queue.max_rows` 的运行期镜像）。
    ///
    /// 供积压告警按当前水位判定；由 `new_with_limit` / [`Self::set_max_rows`]
    /// 写入。用原子而非普通字段：配置热更新时无需重建队列。
    max_rows: std::sync::atomic::AtomicI64,
    /// 「是否存在北向消费者」的运行期探针（见 [`NorthConsumerProbe`]）。
    ///
    /// 队列兼作本地历史库：没有消费者时未送达行比例只会单调上升，
    /// 这不是「上行堵塞」，不能据此把采集转入内存缓冲——否则约 1000 行后
    /// 全部采集进 fallback，历史停止入库并最终丢数。
    /// 未注入时（测试 / 轻量装配）按「有消费者」处理，保持既有降级语义。
    consumer_probe: parking_lot::RwLock<Option<NorthConsumerProbe>>,
    /// 紧急上行唤醒信号：变化立即上报行入队后通知 MQTT 发布循环只排空 urgent 行。
    urgent_notify: Arc<Notify>,
    /// 周期策略到点信号：最新快照/周期合并/心跳等策略在周期到点产出上行行后
    /// 通知 MQTT 发布循环立即执行一次周期发布（不影响全量明细的按样本入队节奏）。
    publish_notify: Arc<Notify>,
}

impl DataQueue {
    /// 设置磁盘是否可写（由 health_monitor 调用，磁盘满时阻止 enqueue）。
    pub fn set_disk_ok(&self, ok: bool) {
        self.disk_ok.store(ok, std::sync::atomic::Ordering::Relaxed);
        // DD-17：能否落库本身就是降级信号（即便此刻缓冲为空，下一次入队也只会进内存）。
        let depth = self.fallback_len();
        sync_degraded_metrics(&self.metrics, depth, !ok || depth > 0);
    }

    /// 当前是否允许入队（磁盘压力状态的反向视图）。
    ///
    /// 供 `/health/ready` 与运维诊断展示「现在到底是在写库还是在内存缓冲」——
    /// 此前这个状态只在内部流转，现场只能从「点没上来」反推。
    pub fn is_disk_ok(&self) -> bool {
        self.disk_ok.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// S2: fallback 缓冲区当前条目数
    pub fn fallback_len(&self) -> usize {
        self.fallback_buffer.lock().len()
    }

    /// 累计因容量上限被物理删除的行数：(总行数, 其中未送达行数)。
    ///
    /// 单机网关无异地副本，被淘汰的行不可恢复。供
    /// ① `spawn_backlog_alarm_monitor` 取增量做告警、
    /// ② Web API / 前端展示"累计淘汰量"。
    pub fn evicted_stats(&self) -> (i64, i64) {
        self.storage.evicted_stats()
    }

    /// 使用指定存储后端创建并启动队列。
    pub fn with_storage(storage: Arc<dyn QueueStorage>) -> GatewayResult<Self> {
        let (tx, rx) = mpsc::channel::<QueueCommand>(10000);
        let drain_notify = Arc::new(Notify::new());
        let notify_clone = drain_notify.clone();
        let urgent_notify = Arc::new(Notify::new());
        let publish_notify = Arc::new(Notify::new());

        // Bug 170: fallback 缓冲改为 Arc 共享——队列任务在 SQLite 写失败时也要用它回退数据
        let fallback_buffer = Arc::new(parking_lot::Mutex::new(FallbackBuffer::with_capacity(
            FALLBACK_CAPACITY,
        )));
        let fallback_for_task = fallback_buffer.clone();
        // Bug 183 (N01): fallback 共享给 queue_task，用于累计重试计数。
        let fallback_retry_for_task = Arc::new(parking_lot::Mutex::new(0u32));
        // Bug T6: metrics 句柄在 DataQueue 与 queue_task 之间共享同一份
        // `Arc<Mutex<Arc<Metrics>>>`——`set_metrics` 注入真实指标后两侧同时生效，
        // 任务侧写失败 / 丢弃计数即可被 /api/metrics 观测。
        let metrics_handle = Arc::new(parking_lot::Mutex::new(Arc::new(
            crate::engine::metrics::Metrics::new(),
        )));
        let metrics_for_task = metrics_handle.clone();
        // #20-2026：DataQueue 自身保留一份 storage 句柄；
        // enqueue 入口需要读 storage.unsent_overflow() 判断降级路径。
        // queue_task 也持有一份（独立 task 上下文）。
        let storage_for_self = storage.clone();

        let handle = crate::engine::supervision::spawn_catch_unwind("queue_task", async move {
            if let Err(e) = queue_task(
                storage,
                rx,
                notify_clone,
                fallback_for_task,
                fallback_retry_for_task,
                metrics_for_task,
            )
            .await
            {
                tracing::error!("data queue task error: {}", e);
            }
        });

        Ok(Self {
            tx,
            _handle: handle,
            disk_ok: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            fallback_buffer,
            // Bug 183 (N01): 占位 metrics 句柄；由 set_metrics 在 bootstrap 阶段替换。
            // Bug T6: 与 queue_task 共享同一句柄，替换后任务侧同步生效。
            metrics: metrics_handle,
            // #20-2026：storage 句柄用于 enqueue 入口读 unsent_overflow
            storage: storage_for_self,
            fallback_warned: std::sync::atomic::AtomicBool::new(false),
            max_rows: std::sync::atomic::AtomicI64::new(DEFAULT_MAX_QUEUE_ROWS),
            consumer_probe: parking_lot::RwLock::new(None),
            urgent_notify,
            publish_notify,
        })
    }

    /// 紧急上行唤醒句柄（MQTT 发布循环 select 等待）。
    pub fn urgent_notifier(&self) -> Arc<Notify> {
        self.urgent_notify.clone()
    }

    /// 周期发布到点唤醒句柄（MQTT 发布循环 select 等待）。
    pub fn publish_notifier(&self) -> Arc<Notify> {
        self.publish_notify.clone()
    }

    /// 策略引擎在周期到点产出上行行后调用，触发一次周期发布。
    pub fn notify_publish_tick(&self) {
        self.publish_notify.notify_one();
    }

    /// 注入「是否存在北向消费者」的运行期探针。
    ///
    /// 与 [`Self::spawn_backlog_alarm_monitor`] 共用同一口径：`enqueue` 据此决定
    /// 新数据是「待投递（有消费者，含已配置但断网）」还是「仅本地历史
    /// （无消费者，后续启用 MQTT 也不补传）」。探针是运行期求值的（MQTT 热重载、
    /// 模拟消费者启停都会立即跟随），无需在热更新时重设。
    pub fn set_north_consumer_probe(&self, probe: NorthConsumerProbe) {
        *self.consumer_probe.write() = Some(probe);
    }

    /// 当前是否存在会 dequeue/ack 队列的北向消费者。
    ///
    /// 未注入探针时返回 `true`（保持「有消费者」的既有语义，测试与轻量装配
    /// 不因缺少注入而改变降级行为）。先克隆 `Arc` 再释放读锁，避免持锁调用
    /// 外部闭包。
    fn north_consumer_present(&self) -> bool {
        let probe = self.consumer_probe.read().as_ref().cloned();
        match probe {
            Some(probe) => probe(),
            None => true,
        }
    }

    /// Bug 183 (N01): 注入真实 metrics，使 queue_task 写失败路径与上层 enqueue
    /// 共享同一指标对象。调用方在 bootstrap 阶段拿到 metrics 后必须调用一次。    
    ///
    /// Bug T6: 句柄与 queue_task 共享，本方法替换后任务侧下一次计数即写入真实
    /// Metrics（此前无调用点，任务侧计数落入占位对象，静默丢数不可观测）。
    pub fn set_metrics(&self, metrics: Arc<crate::engine::metrics::Metrics>) {
        *self.metrics.lock() = metrics;
    }

    /// 创建 SQLite 后端队列（生产环境，持久化）
    pub fn new(db_path: &str, metrics: Arc<Metrics>) -> GatewayResult<Self> {
        Self::new_with_limit(db_path, metrics, DEFAULT_MAX_QUEUE_ROWS)
    }

    /// 创建 SQLite 后端队列，行数上限由配置项 `queue.max_rows` 注入。
    ///
    /// 上限在这里同时落到两处：存储层的淘汰线（构造时固定）与告警判定
    /// （原子字段，可随后用 [`Self::set_max_rows`] 热更新）。
    pub fn new_with_limit(
        db_path: &str,
        metrics: Arc<Metrics>,
        max_rows: i64,
    ) -> GatewayResult<Self> {
        let storage: Arc<dyn QueueStorage> = Arc::new(SqliteStorage::new_with_limit(
            db_path,
            metrics.clone(),
            max_rows,
        )?);
        let queue = Self::with_storage(storage)?;
        queue.set_max_rows(max_rows);
        // Bug T6: 把真实 metrics 注入共享句柄，保证 queue_task 写失败 / 丢弃计数
        // 与存储层上报到同一 Metrics 实例（原 `set_metrics` 无调用点）。
        queue.set_metrics(metrics);
        Ok(queue)
    }

    /// 更新运行期水位判定的行数上限（配置热更新时调用；淘汰线仍在下次重启生效）。
    pub fn set_max_rows(&self, max_rows: i64) {
        self.max_rows
            .store(max_rows.max(1), std::sync::atomic::Ordering::Relaxed);
    }

    /// 当前生效的队列表行数硬上限。
    pub fn max_rows(&self) -> i64 {
        self.max_rows.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// 创建内存后端队列（测试 / 轻量场景，无持久化）
    pub fn new_memory() -> GatewayResult<Self> {
        let storage: Arc<dyn QueueStorage> = Arc::new(MemoryStorage::new());
        Self::with_storage(storage)
    }

    /// 设置历史数据保留天数（None = 不限）：
    /// 兼容旧调用，等价于同时设置原始与聚合保留天数。
    ///
    /// 发送命令给队列 actor 更新存储后端的保留天数槽位，实际 FIFO 截断由
    /// maintenance 周期执行。内存后端为 no-op。
    /// 同步是尽力而为的：队列任务已退出时静默忽略。
    pub async fn set_storage_retention_days(&self, days: Option<u32>) {
        let _ = self.tx.send(QueueCommand::SetStorageRetention(days)).await;
    }

    /// 分别设置原始历史与聚合历史保留天数（None = 不限）。
    pub async fn set_storage_retention_policy(
        &self,
        raw_days: Option<u32>,
        aggregated_days: Option<u32>,
    ) {
        let _ = self
            .tx
            .send(QueueCommand::SetStorageRetentionPolicy {
                raw_days,
                aggregated_days,
            })
            .await;
    }

    /// 设置聚合表行数上限（在线生效，下一次 maintenance 立即按新上限裁剪）。
    pub async fn set_storage_max_aggregated_rows(&self, rows: i64) {
        let _ = self
            .tx
            .send(QueueCommand::SetStorageMaxAggregatedRows(rows))
            .await;
    }

    /// 批量入队
    ///
    /// S2: 磁盘满时不再直接拒绝，而是存入内存环形缓冲 + 优先级丢弃策略。    
    /// 磁盘恢复后自动 flush 回 SQLite。    
    ///
    /// tracing: 入队 span（n=points.len()），tracing feature off 时 cfg_attr 剥离为零成本。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self, points), fields(n = points.len())))]
    pub async fn enqueue(&self, points: Vec<DataPoint>) -> GatewayResult<()> {
        let classified = points
            .into_iter()
            .map(|p| ClassifiedPoint::new(p, UplinkClass::Periodic))
            .collect();
        self.enqueue_classified(classified).await
    }

    /// 按上行分类批量入队（本地历史原始样本 + 策略上行样本）。
    ///
    /// 无北向消费者时全部强制为 `HistoryOnly`（后续热启用 MQTT 也不补传）。
    /// 含 `Urgent` 行时入队后唤醒 MQTT 发布循环只排空紧急行。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self, points), fields(n = points.len())))]
    pub async fn enqueue_classified(&self, points: Vec<ClassifiedPoint>) -> GatewayResult<()> {
        if points.is_empty() {
            return Ok(());
        }
        // 产品语义：只有磁盘真不可写时才退到内存降级缓冲。
        // `unsent_overflow`（存在消费者但未送达比例高，典型如 MQTT 断网）只是
        // 上行受阻的诊断信号，不再触发 fallback：断网期间每个采集点都必须
        // 落进 SQLite 队列，恢复连接后按序全量补传；容量满时由存储层 FIFO
        // 淘汰最旧的非在途行（见 `enforce_queue_limit`）。
        //
        // 投递模式在入队这一刻确定：探针显示存在北向消费者（含已配置但暂时
        // 断开的 MQTT）→ 保留策略分类；无任何消费者 → 全部仅作本地历史，
        // 后续热启用 MQTT 也不会被补传。
        let disk_ok = self.disk_ok.load(std::sync::atomic::Ordering::Relaxed);
        let has_consumer = self.north_consumer_present();
        let points: Vec<ClassifiedPoint> = if has_consumer {
            points
        } else {
            points
                .into_iter()
                .map(|cp| ClassifiedPoint::new(cp.point, UplinkClass::HistoryOnly))
                .collect()
        };
        let has_urgent = points.iter().any(|cp| cp.uplink_class.is_urgent());
        if !disk_ok {
            let restored = self.restore_points_to_fallback(points, "disk full");
            if restored.dropped == 0 {
                if !self
                    .fallback_warned
                    .swap(true, std::sync::atomic::Ordering::Relaxed)
                {
                    tracing::warn!(
                        "queue fallback active (reason=disk full, nothing lost): {} points buffered (cap={})",
                        restored.depth,
                        FALLBACK_CAPACITY
                    );
                } else {
                    tracing::debug!(
                        "queue fallback steady state (reason=disk full, nothing lost): {} points buffered (cap={})",
                        restored.depth,
                        FALLBACK_CAPACITY
                    );
                }
            }
            return Ok(());
        }
        // 磁盘正常：先 flush fallback 缓冲
        self.fallback_warned
            .store(false, std::sync::atomic::Ordering::Relaxed);
        if let Err(e) = self.flush_fallback().await {
            let restored = self.restore_points_to_fallback(points, "enqueue after flush failure");
            tracing::warn!(
                "enqueue after flush failure: retained {} points in fallback (dropped by priority={}, depth={}): {}",
                restored.retained,
                restored.dropped,
                restored.depth,
                e
            );
            return Err(e);
        }
        // DD-17：落库路径恢复，降级态归零（flush 成功后缓冲已清空）。
        sync_degraded_metrics(&self.metrics, 0, false);
        self.tx
            .send(QueueCommand::EnqueueClassified { points })
            .await
            .map_err(|e| GatewayError::Queue(format!("enqueue failed: {}", e)))?;
        if has_urgent && has_consumer {
            self.urgent_notify.notify_one();
        }
        Ok(())
    }

    /// 出队（按 ID 升序，保证时序）
    ///
    /// #104 (fix): 存储层 DB 错误作为 Err 上抛，不再用空批伪装成「正常无数据」。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self), fields(limit = limit)))]
    pub async fn dequeue(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(QueueCommand::Dequeue { limit, reply })
            .await
            .map_err(|e| GatewayError::Queue(format!("dequeue send failed: {}", e)))?;
        rx.await
            .map_err(|e| GatewayError::Queue(format!("dequeue recv failed: {}", e)))?
    }

    /// 把已落库的仅本地历史行升级为待上行行（最新快照/周期合并/心跳延迟决策）。
    ///
    /// 无北向消费者时不升级（行保持 history_only，后续启用也不补传）。
    pub async fn promote_history(&self, points: Vec<DataPoint>, class: UplinkClass) {
        if points.is_empty() || class.is_history_only() || !self.north_consumer_present() {
            return;
        }
        let is_urgent = class.is_urgent();
        if let Err(e) = self.tx.send(QueueCommand::Promote { points, class }).await {
            tracing::warn!("promote history send failed: {}", e);
            return;
        }
        if is_urgent {
            self.urgent_notify.notify_one();
        }
    }

    /// 仅出队紧急上行行（变化立即上报唤醒路径；不触碰周期行）。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self), fields(limit = limit)))]
    pub async fn dequeue_urgent(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(QueueCommand::DequeueUrgent { limit, reply })
            .await
            .map_err(|e| GatewayError::Queue(format!("dequeue urgent send failed: {}", e)))?;
        rx.await
            .map_err(|e| GatewayError::Queue(format!("dequeue urgent recv failed: {}", e)))?
    }

    /// 快照折叠（已退役：上报策略由点位级 ReportPolicy 统一处理，保留接口供历史测试）。
    ///
    /// 由上报循环**每周期调用一次**（而不是每批一次），返回值包含折叠行数与本周期
    /// 出队上界 `cutoff`（折叠时刻的 `MAX(id)`），供本轮 `dequeue_snapshot` 使用。
    pub async fn collapse_snapshot(
        &self,
    ) -> GatewayResult<crate::queue::storage::SnapshotCollapse> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(QueueCommand::CollapseSnapshot { reply })
            .await
            .map_err(|e| GatewayError::Queue(format!("collapse snapshot send failed: {}", e)))?;
        rx.await
            .map_err(|e| GatewayError::Queue(format!("collapse snapshot recv failed: {}", e)))?
    }

    /// 快照出队（`report_mode = snapshot`）：每个点位只返回最新一行，且只取
    /// `id <= cutoff` 的行（`cutoff` 由同周期 [`DataQueue::collapse_snapshot`] 给出）。
    ///
    /// 更早样本已由折叠标记为已送达（不上行，但仍保留供历史查询）。
    ///
    /// #104 (fix): 与普通出队一致，DB 错误上抛为 Err。
    pub async fn dequeue_snapshot(
        &self,
        limit: usize,
        cutoff: i64,
    ) -> GatewayResult<Vec<QueuedItem>> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(QueueCommand::DequeueSnapshot {
                limit,
                cutoff,
                reply,
            })
            .await
            .map_err(|e| GatewayError::Queue(format!("dequeue snapshot send failed: {}", e)))?;
        rx.await
            .map_err(|e| GatewayError::Queue(format!("dequeue snapshot recv failed: {}", e)))?
    }

    /// 确认已发送，标记 `delivered=1` 并释放 `in_flight`。
    ///
    /// 历史行仍保留，物理删除统一由 retention / 容量回收执行。
    /// 存储层 ack 失败会返回 Err（数据未被标记送达）：调用方据此决定
    /// 是否 release 重投并上报告警，不再出现「ack 失败被静默吞掉」。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self), fields(n = ids.len())))]
    pub async fn ack(&self, ids: Vec<i64>) -> GatewayResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(QueueCommand::Ack { ids, reply })
            .await
            .map_err(|e| GatewayError::Queue(format!("ack failed: {}", e)))?;
        rx.await
            .map_err(|e| GatewayError::Queue(format!("ack reply failed: {}", e)))?
    }

    /// 释放 in_flight 标志（不删除数据），用于 PubAck 超时/失败后让数据可被重新 dequeue
    pub async fn release(&self, ids: Vec<i64>) {
        if ids.is_empty() {
            return;
        }
        if let Err(e) = self.tx.send(QueueCommand::Release(ids)).await {
            tracing::warn!("release in_flight send failed: {}", e);
        }
    }

    /// 队列长度
    /// 队列是否为空（仅在调用方需要语义化判断时使用；长度本身请用 `len()`）
    pub async fn is_empty(&self) -> bool {
        self.len().await == 0
    }

    pub async fn len(&self) -> usize {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(QueueCommand::Len(reply)).await.is_err() {
            return 0;
        }
        rx.await.unwrap_or(0)
    }

    /// 队列表总行数（待投递 + 已送达待回收 + 仅本地历史行）。
    ///
    /// 无消费者场景的本地历史存量容量判定用该值；有消费者时容量/背压均以
    /// `len()`（待投递积压）为准，避免已送达大历史让健康判定永久降级。
    pub async fn total_len(&self) -> usize {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(QueueCommand::TotalLen(reply)).await.is_err() {
            return 0;
        }
        rx.await.unwrap_or(0)
    }

    /// 等待队列完全排空（用于优雅退出）
    ///
    /// 阻塞直到所有未送达数据都被 ack 标记为 delivered。调用方应先停止采集入队。
    pub async fn drain_and_wait(&self) {
        loop {
            let (reply, rx) = oneshot::channel();
            if self.tx.send(QueueCommand::Drain(reply)).await.is_err() {
                return;
            }
            if rx.await.is_ok() {
                return; // 队列已空
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }

    /// 历史数据查询（带降采样与分页元信息，P2-1）。
    ///
    /// 唯一的公开历史查询入口（N-10：旧的原始行查询入口 `history()` 已下线，
    /// 避免两条路径口径不一致）：
    /// - `bucket_secs`：时间桶宽度（秒），`None`/0 = 不降采样
    /// - 返回 `total`/`truncated`/`has_more`，前端可据此提示"已截断"
    /// - DB 错误向上抛出（不会把故障伪装成空结果）
    pub async fn history_ex(
        &self,
        point_id: &str,
        start: i64,
        end: i64,
        limit: usize,
        bucket_secs: Option<u32>,
    ) -> GatewayResult<HistoryQueryResult> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(QueueCommand::HistoryEx {
                point_id: point_id.to_string(),
                start,
                end,
                limit,
                bucket_secs,
                reply,
            })
            .await
            .map_err(|e| GatewayError::Queue(format!("history_ex send failed: {}", e)))?;
        rx.await
            .map_err(|e| GatewayError::Queue(format!("history_ex recv failed: {}", e)))?
    }

    /// 最旧一条持久化数据的时间戳（unix 毫秒）；None = 队列无历史数据。
    ///
    /// 用于历史保留跨度统计——实际跨度 = now - oldest_ts，仅供观测/展示。
    pub async fn oldest_data_timestamp(&self) -> Option<i64> {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(QueueCommand::OldestTs(reply)).await.is_err() {
            return None;
        }
        rx.await.unwrap_or(None)
    }
}

/// 磁盘健康端口实现：把 `engine` 的磁盘监控与 `queue` 的写入闸门解耦。
///
/// 依赖方向是 `engine`（定义 trait）← `queue`（实现），
/// 改造后 `engine` 不再 `use crate::queue`，消除 `engine ↔ queue` 循环依赖。
impl crate::engine::ports::DiskHealthSink for DataQueue {
    fn set_disk_ok(&self, ok: bool) {
        // 与同名固有方法同源：委托给 DataQueue 自己的实现，避免重复维护状态字段。
        DataQueue::set_disk_ok(self, ok);
    }

    fn flush_fallback<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = GatewayResult<()>> + Send + 'a>> {
        Box::pin(DataQueue::flush_fallback(self))
    }
}

#[cfg(test)]
mod tests;
