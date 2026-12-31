//! 队列容量策略（内核侧）
//!
//! 定义队列深度与 in_flight 的理论上限、**队列健康判定的唯一口径**
//! （[`queue_health`]），以及队列指标更新辅助。
//! 具体存储后端的批量读写 / 淘汰 SQL 见 `crate::queue::storage::sqlite::limit`。
//!
//! P0-1 修复：此前 `/health/ready`（status.rs）、`/api/health/report`（status.rs）
//! 与 `/api/watchdog/services`（watchdog.rs）各自硬编码阈值（100000 / 10000），
//! 且只有其中一处感知「有没有北向消费者」，同一队列长度会同时给出
//! 「ok / critical / Restarting」三种互斥结论。现统一收敛到本模块的
//! [`queue_health`]：阈值只在这里定义，三处调用点全部改为调用该函数。

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use crate::engine::metrics::Metrics;

/// 更新队列深度指标
pub(crate) fn update_queue_depth_metric(depth: &AtomicI64, metrics: &Arc<Metrics>) {
    let len = depth.load(Ordering::Relaxed).max(0);
    metrics.set_queue_depth(len);
}

/// S-5: 更新 in-flight 指标（dequeued but not yet acked）
pub(crate) fn update_in_flight_metric(in_flight: &AtomicI64, metrics: &Arc<Metrics>) {
    let n = in_flight.load(Ordering::Relaxed).max(0);
    metrics.set_in_flight(n);
}

/// 队列行数上限的**默认值**：超过时由存储后端的淘汰逻辑删除最旧的
/// **不在途**记录。实际取值来自配置项 `queue.max_rows`，见 [`QueueConfig`]。
///
/// [`QueueConfig`]: crate::config::QueueConfig
pub const DEFAULT_MAX_QUEUE_ROWS: i64 = DEFAULT_MAX_QUEUE_ROWS_VALUE;

const DEFAULT_MAX_QUEUE_ROWS_VALUE: i64 = 1_000_000;

/// 可配置行数上限的合法区间（含端点）。
///
/// - 下界 20 万：容量压力线 = 上限 × 90% = 18 万，仍高于背压线 10 万，
///   `正常 → 积压 → 背压 → 容量压力` 的四级判定不会被压扁；
/// - 上界 5000 万：单行原始点约 200B，再高已超出单机 eMMC 的合理预算，
///   且会先撞上磁盘水位联动，配置失去意义。
pub const MIN_QUEUE_ROWS: i64 = 200_000;
pub const MAX_QUEUE_ROWS: i64 = 50_000_000;

/// 校验配置的队列行数上限是否自洽（范围 + 与既有水位阈值的顺序）。
///
/// 与「容量自适应 / 水位联动」的分工：那套逻辑管的是**聚合表**
/// （按磁盘 2% 份额自适应，见 `storage::sqlite::retention`），聚合表是可由
/// 原始队列重建的派生数据；本函数只约束**原始队列**这一事实源自身的上限，
/// 不联动聚合上限，避免两个可变量互相钳制成死锁配置。
pub fn max_rows_errors(max_rows: i64) -> Vec<String> {
    let mut errors = Vec::new();
    if !(MIN_QUEUE_ROWS..=MAX_QUEUE_ROWS).contains(&max_rows) {
        errors.push(format!(
            "queue.max_rows 必须在 {MIN_QUEUE_ROWS}..={MAX_QUEUE_ROWS} 之间，当前 {max_rows}"
        ));
        return errors;
    }
    let pressure = capacity_pressure_rows(max_rows);
    if pressure <= BACKPRESSURE_ROWS {
        errors.push(format!(
            "queue.max_rows={max_rows} 过低：容量压力线 {pressure} 必须高于背压线 \
             {BACKPRESSURE_ROWS}，否则四级水位判定失序"
        ));
    }
    errors
}

