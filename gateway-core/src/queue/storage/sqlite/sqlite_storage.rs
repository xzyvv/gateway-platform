//! SQLite 存储后端
//!
//! 封装现有 SQLite WAL 队列实现，通过 QueueStorage trait 暴露统一接口。
//! 内部维护 depth / in_flight 原子计数器和只读连接池。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::Arc;

use rusqlite::{Connection, OptionalExtension};

use crate::engine::error::{GatewayError, GatewayResult};
use crate::engine::metrics::Metrics;
use crate::{engine::model::DataPoint, shared::sqlite_maintenance::run_incremental_vacuum};

use super::db_init::init_queue_db;
use super::history::{
    aggregate_minute_windows, aligned_horizon, query_collect_trend, query_history_ex,
    query_raw_rows, rollup_aggregated_hour_windows, AGG_HORIZON_MS,
};
use super::read_pool::ReadPool;
use super::retention::run_retention_cleanup;
use super::wal::{backup_db_online, check_wal_size, run_wal_checkpoint, wal_path_for};

use crate::queue::core::limit::{update_in_flight_metric, update_queue_depth_metric};
use crate::queue::core::{ensure_key, QueuedItem, UplinkClass};
use crate::queue::storage::{HistoryQueryResult, QueueStorage, SnapshotCollapse};

mod maintenance;

/// in_flight 超时阈值（毫秒）：超过此时间未 ack 的 in_flight 记录自动释放
const INFLIGHT_TIMEOUT_MS: i64 = 5 * 60 * 1000;

/// SQLite WAL 模式存储后端
pub struct SqliteStorage {
    /// 写连接（独占，通过 Mutex 保护）
    conn: Arc<parking_lot::Mutex<Connection>>,
    /// 只读连接池（WAL 模式下并发查询不阻塞写）
    read_pool: Arc<ReadPool>,
    /// 待投递队列深度计数器（delivered=0 且非 history_only 的行数；避免每次 COUNT(*)）
    depth: Arc<AtomicI64>,
    /// 队列表**全表行数**（含 delivered=1 的待回收历史行）。
    ///
    /// P1-2：容量上限判定（`total > max_rows`）与淘汰报告只用这个内存计数器，
    /// 入队热路径不再执行 `SELECT COUNT(*)`。所有增删都在 `conn` 锁内完成，
    /// 因此与表内真实行数严格一致。
    rows_total: Arc<AtomicI64>,
    /// in_flight 计数器
    in_flight: Arc<AtomicI64>,
    /// 数据库文件路径（备份用）
    db_path: PathBuf,
    /// 队列库密钥 hex（定时在线备份需为 SQLCipher 目标库设同 key；非加密构建为空串）
    key_hex: String,
    /// WAL 文件路径（大小监控用）
    wal_path: PathBuf,
    /// 维护 tick 计数器（每次 maintenance() 自增）
    maintenance_tick: AtomicU32,
    /// 原始历史（data_queue）保留天数（None = 不限）。默认 7 天；
    /// 实际 FIFO 截断由 maintenance 周期按该值执行。
    storage_raw_retention_days: Arc<parking_lot::Mutex<Option<u32>>>,
    /// 聚合历史（data_queue_aggregated）保留天数（None = 不限）。默认 30 天。
    storage_aggregated_retention_days: Arc<parking_lot::Mutex<Option<u32>>>,
    /// 聚合表行数上限（默认 5,000,000，可配置 200,000~20,000,000）。
    storage_max_aggregated_rows: Arc<parking_lot::Mutex<i64>>,
    /// 保留策略刚变更：下一次 maintenance 立即执行一次聚合清理，不等 120 tick。
    retention_policy_dirty: AtomicBool,
    /// 1.2: 注入的指标实例（替代全局 metrics::get()）
    metrics: Arc<Metrics>,
    /// #20-2026：未送达行超限标志。每次入队与每次读取（`QueueStorage::unsent_overflow`）
    /// 都按当前 O(1) 计数器重新求值，供 `DataQueue::enqueue` 判断是否走 fallback。
    ///
    /// 判定同时要求「总行数达到 [`super::limit::UNSENT_OVERFLOW_MIN_ROWS`]」与
    /// 「未送达占比 >= 80%」：浅队列里「刚入队、尚未 dequeue」天然是 100% 未送达，
    /// 只看比例会把健康数据误导向内存 fallback。读取时重新求值还保证 ACK/dequeue
    /// 后立即解除降级，不会等下一次写库。
    unsent_overflow: Arc<AtomicBool>,
    /// 累计因容量上限被物理删除的行数（进程内累计，重启归零）。
    /// 与 `unsent_overflow` 的"当前是否超限"布尔不同，这是"历史上一共丢了多少"的
    /// 单调计数——用于告警（本次淘汰增量）与前端展示（累计淘汰量）。
    evicted_total: Arc<AtomicI64>,
    /// 上述淘汰中未送达（delivered=0）的行数，即彻底的计费/审计数据丢失。
    evicted_undelivered_total: Arc<AtomicI64>,
    /// 队列表行数硬上限（配置项 `queue.max_rows`）。
    ///
    /// 在构造时取一次：它决定淘汰线，运行期改配置只影响健康判定，
    /// 淘汰线随下次重启生效（避免运行期改上限导致大批量删除抖动）。
    max_rows: i64,
    /// 上次容量淘汰（trim）的时刻（UTC 毫秒，0 = 从未 trim）。
    ///
    /// 方案 A：`enqueue_batch` 只有在超过 `max_rows` **且**距上次 trim 已超过
    /// `TRIM_COOLDOWN_MS` 时才真正删行，避免每批入队都跑一次 `COUNT + DELETE`
    /// 长期占住写锁、饿死 dequeue/ack。
    last_trim_ms: AtomicI64,
}

