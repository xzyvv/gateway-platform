//! 存储 SPI：抽象队列存储后端
//!
//! - `QueueStorage` trait 定义队列存储的统一接口
//! - `SqliteStorage`: 生产环境 SQLite WAL 后端（现有实现封装）
//! - `MemoryStorage`: 纯内存后端（测试 / 轻量场景，无持久化）
//!
//! 所有方法保证线程安全，调用方通过 `spawn_blocking` 调用以避免阻塞 tokio worker。
//! depth / in_flight 计数器由实现方内部维护，通过 `len()` / `in_flight_count()` 读取。

mod memory;
mod sqlite;

pub use memory::MemoryStorage;
pub use sqlite::SqliteStorage;
pub(crate) use sqlite::{
    adaptive_aggregated_disk_cap, adaptive_aggregated_row_cap,
    adaptive_aggregated_row_cap_with_limit,
};

use std::collections::HashMap;

use crate::engine::error::GatewayResult;
use crate::engine::model::DataPoint;

use crate::queue::core::{ClassifiedPoint, QueuedItem, UplinkClass};

pub use crate::engine::history::{HistoryQueryResult, HistorySample, TrendBucket};

impl HistorySample {
    /// 原始行 → 样本：`sample_count=1`，无桶统计（min/max 为 None）。
    pub(crate) fn from_raw(item: QueuedItem) -> Self {
        Self {
            timestamp: item.timestamp,
            value: item.value,
            min_value: None,
            max_value: None,
            sample_count: 1,
            quality: item.quality,
            raw_value: Some(item.raw_value),
            raw_type: Some(item.raw_type),
        }
    }
}

/// 快照折叠结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SnapshotCollapse {
    /// 本周期被折叠（标记已送达但不上行）的行数。
    pub superseded: usize,
    /// 本周期出队上界：只发送 `id <= cutoff` 的行；`i64::MAX` 表示不限制。
    ///
    /// 折叠时取当时表内 `MAX(id)`，把「本周期」的数据边界钉死——排空期间新到的
    /// 样本（id 更大）留到下个周期，避免同一点位在一个周期内被上行两次。
    pub cutoff: i64,
}

impl SnapshotCollapse {
    /// 不折叠、不限制上界（内存后端不支持折叠，退化为逐样本）。
    ///
    /// 注意：SQLite 后端折叠失败时**不走这里**——上报循环会跳过该周期，
    /// 避免退化为 `i64::MAX` 后同一点位一个周期内被上行两次。
    pub fn unrestricted() -> Self {
        Self {
            superseded: 0,
            cutoff: i64::MAX,
        }
    }
}

/// 队列存储后端 trait
///
/// 实现方负责内部同步（Mutex / 原子操作），调用方无需额外加锁。
pub trait QueueStorage: Send + Sync {
    /// 批量入队（待投递：存在北向消费者时使用，断网恢复后会被补传）
    ///
    /// 内部包含 stale in_flight 清理 + 队列深度限制（enforce_queue_limit）。
    /// 返回入队数量。
    fn enqueue_batch(&self, points: &[DataPoint]) -> GatewayResult<usize>;

    /// 批量入队为「仅本地历史」记录（无北向消费者时使用）。
    ///
    /// 与 [`QueueStorage::enqueue_batch`] 的唯一区别：行标记 `history_only=1`
    /// 且同步 `delivered=1`，保留历史查询与容量/时间清理语义，但永远不会被
    /// `dequeue_batch` / `dequeue_snapshot_batch` 选中——后续启用 MQTT 也不会把
    /// 启用前的历史补传。**无默认实现**：任何包装/新增后端都必须显式实现或转发，
    /// 禁止静默退化为普通待投递入队。
    fn enqueue_history_batch(&self, points: &[DataPoint]) -> GatewayResult<usize>;

    /// 批量入队为「紧急上行」记录（变化立即上报；入队即唤醒 MQTT 发布循环）。
    ///
    /// 无默认实现：新增/包装后端必须显式实现，禁止静默退化为周期入队。
    fn enqueue_urgent_batch(&self, points: &[DataPoint]) -> GatewayResult<usize>;

    /// 按分类混合入队（保留输入顺序，返回实际插入行数）。
    ///
    /// 默认实现按分类分组调用三个专用入口；后端可覆写为单事务插入。
    fn enqueue_classified_batch(&self, points: &[ClassifiedPoint]) -> GatewayResult<usize> {
        let mut total = 0usize;
        let mut periodic = Vec::new();
        let mut history = Vec::new();
        let mut urgent = Vec::new();
        for cp in points {
            match cp.uplink_class {
                UplinkClass::Periodic => periodic.push(cp.point.clone()),
                UplinkClass::HistoryOnly => history.push(cp.point.clone()),
                UplinkClass::Urgent => urgent.push(cp.point.clone()),
            }
        }
        if !periodic.is_empty() {
            total += self.enqueue_batch(&periodic)?;
        }
        if !history.is_empty() {
            total += self.enqueue_history_batch(&history)?;
        }
        if !urgent.is_empty() {
            total += self.enqueue_urgent_batch(&urgent)?;
        }
        Ok(total)
    }