/// 降采样聚合表（`data_queue_aggregated`）默认行数上限。
///
/// 时间维（固定保留 30 天）之外的第二重保护：点位很多时分钟桶仍是
/// 库里最大的表，且「保留 30 天」在 10k 点位量级下可以是数亿行。超过此上限后
/// 由 retention 按 `window_start` 从旧到新分批淘汰，避免磁盘被历史桶写满。
pub const MAX_AGGREGATED_ROWS: i64 = 5_000_000;
/// 聚合表行数上限的可配置范围（默认 500 万行，允许按磁盘与查询负载调整）。
pub const MIN_CONFIGURED_AGGREGATED_ROWS: i64 = 200_000;
pub const MAX_CONFIGURED_AGGREGATED_ROWS: i64 = 20_000_000;

/// 校验 `queue.max_aggregated_rows` 的合法范围。
pub fn max_aggregated_rows_errors(max_aggregated_rows: i64) -> Vec<String> {
    if (MIN_CONFIGURED_AGGREGATED_ROWS..=MAX_CONFIGURED_AGGREGATED_ROWS)
        .contains(&max_aggregated_rows)
    {
        Vec::new()
    } else {
        vec![format!(
            "queue.max_aggregated_rows 必须在 {MIN_CONFIGURED_AGGREGATED_ROWS}..={MAX_CONFIGURED_AGGREGATED_ROWS} 之间，当前 {max_aggregated_rows}"
        )]
    }
}

/// 聚合分层：分钟桶保留天数（更早的聚合桶压成小时桶）。
///
/// 聚合表只写入 24h 之前的原始数据；24h~7d 保留分钟桶，超过 7d 的桶
/// 由维护任务压成小时桶继续保留到 `aggregated_retention_days`。
pub const AGGREGATED_MINUTE_TIER_DAYS: u32 = 7;

/// 积压预警阈值：达到即产生 warning 级告警（无论有没有北向消费者）
pub const BACKLOG_WARN_ROWS: i64 = 10_000;

/// 背压阈值：达到即视为上行通道故障（**仅在有北向消费者时**才作为故障，
/// 无消费者时队列只增不减属于预期形态，见 [`queue_health`]）
pub const BACKPRESSURE_ROWS: i64 = 100_000;

/// 容量压力阈值（行数）：硬上限的 90%（默认 100 万 → 90 万行）。
/// 达到即开始淘汰最旧数据，属于必须介入的严重态（与有没有北向消费者无关——
/// 磁盘要被写满了）
pub const fn capacity_pressure_rows(max_rows: i64) -> i64 {
    max_rows / 10 * 9
}

/// 队列健康等级（由宽松到严格）
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum QueueHealth {
    /// 正常
    Ok,
    /// 存量偏多（预警）：有消费者 = 上行欠佳；无消费者 = 本地历史库的正常存量
    Backlog,
    /// 背压：有消费者且积压超过 [`BACKPRESSURE_ROWS`]，上行通道不可达/处理不足
    Backpressure,
    /// 容量压力：总行数逼近配置的硬上限（`queue.max_rows`），存储层开始淘汰最旧数据
    CapacityPressure,
}

impl QueueHealth {
    /// 健康组件标签（`/health/ready` 的 components 值）
    pub fn label(self) -> &'static str {
        match self {
            QueueHealth::Ok => "ok",
            QueueHealth::Backlog => "ok",
            QueueHealth::Backpressure => "backpressure",
            QueueHealth::CapacityPressure => "capacity_pressure",
        }
    }

    /// 是否属于必须介入的严重态（告警计数 / Critical 事件）
    pub fn is_critical(self) -> bool {
        matches!(
            self,
            QueueHealth::Backpressure | QueueHealth::CapacityPressure
        )
    }

    /// 就绪判定：只有严重态才让 `/health/ready` 降级。
    /// 预警态（Backlog）不影响就绪——直连调试场景下队列兼作本地历史库，
    /// 存量增长是预期行为，不应让每个页面轮询都刷 503。
    pub fn is_ready(self) -> bool {
        !self.is_critical()
    }
}