impl SqliteStorage {
    /// 创建并初始化 SQLite 存储（使用默认行数上限）。
    pub fn new(db_path: &str, metrics: Arc<Metrics>) -> GatewayResult<Self> {
        Self::new_with_limit(db_path, metrics, crate::queue::DEFAULT_MAX_QUEUE_ROWS)
    }

    /// 创建并初始化 SQLite 存储，行数上限由配置项 `queue.max_rows` 注入。
    pub fn new_with_limit(
        db_path: &str,
        metrics: Arc<Metrics>,
        max_rows: i64,
    ) -> GatewayResult<Self> {
        let db_path = PathBuf::from(db_path);
        let backup_path = db_path.with_extension("db.bak");

        let key_hex = ensure_key(&db_path)?;
        let depth = Arc::new(AtomicI64::new(0));
        let rows_total = Arc::new(AtomicI64::new(0));
        let conn = init_queue_db(
            &db_path,
            &backup_path,
            &depth,
            &rows_total,
            &key_hex,
            &metrics,
        )?;
        let read_pool = Arc::new(ReadPool::new(4, &db_path, &key_hex));
        // r42-Q2: 用字符串后缀派生（"<db>-wal"）以严格匹配 SQLite 的 WAL 命名，
        // 而非 with_extension（对非 ".db" 结尾的 GATEWAY_DB_PATH 会算错）。
        let wal_path = wal_path_for(&db_path);

        let in_flight = Arc::new(AtomicI64::new(0));

        Ok(Self {
            conn: Arc::new(parking_lot::Mutex::new(conn)),
            read_pool,
            depth,
            rows_total,
            in_flight,
            db_path,
            key_hex,
            wal_path,
            maintenance_tick: AtomicU32::new(0),
            storage_raw_retention_days: Arc::new(parking_lot::Mutex::new(Some(
                crate::config::DEFAULT_RAW_RETENTION_DAYS,
            ))),
            storage_aggregated_retention_days: Arc::new(parking_lot::Mutex::new(Some(
                crate::config::DEFAULT_AGGREGATED_RETENTION_DAYS,
            ))),
            storage_max_aggregated_rows: Arc::new(parking_lot::Mutex::new(
                crate::queue::MAX_AGGREGATED_ROWS,
            )),
            retention_policy_dirty: AtomicBool::new(false),
            metrics,
            unsent_overflow: Arc::new(AtomicBool::new(false)),
            evicted_total: Arc::new(AtomicI64::new(0)),
            evicted_undelivered_total: Arc::new(AtomicI64::new(0)),
            max_rows,
            last_trim_ms: AtomicI64::new(0),
        })
    }

    /// 内部方法：在已持有锁的情况下清理 stale in_flight
    fn cleanup_stale_in_flight_locked(&self, conn: &mut Connection, cutoff_ts: i64) -> usize {
        match conn.execute(
            // Bug 163: 按“出队时间”判超时——旧实现用采集时间戳 `timestamp`，当采集
            // 周期（如 30s）短于阈值（5min）时，积压队列中的旧行一旦出队就会被立刻
            // 判为 stale 重置，造成重复 dequeue / 重复上报、in_flight 计数失真。
            // 现以 dequeued_at 为基准；对历史无 dequeued_at 的行回退到 timestamp。
            "UPDATE data_queue SET in_flight = 0 \
             WHERE in_flight = 1 AND COALESCE(NULLIF(dequeued_at, 0), timestamp) < ?1",
            rusqlite::params![cutoff_ts],
        ) {
            Ok(released) => {
                if released > 0 {
                    Self::saturating_dec(&self.in_flight, released as i64);
                }
                released
            }
            Err(e) => {
                tracing::warn!("cleanup stale in_flight failed: {}", e);
                0
            }
        }
    }