    /// 把已落库的「仅本地历史」行原地升级为待上行行（`periodic` / `urgent`）。
    ///
    /// 用于最新快照 / 周期合并 / 心跳等延迟决策策略：原始样本入队时先按
    /// `history_only` 落历史，周期到点再升级同一行，不产生重复历史行。
    /// 返回实际升级行数。
    fn promote_history_batch(
        &self,
        _points: &[DataPoint],
        _class: UplinkClass,
    ) -> GatewayResult<usize> {
        Ok(0)
    }

    /// 批量出队（标记 in_flight），按 id 升序返回；包含周期与紧急两类待投递行。
    fn dequeue_batch(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>>;

    /// 仅出队「紧急上行」行（`uplink_class='urgent'`），用于立即上报唤醒路径。
    ///
    /// 默认实现退化为普通出队（测试桩/内存后端如未区分）。
    fn dequeue_urgent_batch(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>> {
        self.dequeue_batch(limit)
    }

    /// 快照出队：每个 `(device_id, point_id)` 只返回最新一行，且 `id <= cutoff`。
    ///
    /// 折叠（把更旧的行标记 delivered）由 [`QueueStorage::collapse_snapshot`] 每周期
    /// 执行一次，不随批次重复。`cutoff` 由折叠结果给出，用于固定本周期数据边界。
    /// 默认实现退化为普通出队（内存后端 / 测试桩没有折叠能力，`cutoff` 被忽略）。
    fn dequeue_snapshot_batch(&self, limit: usize, cutoff: i64) -> GatewayResult<Vec<QueuedItem>> {
        let _ = cutoff;
        self.dequeue_batch(limit)
    }

    /// 快照折叠：把「非最新」的未送达行标记为已送达（不上行）。
    ///
    /// 由上报循环每周期调用一次，返回折叠行数与本周期出队上界。
    /// 默认实现不折叠、不限制上界（即退化为逐样本上行）。
    fn collapse_snapshot(&self) -> GatewayResult<SnapshotCollapse> {
        Ok(SnapshotCollapse::unrestricted())
    }

    /// 确认已发送，删除记录。
    fn ack_batch(&self, ids: &[i64]) -> GatewayResult<()>;

    /// 释放 in_flight 标志（不删除），让数据可被重新 dequeue。
    fn release_in_flight(&self, ids: &[i64]) -> GatewayResult<()>;

    /// 清理超时 stale in_flight（cutoff_ts 之前的 in_flight=1 置为 0）。
    /// 返回释放数量。
    fn cleanup_stale_in_flight(&self, cutoff_ts: i64) -> GatewayResult<usize>;

    /// 当前**待投递**队列深度（`delivered=0` 且非 `history_only`，含 in_flight）。
    ///
    /// 仅本地历史行（`history_only=1`，插入即 `delivered=1`）不计入该值：
    /// 启用 MQTT 后旧历史不会伪装成待上传积压触发背压。
    fn len(&self) -> usize;

    /// 队列表总行数（含待投递、已送达待回收、仅本地历史行）。
    ///
    /// 用于无消费者场景的本地历史存量容量判定；有消费者时容量压力看 [`Self::len`]
    /// （已送达行由 `queue.max_rows` FIFO 自动回收，不应导致健康判定永久降级）。
    /// 默认退化同 [`Self::len`]。
    fn total_len(&self) -> usize {
        self.len()
    }

    /// 队列是否为空（默认按 len 判断；实现方可按语义覆写）。
    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 当前 in_flight 数量。
    fn in_flight_count(&self) -> i64;

    /// 累计因容量上限被物理删除的行数：(总行数, 其中未送达行数)。
    ///
    /// 单机网关没有异地副本，被淘汰的行**不可恢复**——这个累计值是
    /// "到底丢了多少数据"的唯一凭据，因此必须能对外暴露（告警 / 前端展示 / 指标），
    /// 不能只停留在日志里。
    ///
    /// 默认 (0, 0)：内存/测试后端不做容量淘汰。
    fn evicted_stats(&self) -> (i64, i64) {
        (0, 0)
    }

    /// 历史查询：按 point_id + 时间范围 [start, end] 查询，limit 裁剪。
    fn history_query(
        &self,
        point_id: &str,
        start: i64,
        end: i64,
        limit: usize,
    ) -> GatewayResult<Vec<QueuedItem>>;

    /// 历史查询（带时间桶降采样 + 分页元信息）。
    ///
    /// `bucket_secs`：桶宽（秒），`None` 或 0 表示不降采样（返回原始行）。
    /// 默认实现退化为原始行——不支持 SQL 时间桶聚合的后端（如 MemoryStorage）
    /// 直接复用 [`QueueStorage::history_query`]，此时 `total` 只能等于返回条数，
    /// 因此不会报告截断（内存后端本身有容量上限，无长期历史）。
    fn history_query_ex(
        &self,
        point_id: &str,
        start: i64,
        end: i64,
        limit: usize,
        _bucket_secs: Option<u32>,
    ) -> GatewayResult<HistoryQueryResult> {
        let items = self.history_query(point_id, start, end, limit)?;
        let total = items.len() as i64;
        let samples = items.into_iter().map(HistorySample::from_raw).collect();
        Ok(HistoryQueryResult::new(samples, total, "raw"))
    }

    /// 采集量趋势：按 `bucket_ms` 时间桶统计 `[start, end]` 内各质量样本数。
    ///
    /// 默认返回空表（内存后端无长期历史）；SQLite 后端按 `data_queue` 聚合。
    fn collect_trend(
        &self,
        _start: i64,
        _end: i64,
        _bucket_ms: i64,
    ) -> GatewayResult<Vec<TrendBucket>> {
        Ok(Vec::new())
    }

    /// 定期维护（retention cleanup + WAL checkpoint + aggregation + backup）。
    /// 对于不需要维护的后端（如 MemoryStorage），此方法为 no-op。
    fn maintenance(&self) -> GatewayResult<()>;

    /// 设置历史数据保留天数（None = 不限）。默认 30 天，供配置热重载与运维/测试调整。
    /// 默认 no-op：内存后端无持久化历史，无需按天截断；SQLite 后端覆写以生效。
    fn set_storage_retention_days(&self, _days: Option<u32>) {}

    /// 分别设置原始历史与聚合历史的保留天数（None = 不限）。
    ///
    /// 默认实现仅在两者一致时透传 `raw_days`，避免旧后端误把两个值混成一个。
    fn set_storage_retention_policy(&self, raw_days: Option<u32>, aggregated_days: Option<u32>) {
        if raw_days == aggregated_days {
            self.set_storage_retention_days(raw_days);
        }
    }

    /// 设置聚合表行数上限（在线生效）。默认 no-op：内存后端无持久化聚合历史。
    fn set_storage_max_aggregated_rows(&self, _rows: i64) {}

    /// v2.0：最旧一条持久化数据的时间戳（unix 毫秒）。
    ///
    /// 用于历史保留跨度统计：实际跨度 = now - oldest_ts（仅供观测/展示）。
    /// 原始表与聚合表都需纳入，
    /// 因为超过 24h 的原始行会被压成分钟桶写入聚合表。
    /// 默认 None：内存后端无持久化历史，返回 None 表示"跨度为 0"。
    fn oldest_data_timestamp(&self) -> Option<i64> {
        None
    }

    /// 按点位统计窗口内**实际落库**的样本数（`[start, end]`，unix 毫秒）。
    ///
    /// 供「数据压缩」页展示「采集成功量 → 实际存储量」的真实对比：
    /// 死区 / 变化上传等管线过滤发生在入库之前，这里的计数是过滤后的结果，
    /// 前端不得再用配置比例估算。
    ///
    /// 同时统计原始表与分钟聚合表（聚合表按 `sample_count` 还原原始样本数），
    /// 避免超过 24h 的长窗口只看到被压缩后的桶数。
    ///
    /// 默认空表：内存后端无长期历史，不提供该诊断口径。
    fn stored_counts(&self, _start: i64, _end: i64) -> GatewayResult<HashMap<String, i64>> {
        Ok(HashMap::new())
    }

    /// 是否需要定期维护。
    fn needs_maintenance(&self) -> bool;

    /// 存储后端名称（"sqlite" / "memory"），用于日志区分。
    fn name(&self) -> &str;

    /// #20-2026：未送达行超限诊断信号（仅用于日志/告警，不再驱动入队降级）。
    /// 默认 false（内存后端无此概念）。SQLite 后端在 `enforce_queue_limit`
    /// 检测到 unsent/total >= `UNSENT_OVERFLOW_RATIO` 时置 true。
    fn unsent_overflow(&self) -> bool {
        false
    }
}