/// **队列健康判定的唯一口径**（P0-1）
///
/// - `max_rows`：当前生效的队列表行数硬上限（配置项 `queue.max_rows`）。
///   必须由调用方**运行期按当前配置求值**，不要用启动期快照——改配置后
///   水位判定应立即跟着走。
/// - `queue_len`：`DataQueue::len()` 的返回值，即**待投递**行数
///   （`delivered=0` 且非 `history_only`，含在途行）。它随 ack 递减，是最贴近
///   "待上传积压"的口径；已送达 / 仅本地历史行不计入，避免启用 MQTT 后旧历史
///   被误判为背压。
/// - `total_rows`（仅 [`queue_health_with_total`]）：队列表总行数（含已送达待回收
///   与仅本地历史行），对应 `queue.max_rows` 硬上限的实际占用。
/// - `has_north_consumer`：是否存在会 ack 队列的北向消费者（MQTT publish 循环）。
///   该值必须由调用方**运行期求值**（消费者可随时启停），不要用启动期快照。
///
/// 判定顺序：
/// 1. 容量水位逼近硬上限 → [`QueueHealth::CapacityPressure`]：
///    有消费者时看待投递积压 `pending_len`（已送达行会按容量上限自动 FIFO 回收，
///    不得因为 30 天保留期内的已送达行让健康判定永久降级）；无消费者时看
///    `total_rows`（本地历史存量同样占用磁盘/行数额度）。
/// 2. 有消费者且待投递积压 ≥ [`BACKPRESSURE_ROWS`] → [`QueueHealth::Backpressure`]
/// 3. 待投递积压（或无消费者时的本地历史存量）≥ [`BACKLOG_WARN_ROWS`] → [`QueueHealth::Backlog`]
/// 4. 其余 → [`QueueHealth::Ok`]
///
/// 兼容旧调用：`queue_len` 同时作为 `total_rows`（用于大多数单测/旧口径）。
pub fn queue_health(queue_len: i64, max_rows: i64, has_north_consumer: bool) -> QueueHealth {
    queue_health_with_total(queue_len, queue_len, max_rows, has_north_consumer)
}

/// 区分「待投递积压」与「队列表总行数」的队列健康判定（生产路径唯一口径）。
///
/// - `has_north_consumer = true`：容量压力/背压只看 `pending_len`；`total_rows`
///   中的已送达行由容量上限 FIFO 回收并经 `evicted_*` 指标告警，不能触发 503。
/// - `has_north_consumer = false`：无消费者时待投递恒为 0，用 `total_rows` 反映
///   本地历史存量，逼近 `max_rows` 时仍判容量压力、≥ 预警线判 Backlog。
pub fn queue_health_with_total(
    pending_len: i64,
    total_rows: i64,
    max_rows: i64,
    has_north_consumer: bool,
) -> QueueHealth {
    let capacity_basis = if has_north_consumer {
        pending_len
    } else {
        total_rows
    };
    if capacity_basis >= capacity_pressure_rows(max_rows) {
        QueueHealth::CapacityPressure
    } else if has_north_consumer && pending_len >= BACKPRESSURE_ROWS {
        QueueHealth::Backpressure
    } else if pending_len >= BACKLOG_WARN_ROWS
        || (!has_north_consumer && total_rows >= BACKLOG_WARN_ROWS)
    {
        QueueHealth::Backlog
    } else {
        QueueHealth::Ok
    }
}

/// A2: in_flight 硬上限。broker 长时间不 ACK 时 in_flight 会持续累积；
/// enforce_queue_limit 只删 in_flight=0 的旧记录，无法回收 in_flight=1 的行，
/// 导致 queue depth 持续超过 MAX_QUEUE_ROWS 但 DELETE 无效，limit 失效。
/// 加硬上限后，Dequeue 在 in_flight 超过此值时直接拒绝取出，反压上游采集。
pub(super) const MAX_IN_FLIGHT: i64 = 100_000;