    /// P2-c: 原子计数器「饱和递减」——杜绝计数器越减为负。
    ///
    /// `fetch_sub` 在缺少相应 `fetch_add` 时会漂移到负值：典型场景是进程
    /// 重启后内存计数从 0 起步，而 DB 里上一生命周期残留的 `in_flight = 1`
    /// 行被 `cleanup_stale_in_flight` 一次性扣减（`released > 计数器现值`）→
    /// 计数器变负。读取端的 `.max(0)` 只掩盖症状，负漂移会持续低估真实
    /// 深度/在飞数，使队列上限判定与健康指标失真。
    ///
    /// 本结构内所有计数增减都在 `conn` 锁内串行执行，故 read-modify-write 精确。
    pub(super) fn saturating_dec(counter: &AtomicI64, n: i64) {
        if n <= 0 {
            return;
        }
        let cur = counter.load(Ordering::Relaxed);
        counter.store(cur.saturating_sub(n).max(0), Ordering::Relaxed);
    }

    /// 单调累加计数器（淘汰行数等只增不减的审计量）。
    /// 用 `fetch_add` 而非 load/store：淘汰可能发生在入队与维护两条路径上，
    /// 非原子的读改写会丢增量，导致"到底丢了多少"统计偏小。
    pub(super) fn saturating_add(counter: &AtomicI64, n: i64) {
        if n <= 0 {
            return;
        }
        counter.fetch_add(n, Ordering::Relaxed);
    }

    /// 「未送达且非在途」行数的 O(1) 估算（P1-2）。
    ///
    /// `depth` = 待投递行数（delivered=0 且 history_only=0，含在途），
    /// `in_flight` = 在途行数。
    /// `ack_batch` 的两条 UPDATE 之间存在极短窗口，可能让在途行短暂处于
    /// `delivered=1`，此时估算值**略小于**真实未送达数——偏向「不触发
    /// unsent_overflow」（保守方向），且该值只用于诊断比例，不参与淘汰目标
    /// 行数的计算，因此不影响容量上限的准确性。
    fn unsent_estimate(&self) -> i64 {
        let depth = self.depth.load(Ordering::Relaxed);
        let in_flight = self.in_flight.load(Ordering::Relaxed);
        (depth - in_flight).max(0)
    }

    /// 用 O(1) 计数器刷新 `unsent_overflow` 诊断标志（P1-3）。
    ///
    /// 纯内存操作，可在每次入队时调用；只有状态**翻转**时才打日志，
    /// 避免链路长期不通时刷屏。
    fn refresh_unsent_overflow(&self, total: i64, unsent: i64) {
        let ratio = if total > 0 {
            unsent as f64 / total as f64
        } else {
            0.0
        };
        // 与 `enforce_queue_limit` 共用同一判定：行数未达门槛时比例无意义，
        // 不能把「刚入队、尚未 dequeue 的一批」误判成收方长期不可用。
        let overflow = super::limit::unsent_overflow_exceeded(total, unsent);
        let prev = self.unsent_overflow.swap(overflow, Ordering::Relaxed);
        if overflow && !prev {
            tracing::error!(
                "unsent overflow (diagnostic only, rows stay in queue for backfill): total={} unsent={} ratio={:.2} >= {:.2} threshold",
                total,
                unsent,
                ratio,
                super::limit::UNSENT_OVERFLOW_RATIO
            );
        } else if !overflow && prev {
            tracing::info!(
                "unsent overflow recovered: total={} unsent={} ratio={:.2}",
                total,
                unsent,
                ratio
            );
        }
    }
}

/// 测试专用：制造 / 解除「磁盘满」。
///
/// 真实 ENOSPC 需要 root 挂 tmpfs 才能稳定复现；这里用 `PRAGMA max_page_count`
/// 把库尺寸钉死，SQLite 在需要扩展页时同样返回 SQLITE_FULL
/// （"database or disk is full"），错误码与磁盘满完全一致，且跨平台可跑。
#[cfg(test)]
impl SqliteStorage {
    /// 设置数据库页数上限（当前页数即可视为"磁盘已满"）。
    pub(crate) fn set_max_page_count(&self, pages: i64) -> GatewayResult<()> {
        self.conn
            .lock()
            .pragma_update(None, "max_page_count", pages)
            .map_err(|e| GatewayError::Queue(format!("set max_page_count failed: {e}")))
    }

