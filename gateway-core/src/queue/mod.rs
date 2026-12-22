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
mod core;
mod helpers;
mod storage;
/// DD-52：stored_counts 诊断查询（外移以控制本文件行数预算）。
mod stored_counts_api;

pub use self::core::QueuedItem;
pub use self::storage::MemoryStorage;
pub use self::storage::QueueStorage;
pub use self::storage::SqliteStorage;

use self::helpers::backlog_alarm_edge;
pub(crate) use self::helpers::{group_by_mode, push_into_fallback, push_points_into_fallback};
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
    capacity_pressure_rows, max_rows_errors, queue_health, queue_health_with_total, QueueHealth,
    BACKLOG_WARN_ROWS, BACKPRESSURE_ROWS, DEFAULT_MAX_QUEUE_ROWS, MAX_QUEUE_ROWS, MIN_QUEUE_ROWS,
};

/// P0-3：积压采样周期。
///
/// 30s 足够覆盖「网线被拔 → 运维收到告警」的时效要求，也避免秒级采样把
/// 采集抖动产生的瞬时峰值当成故障。
const BACKLOG_ALARM_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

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
    /// Bug 183 (N01): fallback 缓冲里的数据点累积失败轮次，
    /// 达到 FALLBACK_MAX_RETRIES 后强制丢弃，避免非磁盘满 DB 错误无限反弹。    
    /// 占位计数；任务侧已用本地 Arc 持有独立计数器，
    /// 上层 self.fallback_retry_count 主要供测试和上层 enqueue 失败时    
    /// 反馈当前反弹轮次。
    #[allow(dead_code)]
    fallback_retry_count: Arc<parking_lot::Mutex<u32>>,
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
            // Bug 183 (N01): 占位计数；任务侧已用本地 Arc 持有独立计数器，
            fallback_retry_count: Arc::new(parking_lot::Mutex::new(0)),
            // Bug 183 (N01): 占位 metrics 句柄；由 set_metrics 在 bootstrap 阶段替换。
            // Bug T6: 与 queue_task 共享同一句柄，替换后任务侧同步生效。
            metrics: metrics_handle,
            // #20-2026：storage 句柄用于 enqueue 入口读 unsent_overflow
            storage: storage_for_self,
            fallback_warned: std::sync::atomic::AtomicBool::new(false),
            max_rows: std::sync::atomic::AtomicI64::new(DEFAULT_MAX_QUEUE_ROWS),
            consumer_probe: parking_lot::RwLock::new(None),
        })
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

    /// 设置历史数据保留天数（None = 不限）。默认固定 30 天：
    /// 此接口仅保留给运维/测试调整。
    ///
    /// 发送命令给队列 actor 更新存储后端的保留天数槽位，实际 FIFO 截断由
    /// maintenance 周期执行。内存后端为 no-op。
    /// 同步是尽力而为的：队列任务已退出时静默忽略。
    pub async fn set_storage_retention_days(&self, days: Option<u32>) {
        let _ = self.tx.send(QueueCommand::SetStorageRetention(days)).await;
    }

    /// 批量入队
    ///
    /// S2: 磁盘满时不再直接拒绝，而是存入内存环形缓冲 + 优先级丢弃策略。    
    /// 磁盘恢复后自动 flush 回 SQLite。    
    ///
    /// tracing: 入队 span（n=points.len()），tracing feature off 时 cfg_attr 剥离为零成本。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self, points), fields(n = points.len())))]
    pub async fn enqueue(&self, points: Vec<DataPoint>) -> GatewayResult<()> {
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
        // 断开的 MQTT）→ 正常待投递行；无任何消费者 → 仅作本地历史的
        // `history_only` 行，后续热启用 MQTT 也不会被补传。
        let disk_ok = self.disk_ok.load(std::sync::atomic::Ordering::Relaxed);
        let history_only = !self.north_consumer_present();
        if !disk_ok {
            // P3：原实现在此处向 EventBus 发布 Critical 告警事件，但 EventBus
            // 生产侧零订阅者，事件投递后即被丢弃——真正生效的告警是紧随其后的
            // tracing::warn!（含 reason / 缓冲量 / 丢弃数）。故此处不再重复发布。
            // Bug 170: 复用 push_into_fallback（超容量按优先级淘汰）——与队列任务
            // 写失败回退共用同一实现，避免两处淘汰策略漂移。
            // Bug 183 (N01): 磁盘满属于「系统级」事件，不应触发反弹上限。
            // 传 `&mut 0u32` 等价于"本路径不消耗反弹计数"——disk_ok 恢复后
            // flush_fallback 自然把数据落盘。
            let (retained, dropped_by_cap) = {
                let mut buf = self.fallback_buffer.lock();
                let mut no_bounce = 0u32; // 哨兵
                push_points_into_fallback(
                    &mut buf,
                    FALLBACK_CAPACITY,
                    points,
                    history_only,
                    &mut no_bounce,
                )
            };
            let buffered = self.fallback_buffer.lock().len();
            // DD-17：降级态与缓冲深度必须可观测——数据此刻只在内存里，断电即丢。
            sync_degraded_metrics(&self.metrics, buffered, true);
            // Bug 183 (N01): 容量超限被踢出的点计入 dropped 指标。
            if dropped_by_cap > 0 {
                self.metrics
                    .lock()
                    .queue_persist
                    .persist_dropped
                    .fetch_add(dropped_by_cap as u64, std::sync::atomic::Ordering::Relaxed);
                // 真丢数据必须每次 WARN，不容降级
                tracing::warn!(
                    "queue fallback dropping data (reason=disk full): {} points in memory buffer (cap={}, retained={}, dropped={})",
                    buffered,
                    FALLBACK_CAPACITY,
                    retained,
                    dropped_by_cap
                );
            } else if !self
                .fallback_warned
                .swap(true, std::sync::atomic::Ordering::Relaxed)
            {
                // 仅在「进入 fallback 的沿」WARN 一次，避免磁盘持续满时每次入队刷屏。
                tracing::warn!(
                    "queue fallback active (reason=disk full, nothing lost): {} points buffered (cap={})",
                    buffered,
                    FALLBACK_CAPACITY
                );
            } else {
                tracing::debug!(
                    "queue fallback steady state (reason=disk full, nothing lost): {} points buffered (cap={})",
                    buffered,
                    FALLBACK_CAPACITY
                );
            }
            return Ok(());
        }
        // 磁盘正常：先 flush fallback 缓冲
        // 已退出 fallback：复位告警沿标记，下次进入时重新 WARN 一次
        self.fallback_warned
            .store(false, std::sync::atomic::Ordering::Relaxed);
        if let Err(e) = self.flush_fallback().await {
            // flush 失败时已有旧缓冲被恢复；当前这批新点也必须保留进 fallback，
            // 否则 `?` 直接返回会把本批数据静默丢弃（actor 退出/通道关闭场景）。
            let (retained, dropped) = {
                let mut buf = self.fallback_buffer.lock();
                let mut no_bounce = 0u32;
                push_points_into_fallback(
                    &mut buf,
                    FALLBACK_CAPACITY,
                    points,
                    history_only,
                    &mut no_bounce,
                )
            };
            if dropped > 0 {
                self.metrics
                    .lock()
                    .queue_persist
                    .persist_dropped
                    .fetch_add(dropped as u64, std::sync::atomic::Ordering::Relaxed);
            }
            let depth = self.fallback_len();
            sync_degraded_metrics(&self.metrics, depth, true);
            tracing::warn!(
                "enqueue after flush failure: retained {} points in fallback (dropped by priority={}, depth={}): {}",
                retained,
                dropped,
                depth,
                e
            );
            return Err(e);
        }
        // DD-17：落库路径恢复，降级态归零（flush 成功后缓冲已清空）。
        sync_degraded_metrics(&self.metrics, 0, false);
        self.tx
            .send(QueueCommand::Enqueue {
                points,
                history_only,
            })
            .await
            .map_err(|e| GatewayError::Queue(format!("enqueue failed: {}", e)))
    }

    /// S2: 从 fallback 缓冲数据刷新到 SQLite 队列
    ///
    /// #1 修复（数据丢失）：原实现先 `drain` 缓冲再 `tx.send`，send 失败
    /// 时（actor 已退出 / 通道满）`items` 被 drop，整批点永久丢失。    
    /// 改为：drain 后尝试 send；失败时把整批**推回缓冲头部**（复用    
    /// `push_into_fallback` 的优先级淘汰语义，超容仍按策略踢最低优先级）。    
    /// 配合 Bug 183 (N01) 反弹计数：本路径不消耗反弹轮次（哨兵 0u32），
    /// 留给下次再试；enqueue() 失败回退的同源反弹由任务侧计数。
    pub async fn flush_fallback(&self) -> GatewayResult<()> {
        let items: Vec<BufferedPoint> = {
            let mut buf = self.fallback_buffer.lock();
            if buf.is_empty() {
                // DD-17：空缓冲的 flush 说明已无内存滞留数据，降级态应归零。
                sync_degraded_metrics(&self.metrics, 0, false);
                return Ok(());
            }
            buf.drain(..).collect()
        };
        let n = items.len();
        tracing::info!("flushing {} points from fallback to SQLite", n);
        // #1：send 失败后批次已被包成 QueueCommand 移交进 mpsc；
        // 拿不回来——所以先 clone 一份完整条目作为兜底副本。
        // 兜底只在失败路径使用，正常路径 clone 很廉价（≤5000 个点）。
        let backup = items.clone();
        for (points, history_only) in group_by_mode(items) {
            if let Err(e) = self
                .tx
                .send(QueueCommand::Enqueue {
                    points,
                    history_only,
                })
                .await
            {
                // 推回缓冲（用兜底副本）。若超容，按优先级淘汰
                // （与 enqueue 失败回退同源实现，避免策略漂移）。
                let mut buf = self.fallback_buffer.lock();
                let mut no_bounce = 0u32; // flush 自身不消耗反弹计数
                let (_retained, dropped) =
                    push_into_fallback(&mut buf, FALLBACK_CAPACITY, backup, &mut no_bounce);
                if dropped > 0 {
                    self.metrics
                        .lock()
                        .queue_persist
                        .persist_dropped
                        .fetch_add(dropped as u64, std::sync::atomic::Ordering::Relaxed);
                }
                tracing::warn!(
                    "flush fallback send failed, restored {} points to buffer (dropped by priority={}): {}",
                    n.saturating_sub(dropped),
                    dropped,
                    e
                );
                // DD-17：回退后数据仍在内存，降级态必须可见。
                let depth = buf.len();
                drop(buf);
                sync_degraded_metrics(&self.metrics, depth, true);
                return Err(GatewayError::Queue(format!(
                    "flush fallback send failed ({} points restored to buffer): {}",
                    n, e
                )));
            }
        }
        // DD-17：flush 成功 → 缓冲已清空，降级态归零。
        sync_degraded_metrics(&self.metrics, 0, false);
        Ok(())
    }

    /// P4：**同步**冲刷 fallback 缓冲到存储后端（**不经 actor 通道**）。
    ///
    /// 供硬件看门狗 abort 前使用。看门狗触发的正是「进程卡死」场景，此时
    /// queue actor 可能已无法被调度——走 `tx.send` 的异步 [`Self::flush_fallback`]
    /// 会永久挂住（看门狗的 3s 超时最终仍会 abort，数据照样丢）。
    ///
    /// 本方法在调用线程内直接调用存储后端（后端自带锁，见 `QueueStorage`
    /// 契约「实现方负责内部同步」），因此即使 tokio 运行时卡死也能把内存中的
    /// 待落库数据写进 SQLite。
    ///
    /// 写失败时按与 `flush_fallback` 相同的语义把数据点推回缓冲头部，
    /// 保证「冲刷失败 ≠ 丢数据」。
    pub fn flush_fallback_sync(&self) -> GatewayResult<usize> {
        let items: Vec<BufferedPoint> = {
            let mut buf = self.fallback_buffer.lock();
            if buf.is_empty() {
                return Ok(0);
            }
            buf.drain(..).collect()
        };
        let n = items.len();
        let backup = items.clone();
        let mut inserted = 0usize;
        let mut failure = None;
        for (points, history_only) in group_by_mode(items) {
            let res = if history_only {
                self.storage.enqueue_history_batch(&points)
            } else {
                self.storage.enqueue_batch(&points)
            };
            match res {
                Ok(k) => inserted += k,
                Err(e) => {
                    failure = Some(e);
                    break;
                }
            }
        }
        match failure {
            None => {
                if inserted < n {
                    // 部分坏点被跳过（逐行 INSERT 失败）——与普通入队路径同一语义。
                    tracing::warn!(
                        "sync flush fallback: inserted {}/{} points (bad points skipped)",
                        inserted,
                        n
                    );
                }
                // DD-17：同步冲刷成功 → 内存已无滞留数据。
                sync_degraded_metrics(&self.metrics, 0, false);
                Ok(inserted)
            }
            Some(e) => {
                let mut buf = self.fallback_buffer.lock();
                let mut no_bounce = 0u32; // 哨兵：flush 自身不消耗反弹计数
                let (_retained, dropped) =
                    push_into_fallback(&mut buf, FALLBACK_CAPACITY, backup, &mut no_bounce);
                if dropped > 0 {
                    self.metrics
                        .lock()
                        .queue_persist
                        .persist_dropped
                        .fetch_add(dropped as u64, std::sync::atomic::Ordering::Relaxed);
                }
                tracing::warn!(
                    "sync flush fallback failed, restored {} points to buffer (dropped by priority={}): {}",
                    n.saturating_sub(dropped),
                    dropped,
                    e
                );
                // DD-17：回退后数据仍在内存，降级态必须可见。
                let depth = buf.len();
                drop(buf);
                sync_degraded_metrics(&self.metrics, depth, true);
                Err(e)
            }
        }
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

    /// 快照折叠（`report_mode = snapshot`）：把「非最新」的未送达行标记为已送达。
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

    /// P0-3：启动「队列健康 → 告警」联动后台任务（**无论有没有北向消费者都启动**）。
    ///
    /// 旧实现有两个致命缺陷（对应测试报告 P0-3「14.9 万条积压零告警，告警链路
    /// 在直连场景整体失明」）：
    /// 1. `bootstrap` 只在 `mqtt.is_some()` 时才 spawn 本任务 → 网线直连调试
    ///    （未配 MQTT）时根本没有采样者，`today_alerts` 恒为 0；
    /// 2. 判定只看 `len >= 100_000`，把「有消费者时的上行故障」与「无消费者时
    ///    的正常本地历史存量」混为一谈（P0-1 的三套口径冲突）。
    ///
    /// 现改为调用 [`queue_health`]：等级从 Ok 升级即计数 + 发事件（Backlog 用
    /// warn，Backpressure / CapacityPressure 用 critical），回到 Ok 发 Info 恢复
    /// 事件；等级不变不重复告警，避免积压持续期间刷屏。
    ///
    /// `has_north_consumer`：运行期求值的「是否存在会 dequeue/ack 队列的北向
    /// 消费者」探针（见 [`NorthConsumerProbe`]）。每轮采样都重新求值，
    /// 因此运行期启停消费者（模拟消费者）后告警口径立即跟随变化。
    pub fn spawn_backlog_alarm_monitor(self: &Arc<Self>, has_north_consumer: NorthConsumerProbe) {
        // 与 enqueue 的投递模式判定共用同一探针：
        // 同一消费者状态在「是否待补传」与「积压告警」之间口径一致。
        self.set_north_consumer_probe(has_north_consumer.clone());
        let queue = self.clone();
        crate::engine::supervision::spawn_supervised("queue_backlog_alarm", move || {
            let queue = queue.clone();
            let has_north_consumer = has_north_consumer.clone();
            async move {
                let mut last = QueueHealth::Ok;
                // 淘汰累计值的观测基线。初始化为启动时的已淘汰行数：
                // 进程内计数重启归零，因此基线必然为 0，但仍用实际值而非硬编码，
                // 以便将来把计数持久化后本逻辑无需修改。
                let mut last_evicted = queue.evicted_stats().0.max(0);
                loop {
                    tokio::time::sleep(BACKLOG_ALARM_INTERVAL).await;
                    // ---- 优先判定「已发生的淘汰」 ----
                    //
                    // 健康等级告警是**边沿触发**（只在等级跃迁时发一次），而容量淘汰
                    // 是**持续发生**的：一旦进入 CapacityPressure，后续每一轮仍在删数据，
                    // 却因为这个 `backlog_alarm_edge` 不再产生任何新告警——现场表现为
                    // 「数据一直在丢，界面一直安静」。单机网关没有异地副本，这些行
                    // 删掉就永远没了，所以淘汰增量必须独立于等级判定单独观测。
                    let (evicted_total, evicted_undelivered) = queue.evicted_stats();
                    let evicted_total = evicted_total.max(0);
                    // 每轮现取：配置热更新后文案与判定要跟着走
                    let max_rows = queue.max_rows();
                    if evicted_total > last_evicted {
                        let delta = evicted_total - last_evicted;
                        last_evicted = evicted_total;
                        queue.metrics.lock().inc_queue_eviction_alarm_trigger();
                        tracing::error!(
                            "queue capacity eviction: {} rows deleted this round ({} undelivered total, {} evicted total), \
                             hard limit {} rows — data is permanently lost, check northbound connectivity or lower the collect interval",
                            delta,
                            evicted_undelivered.max(0),
                            evicted_total,
                            max_rows
                        );
                    }
                    let len = queue.len().await;
                    let total_rows = queue.total_len().await;
                    // 运行期求值：消费者可随时启停，判定必须每轮刷新
                    let has_consumer = has_north_consumer();
                    let now = queue_health_with_total(
                        len as i64,
                        total_rows as i64,
                        max_rows,
                        has_consumer,
                    );
                    let Some(now) = backlog_alarm_edge(last, now) else {
                        continue;
                    };
                    last = now;
                    if now == QueueHealth::Ok {
                        tracing::info!("queue health recovered: {} messages pending", len);
                        continue;
                    }
                    // 进入（或升级到）异常等级：计数 + 告警日志，无一例外。
                    queue.metrics.lock().inc_alarm_trigger();
                    // P3：原实现在此发布 Alert/QueueBackpressure 事件到 EventBus，
                    // 但该总线生产侧零订阅者，事件投递即被丢弃；实际生效的告警
                    // 渠道是 tracing::warn!（内容与原事件 message 完全一致），
                    // 外加 /health/ready 的 components.queue 与 watchdog 判定。
                    let message = match now {
                        QueueHealth::Backlog if has_consumer => format!(
                            "队列积压 {} 条（≥ {} 预警阈值），上行通道处理不足，请检查 MQTT 连接",
                            len, BACKLOG_WARN_ROWS
                        ),
                        QueueHealth::Backlog => format!(
                            "队列存量 {} 条（待投递 {} 条，≥ {} 预警阈值）：未配置北向消费者，队列作为本地历史库按 30 天保留",
                            total_rows, len, BACKLOG_WARN_ROWS
                        ),
                        QueueHealth::Backpressure => format!(
                            "队列积压 {} 条，超过背压阈值 {} 条（北向通道不可达或处理不足）",
                            len, BACKPRESSURE_ROWS
                        ),
                        _ => format!(
                            "队列表 {} 条，已逼近硬上限 {} 条：存储层开始淘汰最旧数据，请检查上行或降低采集频率",
                            total_rows, max_rows
                        ),
                    };
                    tracing::warn!(
                        "queue health degraded: level={} len={} total={} has_consumer={} msg={}",
                        now.label(),
                        len,
                        total_rows,
                        has_consumer,
                        message
                    );
                }
            }
        });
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