    /// 当前数据库占用的页数（每页默认 4KB）。
    pub(crate) fn page_count(&self) -> GatewayResult<i64> {
        self.conn
            .lock()
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .map_err(|e| GatewayError::Queue(format!("query page_count failed: {e}")))
    }
}

impl SqliteStorage {
    /// 入队实现（带上行分类）：`HistoryOnly` 的行只作本地历史，
    /// 永远不会被 `dequeue_batch` / `dequeue_urgent_batch` 选中；
    /// `Periodic` / `Urgent` 行进入待投递深度，分别由周期/紧急出队消费。
    fn enqueue_batch_mode(
        &self,
        points: &[DataPoint],
        uplink_class: UplinkClass,
    ) -> GatewayResult<usize> {
        let history_only = uplink_class.is_history_only();
        if points.is_empty() {
            return Ok(0);
        }
        // Bug 81 入队前清理 stale in_flight。
        //
        // P1-4：阈值统一为 `INFLIGHT_TIMEOUT_MS`（5 分钟）。旧实现在这里用 1 小时、
        // maintenance / 反压路径用 5 分钟——同一语义两个常量，导致「同一行到底
        // 何时才会被放开」取决于哪条路径先跑到，行为不可预测。5 分钟同时也与
        // 反压阈值（`MAX_IN_FLIGHT` 超限后的回收）对齐。
        let cutoff = DataPoint::now() - INFLIGHT_TIMEOUT_MS;
        let mut guard = self.conn.lock();
        let conn = &mut *guard;
        self.cleanup_stale_in_flight_locked(conn, cutoff);
        // C4: 按实际插入行数累加 depth，避免坏点/重复点被跳过后计数虚高
        let inserted = Self::enqueue_batch(conn, points, uplink_class)?;
        if inserted > 0 {
            // depth 只统计待投递行（delivered=0 且非 history_only）；仅本地历史行
            // 插入时直接以 delivered=1 落库，不进入待投递深度、不会误触发背压。
            if !history_only {
                self.depth.fetch_add(inserted as i64, Ordering::Relaxed);
            }
            self.rows_total
                .fetch_add(inserted as i64, Ordering::Relaxed);
        }

        // P1-3：把「诊断判定」与「淘汰动作」彻底分开。
        //
        // - 诊断（未送达占比）用 O(1) 内存计数器计算，**每次入队都做**，代价是
        //   两次原子读 + 一次布尔写——没有 DB 往返，不需要降频，也就不存在
        //   「标志滞后几批」的问题。该标志仅为诊断口径，不再驱动入队降级。
        // - 淘汰是唯一需要写库的动作，**只在真的超限且过了冷却期时**才开事务。
        //   旧实现每次入队都 `BEGIN → COUNT(*) → COUNT(*) → COMMIT`，
        //   队列 10^6 行时单次入队扫两遍全表；现在未超限时零 DB 开销。
        let rows_total = self.rows_total.load(Ordering::Relaxed);
        let unsent = self.unsent_estimate();
        self.refresh_unsent_overflow(rows_total, unsent);

        // 方案 A：容量淘汰加「滞回 + 限流 + 单轮上限」。
        //
        // 旧实现只要 `rows_total > max_rows` 就每批入队都 trim 一次。1M 行的表
        // 单轮 trim 成本随删除行数线性上涨，写锁被长时间占住，采集/enqueue 侧
        // 请求排队 → 采集 p99 直接飙升（CI 实测削 10 万行时 p99 496ms）。
        // 现在：距上次 trim 不足 `TRIM_COOLDOWN_MS` 先不动手；动手时一次最多删
        // `max(2000, 2×本批插入量)` 行，削到 `max_rows` 的 90% 水位则分多轮完成。
        let now_ms = DataPoint::now();
        let trim_plan = super::limit::trim_target(
            rows_total,
            self.max_rows,
            self.last_trim_ms.load(Ordering::Relaxed),
            now_ms,
            inserted as i64,
        );
        if let Some(target_rows) = trim_plan {
            let report = Self::enforce_queue_limit(conn, target_rows, rows_total, unsent);
            // 冷却起点按「尝试 trim 的时刻」记，而不是按「删到行」记：即使本次
            // 因在途行受保护而一行未删，也应等过冷却期再重试，不能每批都扫一遍。
            self.last_trim_ms.store(now_ms, Ordering::Relaxed);
            // P0-2：overflow 现在也会淘汰**未送达**（delivered=0）行，这些行仍计入
            // depth，必须同步扣减；已送达行在 ack 路径已各自扣过，不再重复扣。
            if report.undelivered_deleted > 0 {
                Self::saturating_dec(&self.depth, report.undelivered_deleted);
            }
            if report.deleted > 0 {
                Self::saturating_dec(&self.rows_total, report.deleted);
                // 淘汰计数用于审计"丢了多少最旧数据"；warn 级细节已在 enforce_queue_limit 内输出
                tracing::debug!(
                    "queue limit: trimmed {} rows ({} undelivered, total now {})",
                    report.deleted,
                    report.undelivered_deleted,
                    report.total
                );
                // 单机网关无异地副本：这些行是**物理删除且不可恢复**的。
                // 只打 debug 日志（默认不输出）等于静默丢数据，因此必须同时
                // ① 累加进程内单调计数 → 供告警取增量、供前端展示累计值；
                // ② 累加 Prometheus 计数器 → 供运维配告警规则。
                Self::saturating_add(&self.evicted_total, report.deleted);
                Self::saturating_add(&self.evicted_undelivered_total, report.undelivered_deleted);
                self.metrics
                    .add_queue_evicted(report.deleted, report.undelivered_deleted);
            }
        }
        update_queue_depth_metric(&self.depth, &self.metrics);
        Ok(inserted)
    }
}

impl QueueStorage for SqliteStorage {
    fn enqueue_batch(&self, points: &[DataPoint]) -> GatewayResult<usize> {
        self.enqueue_batch_mode(points, UplinkClass::Periodic)
    }

    fn enqueue_history_batch(&self, points: &[DataPoint]) -> GatewayResult<usize> {
        self.enqueue_batch_mode(points, UplinkClass::HistoryOnly)
    }

    fn enqueue_urgent_batch(&self, points: &[DataPoint]) -> GatewayResult<usize> {
        self.enqueue_batch_mode(points, UplinkClass::Urgent)
    }

    fn promote_history_batch(
        &self,
        points: &[DataPoint],
        class: UplinkClass,
    ) -> GatewayResult<usize> {
        if points.is_empty() || class.is_history_only() {
            return Ok(0);
        }
        let mut guard = self.conn.lock();
        let conn = &mut *guard;
        let tx = conn
            .transaction()
            .map_err(|e| GatewayError::Queue(format!("promote history begin failed: {e}")))?;
        let mut promoted = 0usize;
        {
            let mut stmt = tx
                .prepare_cached(
                    "UPDATE data_queue SET uplink_class = ?1, history_only = 0, delivered = 0 \
                     WHERE point_id = ?2 AND timestamp = ?3 AND uplink_class = 'history_only'",
                )
                .map_err(|e| GatewayError::Queue(format!("promote history prepare failed: {e}")))?;
            for dp in points {
                let n = stmt
                    .execute(rusqlite::params![
                        class.as_str(),
                        &dp.point_id,
                        dp.timestamp
                    ])
                    .map_err(|e| GatewayError::Queue(format!("promote history failed: {e}")))?;
                promoted += n;
            }
        }
        tx.commit()
            .map_err(|e| GatewayError::Queue(format!("promote history commit failed: {e}")))?;
        if promoted > 0 {
            self.depth.fetch_add(promoted as i64, Ordering::Relaxed);
            update_queue_depth_metric(&self.depth, &self.metrics);
        }
        Ok(promoted)
    }

    fn dequeue_batch(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>> {
        let mut guard = self.conn.lock();
        let items = Self::dequeue_batch(&mut guard, limit)?;
        if !items.is_empty() {
            self.in_flight
                .fetch_add(items.len() as i64, Ordering::Relaxed);
            update_in_flight_metric(&self.in_flight, &self.metrics);
        }
        Ok(items)
    }

    fn dequeue_urgent_batch(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>> {
        let mut guard = self.conn.lock();
        let items = Self::dequeue_urgent_batch(&mut guard, limit)?;
        if !items.is_empty() {
            self.in_flight
                .fetch_add(items.len() as i64, Ordering::Relaxed);
            update_in_flight_metric(&self.in_flight, &self.metrics);
        }
        Ok(items)
    }

    fn dequeue_snapshot_batch(&self, limit: usize, cutoff: i64) -> GatewayResult<Vec<QueuedItem>> {
        let mut guard = self.conn.lock();
        let items = Self::dequeue_snapshot_batch(&mut guard, limit, cutoff)?;
        if !items.is_empty() {
            self.in_flight
                .fetch_add(items.len() as i64, Ordering::Relaxed);
            update_in_flight_metric(&self.in_flight, &self.metrics);
        }
        Ok(items)
    }

    fn collapse_snapshot(&self) -> GatewayResult<SnapshotCollapse> {
        let mut guard = self.conn.lock();
        let (superseded, cutoff) = Self::supersede_snapshot(&mut guard)?;
        // 被折叠的行由「未送达」跃迁为「已送达」：depth 语义是 delivered=0 的行数，
        // 必须同步扣减，否则队列深度虚高（健康判据与反压阈值失真）。
        if superseded > 0 {
            Self::saturating_dec(&self.depth, superseded as i64);
            self.metrics.add_queue_snapshot_superseded(superseded);
            update_queue_depth_metric(&self.depth, &self.metrics);
        }
        Ok(SnapshotCollapse { superseded, cutoff })
    }

    fn ack_batch(&self, ids: &[i64]) -> GatewayResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut guard = self.conn.lock();
        match Self::ack_batch(&mut guard, ids) {
            // A1：按**实际状态跃迁行数**扣减，不再按 ids.len() 扣减。
            // 旧实现按 ids.len() 扣 → 重复 ack（publish 通道 + outbox replay 通道
            // 两条独立 ack 路径可能对同一批 row id 各 ack 一次）或 ids 含已被
            // retention/容量淘汰删除的行时，内存计数被多扣 → depth 漂移
            // （队列深度虚低、健康判据与反压阈值失真，且无任何告警）。
            Ok(outcome) => {
                Self::saturating_dec(&self.depth, outcome.delivered);
                Self::saturating_dec(&self.in_flight, outcome.released);
                update_queue_depth_metric(&self.depth, &self.metrics);
                update_in_flight_metric(&self.in_flight, &self.metrics);
                Ok(())
            }
            Err(e) => {
                tracing::warn!("ack batch failed, releasing in_flight: {}", e);
                // r15-Q4 (fix): 按**实际复位行数**扣减计数；失败则保留计数
                // （DB 里那些行仍是 in_flight=1，扣了就是低估）。
                match Self::release_in_flight(&mut guard, ids) {
                    Ok(released) => {
                        Self::saturating_dec(&self.in_flight, released as i64);
                    }
                    Err(release_err) => {
                        tracing::error!(
                            "release_in_flight after ack failure FAILED: {} — in_flight counter kept at {}; \
                             the affected rows stay in_flight=1 in the DB and will be recovered by the stale sweep",
                            release_err,
                            self.in_flight.load(Ordering::Relaxed)
                        );
                    }
                }
                update_in_flight_metric(&self.in_flight, &self.metrics);
                Err(GatewayError::Queue(format!("ack batch failed: {}", e)))
            }
        }
    }

    fn release_in_flight(&self, ids: &[i64]) -> GatewayResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut guard = self.conn.lock();
        // r15-Q4 (fix): 按实际复位行数扣减；失败上抛，调用方能感知。
        let released = Self::release_in_flight(&mut guard, ids)?;
        Self::saturating_dec(&self.in_flight, released as i64);
        update_in_flight_metric(&self.in_flight, &self.metrics);
        Ok(())
    }

    fn cleanup_stale_in_flight(&self, cutoff_ts: i64) -> GatewayResult<usize> {
        let mut guard = self.conn.lock();
        let released = self.cleanup_stale_in_flight_locked(&mut guard, cutoff_ts);
        if released > 0 {
            update_in_flight_metric(&self.in_flight, &self.metrics);
        }
        Ok(released)
    }

    fn len(&self) -> usize {
        self.depth.load(Ordering::Relaxed).max(0) as usize
    }

    fn total_len(&self) -> usize {
        self.rows_total.load(Ordering::Relaxed).max(0) as usize
    }

    fn in_flight_count(&self) -> i64 {
        self.in_flight.load(Ordering::Relaxed).max(0)
    }

    fn evicted_stats(&self) -> (i64, i64) {
        let total = self.evicted_total.load(Ordering::Relaxed).max(0);
        let undelivered = self
            .evicted_undelivered_total
            .load(Ordering::Relaxed)
            .max(0);
        (total, undelivered)
    }

    fn history_query(
        &self,
        point_id: &str,
        start: i64,
        end: i64,
        limit: usize,
    ) -> GatewayResult<Vec<QueuedItem>> {
        // 优先从只读池取连接，池空则降级到写连接。
        // 查询失败必须上抛：历史上用 unwrap_or_default 会把 DB 错误伪装成"无数据"，
        // 导致 /api/history 返回空数组而非报错，运维无法区分"没有数据"与"查询失败"。
        if let Some(rc) = self.read_pool.get() {
            let result = query_raw_rows(&rc, point_id, start, end, limit);
            self.read_pool.release(rc);
            Ok(result?)
        } else {
            let guard = self.conn.lock();
            Ok(query_raw_rows(&guard, point_id, start, end, limit)?)
        }
    }

    fn history_query_ex(
        &self,
        point_id: &str,
        start: i64,
        end: i64,
        limit: usize,
        bucket_secs: Option<u32>,
    ) -> GatewayResult<HistoryQueryResult> {
        // P2-1：带降采样与分页元信息的历史查询。与 history_query 同样优先走
        // 只读池；错误必须上抛（不能把 DB 故障伪装成"没有数据"）。
        let now = DataPoint::now();
        if let Some(rc) = self.read_pool.get() {
            let result = query_history_ex(&rc, point_id, start, end, limit, bucket_secs, now);
            self.read_pool.release(rc);
            Ok(result?)
        } else {
            let guard = self.conn.lock();
            Ok(query_history_ex(
                &guard,
                point_id,
                start,
                end,
                limit,
                bucket_secs,
                now,
            )?)
        }
    }

    fn collect_trend(
        &self,
        start: i64,
        end: i64,
        bucket_ms: i64,
    ) -> GatewayResult<Vec<super::super::TrendBucket>> {
        let run = |conn: &Connection| query_collect_trend(conn, start, end, bucket_ms);
        let res = if let Some(rc) = self.read_pool.get() {
            let out = run(&rc);
            self.read_pool.release(rc);
            out
        } else {
            let guard = self.conn.lock();
            run(&guard)
        };
        res.map_err(|e| GatewayError::Queue(format!("collect_trend query failed: {}", e)))
    }

    fn maintenance(&self) -> GatewayResult<()> {
        self.maintenance_impl()
    }

    fn needs_maintenance(&self) -> bool {
        true
    }

    fn set_storage_retention_days(&self, days: Option<u32>) {
        self.set_storage_retention_policy(days, days);
    }

    fn set_storage_retention_policy(&self, raw_days: Option<u32>, aggregated_days: Option<u32>) {
        let prev_raw = *self.storage_raw_retention_days.lock();
        let prev_agg = *self.storage_aggregated_retention_days.lock();
        if prev_raw != raw_days || prev_agg != aggregated_days {
            *self.storage_raw_retention_days.lock() = raw_days;
            *self.storage_aggregated_retention_days.lock() = aggregated_days;
            self.retention_policy_dirty.store(true, Ordering::Relaxed);
            tracing::info!(
                "storage retention policy updated: raw {:?} -> {:?}, aggregated {:?} -> {:?}",
                prev_raw,
                raw_days,
                prev_agg,
                aggregated_days
            );
        }
    }

    fn set_storage_max_aggregated_rows(&self, rows: i64) {
        let prev = *self.storage_max_aggregated_rows.lock();
        if prev != rows {
            *self.storage_max_aggregated_rows.lock() = rows;
            self.retention_policy_dirty.store(true, Ordering::Relaxed);
            tracing::info!("storage max aggregated rows updated: {} -> {}", prev, rows);
        }
    }

    fn oldest_data_timestamp(&self) -> Option<i64> {
        // 原始表与聚合表都要看：超过 24h 的原始行会被压成分钟桶搬进聚合表，
        // 只看 data_queue 会把已保留的长历史误判为"没有历史"。
        // 失败时降级为 None（用量按 0 计），不能因统计失败而阻断接口。
        let sql = "SELECT MIN(t) FROM (SELECT MIN(timestamp) AS t FROM data_queue \
                   UNION ALL SELECT MIN(window_start) AS t FROM data_queue_aggregated)";
        let run = |conn: &Connection| -> rusqlite::Result<Option<i64>> {
            conn.query_row(sql, [], |r| r.get::<_, Option<i64>>(0))
        };
        let res = if let Some(rc) = self.read_pool.get() {
            let out = run(&rc);
            self.read_pool.release(rc);
            out
        } else {
            let guard = self.conn.lock();
            run(&guard)
        };
        match res {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("oldest_data_timestamp query failed: {}", e);
                None
            }
        }
    }

    fn stored_counts(&self, start: i64, end: i64) -> GatewayResult<HashMap<String, i64>> {
        // 原始表按行计数；聚合表按 sample_count 还原成原始样本数。
        //
        // 两段必须按**聚合表水位**切分：水位之后的原始行尚未压桶，只存在于原始表；
        // 水位之前的行已压成分钟桶写进 `data_queue_aggregated`，但**原始行本身不会被
        // 聚合删除**（只由 retention 按保留天数清理），同一批样本因此同时存在于两张
        // 表。旧实现在整个窗口上把两者相加，`period=week/month` 时水位之前的样本被
        // 重复计一遍，落库量虚增约 2 倍。
        //
        // 切分点**不能**用 `now - 24h`：`aggregate_minute_windows` 的实际覆盖范围由
        // 聚合表水位决定（从「水位 - 1 分钟」起、到对齐分钟边界的 `now - 24h` 止），
        // 上次聚合之后新跨过 24h 的原始行既不满足原始段（`timestamp < now - 24h`）、
        // 聚合表里也还没有对应桶 → 两段都不计，落库量静默漏计；聚合维护停摆/失败时
        // 缺口会扩大到全部 24h 前数据。故取 `MAX(window_start) + 桶宽` 作切分点
        // （分钟桶 +1 分钟、小时桶 +1 小时），并**钳制到对齐分钟边界的聚合覆盖上界**
        // （完整分钟桶满足 `window_start + MINUTE_MS <= horizon`）：若水位来自旧版写入的
        // 残缺边界桶，`watermark + 桶宽` 会越过 24h 边界，导致 `[horizon, split)` 的原始行
        // 既不在聚合桶里也不被原始段统计；钳制后该桶交给原始段，不漏计也不重复。
        // 聚合表为空（无水位）时整窗走原始表。
        const SQL: &str = "SELECT point_id, SUM(n) FROM (\
             SELECT point_id, COUNT(*) AS n FROM data_queue \
               WHERE timestamp >= ?3 AND timestamp BETWEEN ?1 AND ?2 GROUP BY point_id \
             UNION ALL \
             SELECT point_id, SUM(sample_count) AS n FROM data_queue_aggregated \
               WHERE window_start >= ?1 AND window_start < ?4 GROUP BY point_id\
           ) GROUP BY point_id";
        let run = |conn: &Connection| -> rusqlite::Result<HashMap<String, i64>> {
            // 水位需带桶粒度：小时桶（>7d）的覆盖宽度是 1 小时，不能按 1 分钟切分，
            // 否则小时桶与其覆盖区间内的原始行会被重复统计。
            let watermark: Option<(i64, i64)> = conn
                .query_row(
                    "SELECT window_start, granularity_secs FROM data_queue_aggregated \
                     ORDER BY window_start DESC LIMIT 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let coverage_cap = aligned_horizon(end.saturating_sub(AGG_HORIZON_MS));
            let split = watermark
                .map(|(w, g)| w.saturating_add(g.saturating_mul(1000)).min(coverage_cap))
                .unwrap_or(i64::MIN);
            let recent_start = start.max(split);
            let older_end = end.min(split);
            let mut stmt = conn.prepare(SQL)?;
            let rows = stmt.query_map([start, end, recent_start, older_end], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?;
            let mut out = HashMap::new();
            for row in rows {
                let (point_id, n) = row?;
                out.insert(point_id, n);
            }
            Ok(out)
        };
        let res = if let Some(rc) = self.read_pool.get() {
            let out = run(&rc);
            self.read_pool.release(rc);
            out
        } else {
            let guard = self.conn.lock();
            run(&guard)
        };
        res.map_err(|e| GatewayError::Queue(format!("stored_counts query failed: {}", e)))
    }

    fn name(&self) -> &str {
        "sqlite"
    }

    fn unsent_overflow(&self) -> bool {
        // 标志在入队时会置位，但 ACK / dequeue / 快照折叠也会改变未送达比例。
        // 读取时按 O(1) 计数器重新求值，避免首批数据已送达后仍沿用旧的 true，
        // 把后续所有采集永久困在 fallback（新数据不再写库，也就再无机会清除旧标志）。
        let total = self.rows_total.load(Ordering::Relaxed);
        self.refresh_unsent_overflow(total, self.unsent_estimate());
        self.unsent_overflow.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod saturating_dec_tests;

/// DD-52：实际落库样本数统计（原始表 + 聚合表 sample_count）。
#[cfg(test)]
mod stored_counts_tests;

/// v2.0 配额用量口径：`oldest_data_timestamp` 必须同时看原始表与聚合表。
///
/// 超过 24h 的原始行会被压成分钟桶写入 `data_queue_aggregated`；只看原始表会
/// 把"已保留的长历史"误判为"没有历史"，导致存储天数用量被低估。
#[cfg(test)]
mod oldest_ts_tests;

/// 方案 A 回归：容量淘汰必须「滞回 + 限流」——超限后一次削到上限的 90%，
/// 且 1s 内的后续入队不再重复 trim（否则每批入队都占写锁，饿死 dequeue/ack）。
///
/// 需要真实 `SqliteStorage`（私有字段 `last_trim_ms` / `rows_total` / `depth`
/// 只有本模块可见），故放在这里而不是 limit.rs 的测试模块。
#[cfg(test)]
mod trim_throttle_tests;
