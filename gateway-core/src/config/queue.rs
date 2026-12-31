//! 队列容量配置（队列表行数硬上限 / 原始与聚合历史保留策略 / 容量预估）
//!
//! 该值决定存储层何时开始淘汰最旧数据，以及容量压力线的位置
//! （`capacity_pressure_rows` = 上限 × 90%）。背压线（10 万行）与积压线
//! （1 万行）是恒定阈值，不随本配置漂移——它们是「上行是否健康」的判据，
//! 而本配置是「磁盘还能放多少」的预算。
//!
//! 运行期语义：存储层在构造时取一次（决定淘汰线），健康判定每次请求现取
//! （`queue_health` 的 `max_rows` 入参），因此改配置后水位判定立即生效，
//! 淘汰线在重启后生效。

use serde::{Deserialize, Serialize};

use super::point::PointConfig;

/// 队列表行数硬上限默认值：100 万行（与配置化前的硬编码一致）。
///
/// 类型用 `usize` 而非 `i64`：行数不可能为负，且 `usize` 在 ts-rs 里映射为
/// TS `number`；若用 `i64` 会生成 `bigint`，前端 `JSON.stringify` 配置时会抛错。
pub fn default_max_rows() -> usize {
    crate::queue::DEFAULT_MAX_QUEUE_ROWS as usize
}

fn default_max_aggregated_rows() -> usize {
    crate::queue::MAX_AGGREGATED_ROWS as usize
}

/// 校验聚合表行数上限（config 层门面，避免 web handler 直接引用 queue 内部模块）。
pub fn max_aggregated_rows_errors(max_aggregated_rows: i64) -> Vec<String> {
    crate::queue::max_aggregated_rows_errors(max_aggregated_rows)
}

/// 原始历史默认保留天数（行业常用 7 天，高精度明细只留一周）。
pub const DEFAULT_RAW_RETENTION_DAYS: u32 = 7;
/// 聚合历史默认保留天数（与配置化前存储层硬编码的 30 天一致）。
pub const DEFAULT_AGGREGATED_RETENTION_DAYS: u32 = 30;
/// 保留天数允许范围（含端点）。
pub const MIN_RETENTION_DAYS: u32 = 1;
pub const MAX_RETENTION_DAYS: u32 = 3650;

/// 原始历史单行磁盘占用估算（与容量规划文档的 200B/行保守口径一致）。
pub const RAW_ROW_BYTES_ESTIMATE: u64 = 200;
/// 原始库 + 定时备份副本的磁盘倍数（完整文件复制，约等于原始库大小）。
pub const RAW_BACKUP_COPY_FACTOR: u64 = 2;
/// 数据分区总预算比例：与磁盘 75% 预警线一致，预留 25% 给系统与文件系统。
pub const DISK_USAGE_BUDGET_PCT: u64 = 75;
/// 原始库与备份之外的数据占用预留：WAL（≤100MB）+ journald（≤512MB）+ 聚合表余量。
pub const RAW_DISK_OTHER_OVERHEAD_BYTES: u64 = 700 * 1024 * 1024;

/// 队列容量分节。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct QueueConfig {
    /// 队列表行数硬上限：超过后按 FIFO 淘汰最旧的非在途记录
    #[serde(default = "default_max_rows")]
    pub max_rows: usize,

    /// 聚合历史表行数上限（默认 5,000,000；范围 200,000~20,000,000）
    #[serde(default = "default_max_aggregated_rows")]
    pub max_aggregated_rows: usize,

    /// 历史样本保留天数：超过后按时间清理原始表与聚合表。
    /// 兼容旧配置字段；新配置请分别使用 `raw_retention_days` / `aggregated_retention_days`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention_days: Option<u32>,

    /// 原始历史表（data_queue）保留天数（1~3650，默认 7）。
    /// 未配置时回退旧字段 `retention_days`，再回退默认 7。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_retention_days: Option<u32>,

    /// 聚合历史表（data_queue_aggregated）保留天数（1~3650，默认 30）。
    /// 未配置时回退旧字段 `retention_days`，再回退默认 30。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aggregated_retention_days: Option<u32>,
}

impl Default for QueueConfig {
    fn default() -> Self {
        Self {
            max_rows: default_max_rows(),
            max_aggregated_rows: default_max_aggregated_rows(),
            retention_days: None,
            raw_retention_days: Some(DEFAULT_RAW_RETENTION_DAYS),
            aggregated_retention_days: Some(DEFAULT_AGGREGATED_RETENTION_DAYS),
        }
    }
}

impl QueueConfig {
    /// 生效的原始历史保留天数：新字段优先，兼容旧字段，最后默认 7。
    pub fn effective_raw_retention_days(&self) -> u32 {
        self.raw_retention_days
            .or(self.retention_days)
            .unwrap_or(DEFAULT_RAW_RETENTION_DAYS)
    }

    /// 生效的聚合历史保留天数：新字段优先，兼容旧字段，最后默认 30。
    pub fn effective_aggregated_retention_days(&self) -> u32 {
        self.aggregated_retention_days
            .or(self.retention_days)
            .unwrap_or(DEFAULT_AGGREGATED_RETENTION_DAYS)
    }

    /// 语义校验：范围 + 与既有水位阈值的顺序（实现见
    /// [`crate::queue::max_rows_errors`]，阈值定义集中在队列内核）。
    pub fn semantic_errors(&self) -> Vec<String> {
        let mut errs = crate::queue::max_rows_errors(self.max_rows as i64);
        errs.extend(crate::queue::max_aggregated_rows_errors(
            self.max_aggregated_rows as i64,
        ));
        let raw = self.effective_raw_retention_days();
        if !(MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(&raw) {
            errs.push(format!(
                "queue.raw_retention_days 必须在 {}..={} 之间，当前 {}",
                MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, raw
            ));
        }
        let aggregated = self.effective_aggregated_retention_days();
        if !(MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(&aggregated) {
            errs.push(format!(
                "queue.aggregated_retention_days 必须在 {}..={} 之间，当前 {}",
                MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, aggregated
            ));
        }
        if let Some(legacy) = self.retention_days {
            if !(MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(&legacy) {
                errs.push(format!(
                    "queue.retention_days 必须在 {}..={} 之间，当前 {}",
                    MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, legacy
                ));
            }
        }
        errs
    }
}

/// 历史容量预估结果（健康报告与系统设置页展示）。
///
/// 口径与存储层保持一致：
/// - 原始历史行数上限 = `queue.max_rows`（含待补传行）；
/// - 原始保留天数 = `effective_raw_retention_days()`；
/// - 聚合表行数上限按磁盘容量的 2%、150B/行自适应（最小 20 万、最大 500 万）；
/// - 聚合表只保存超过 24h 的桶：24h~7d 分钟桶、>7d 小时桶，因此降采样查询覆盖约
///   `1 + 分钟桶天数 + 小时桶天数` 天（桶宽 <1h 时只能命中分钟桶）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryCapacityEstimate {
    /// 启用的点位数
    pub active_points: usize,
    /// 预计每天新增原始历史行数（按每个点位自己的采集周期累加）
    pub daily_raw_rows: u64,
    /// 预计每天新增聚合行数（采集周期小于 1 分钟时按每点位每分钟 1 行估算）
    pub daily_aggregated_rows: u64,
    /// 队列行数硬上限
    pub max_rows: usize,
    /// 容量压力线（90%）
    pub capacity_pressure_rows: u64,
    /// 生效的原始历史保留天数
    pub raw_retention_days: u32,
    /// 生效的聚合历史保留天数
    pub aggregated_retention_days: u32,
    /// 仅按行数上限计算的原始历史天数
    pub raw_days_by_rows: Option<f64>,
    /// 仅按容量压力线（90%）计算的原始历史天数
    pub raw_pressure_days: Option<f64>,
    /// 实际可存原始历史天数（受行数上限、保留天数与磁盘预算共同限制）
    pub estimated_raw_days: Option<f64>,
    /// 原始历史限制来源：`max_rows` / `raw_retention_days` / `disk` / `no_points`
    pub raw_limited_by: String,
    /// 按当前保留天数保存原始历史需要的行数
    pub rows_for_raw_retention: u64,
    /// 按当前保留天数保存原始历史建议的 max_rows 下限
    pub max_rows_for_raw_retention: u64,
    /// 原始历史单行磁盘占用估算（字节）
    pub raw_bytes_per_row: u64,
    /// 原始库按当前 max_rows 估算的磁盘占用（字节）
    pub raw_storage_bytes: u64,
    /// 原始库 + 备份副本按当前 max_rows 估算的磁盘占用（字节）
    pub raw_with_backup_bytes: u64,
    /// 数据库所在分区总容量（字节；0 表示探测失败）
    pub disk_total_bytes: u64,
    /// 数据分区总预算比例（%）
    pub disk_budget_pct: u64,
    /// 扣除其他数据占用后，可供原始库 + 备份使用的磁盘预算（字节）
    pub raw_disk_budget_bytes: u64,
    /// 当前磁盘预算下可承载的 max_rows 上限（受配置上限 5000 万行钳制）
    pub max_rows_by_disk: Option<u64>,
    /// 仅按磁盘预算可承载的原始历史天数
    pub raw_days_by_disk: Option<f64>,
    /// 当前 max_rows 的原始库 + 备份是否在磁盘预算内
    pub raw_disk_feasible: Option<bool>,
    /// 按当前保留天数所需的 max_rows 是否在磁盘预算内
    pub suggested_max_rows_fits_disk: Option<bool>,
    /// 聚合分层：每天的小时桶行数（超过 7 天的分钟桶压成小时桶）
    pub daily_hourly_rows: u64,
    /// 聚合分层：分钟桶保留天数（超过该天数的桶压成小时桶）
    pub aggregated_minute_tier_days: u32,
    /// 当前配置的聚合表行数上限（可配置，默认 5,000,000）
    pub max_aggregated_rows: usize,
    /// 当前磁盘容量下生效的聚合表行数上限（受磁盘 2% 预算与配置上限共同限制）
    pub aggregated_cap_rows: i64,
    /// 仅按磁盘 2% 预算计算的最大聚合行数（用于配置上限预览）
    pub aggregated_disk_cap_rows: i64,
    /// 实际 data_queue.db 文件大小（字节；含原始表与聚合表；None = 探测失败）
    pub actual_db_bytes: Option<u64>,
    /// 实际备份副本大小（字节；None = 未生成/探测失败）
    pub actual_backup_bytes: Option<u64>,
    /// 实际数据库 + 备份合计（字节；None = 探测失败）
    pub actual_total_bytes: Option<u64>,
    /// 仅按聚合表行数上限计算的分钟桶天数（不考虑小时桶分层）
    pub aggregated_days_by_cap: Option<f64>,
    /// 聚合表实际可保留的分钟桶天数（24h~7d 区间）
    pub estimated_aggregated_minute_days: Option<f64>,
    /// 聚合表实际可保留的小时桶天数（>7d 区间）
    pub estimated_aggregated_hourly_days: Option<f64>,
    /// 聚合表实际可保留的桶天数合计（分钟桶 + 小时桶，受行数上限与
    /// `aggregated_retention_days - 1` 共同限制）
    pub estimated_aggregated_days: Option<f64>,
    /// 降采样查询可覆盖天数（最近 24h 原始 + 聚合桶）
    pub estimated_aggregated_coverage_days: Option<f64>,
    /// 聚合历史最多可保留天数（受聚合表行数上限与配置上限 3650 天共同限制）
    pub max_aggregated_retention_days: Option<u32>,
    /// 仅按聚合表行数上限可支撑的降采样最大覆盖天数（未受配置上限 3650 天截断）
    pub aggregated_capacity_max_days: Option<f64>,
    /// 原始精度查询可覆盖天数（无降采样时直接读原始表）
    pub raw_precision_coverage_days: Option<f64>,
    /// 降采样查询可覆盖天数（`bucket_secs >= 60` 时旧段只读聚合表）
    pub bucketed_query_coverage_days: Option<f64>,
    /// 待补传未送达行不按原始保留期清理（长期断网可能提前占满 max_rows）
    pub pending_rows_bypass_retention: bool,
    /// 运行时存储层实际生效的 max_rows（None = 未提供，如测试 mock）
    pub max_rows_runtime: Option<usize>,
    /// 配置 max_rows 与运行时生效值不同，需重启网关后生效
    pub max_rows_restart_required: bool,
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// 按当前配置、启用点位和磁盘容量估算历史可存天数。
pub fn estimate_history_capacity(
    config: &QueueConfig,
    points: &[PointConfig],
    disk_total_bytes: u64,
) -> HistoryCapacityEstimate {
    let mut active_points = 0usize;
    let mut daily_raw_rows_f = 0.0f64;
    let mut daily_agg_rows_f = 0.0f64;
    let mut daily_hourly_rows_f = 0.0f64;
    for p in points.iter().filter(|p| p.enabled) {
        active_points += 1;
        let interval_secs = p.interval.max(1) as f64;
        let per_point_raw = 86400.0 / interval_secs;
        daily_raw_rows_f += per_point_raw;
        // 聚合表按分钟桶写入：周期小于 60s 时每点位每分钟最多 1 桶
        daily_agg_rows_f += per_point_raw.min(1440.0);
        // 超过 7 天的分钟桶压成小时桶：每点位每小时最多 1 桶
        daily_hourly_rows_f += per_point_raw.min(24.0);
    }
    let daily_raw_rows = daily_raw_rows_f.round() as u64;
    let daily_aggregated_rows = daily_agg_rows_f.round() as u64;
    let daily_hourly_rows = daily_hourly_rows_f.round() as u64;
    let raw_retention_days = config.effective_raw_retention_days();
    let aggregated_retention_days = config.effective_aggregated_retention_days();
    let capacity_pressure_rows = ((config.max_rows as u64) * 9 / 10).max(1);

    // 原始数据磁盘可行性：按原始库 + 备份副本的保守占用，对照数据分区预算。
    let disk_known = disk_total_bytes > 0;
    let disk_budget_total_bytes = disk_total_bytes.saturating_mul(DISK_USAGE_BUDGET_PCT) / 100;
    let raw_disk_budget_bytes = if disk_known {
        disk_budget_total_bytes.saturating_sub(RAW_DISK_OTHER_OVERHEAD_BYTES)
    } else {
        0
    };
    let raw_storage_bytes = (config.max_rows as u64).saturating_mul(RAW_ROW_BYTES_ESTIMATE);
    let raw_with_backup_bytes = raw_storage_bytes.saturating_mul(RAW_BACKUP_COPY_FACTOR);
    let max_rows_by_disk = if disk_known {
        Some(
            (raw_disk_budget_bytes / (RAW_ROW_BYTES_ESTIMATE * RAW_BACKUP_COPY_FACTOR))
                .min(crate::queue::MAX_QUEUE_ROWS as u64),
        )
    } else {
        None
    };
    let raw_disk_feasible = if disk_known {
        Some(raw_with_backup_bytes <= raw_disk_budget_bytes)
    } else {
        None
    };
    let raw_days_by_disk = match (daily_raw_rows == 0, max_rows_by_disk) {
        (false, Some(rows)) => Some(round2(rows as f64 / daily_raw_rows as f64)),
        _ => None,
    };

    let (raw_days_by_rows, raw_pressure_days, estimated_raw_days, raw_limited_by) =
        if daily_raw_rows == 0 {
            (None, None, None, "no_points".to_string())
        } else {
            let by_rows = config.max_rows as f64 / daily_raw_rows as f64;
            let pressure = capacity_pressure_rows as f64 / daily_raw_rows as f64;
            let retention = raw_retention_days as f64;
            let mut effective = by_rows.min(retention);
            let mut limited_by = if by_rows < retention {
                "max_rows"
            } else {
                "raw_retention_days"
            };
            if let Some(by_disk) = raw_days_by_disk {
                if by_disk < effective {
                    effective = by_disk;
                    limited_by = "disk";
                }
            }
            (
                Some(round2(by_rows)),
                Some(round2(pressure)),
                Some(round2(effective)),
                limited_by.to_string(),
            )
        };

    let rows_for_raw_retention = (daily_raw_rows_f * raw_retention_days as f64).ceil() as u64;
    let max_rows_for_raw_retention = rows_for_raw_retention;
    let suggested_max_rows_fits_disk = match (daily_raw_rows == 0, max_rows_by_disk) {
        (false, Some(rows)) => Some(max_rows_for_raw_retention <= rows),
        _ => None,
    };

    let aggregated_cap_rows = crate::queue::adaptive_aggregated_row_cap_with_limit(
        disk_total_bytes,
        config.max_aggregated_rows as i64,
    );
    let aggregated_disk_cap_rows = crate::queue::adaptive_aggregated_disk_cap(disk_total_bytes);
    let minute_tier_days = crate::queue::AGGREGATED_MINUTE_TIER_DAYS;
    let (
        aggregated_days_by_cap,
        estimated_aggregated_minute_days,
        estimated_aggregated_hourly_days,
        estimated_aggregated_days,
        estimated_aggregated_coverage_days,
        max_aggregated_retention_days,
        aggregated_capacity_max_days,
    ) = if daily_aggregated_rows == 0 {
        (None, None, None, None, None, None, None)
    } else {
        let cap = aggregated_cap_rows as f64;
        let by_cap = cap / daily_aggregated_rows as f64;
        // 聚合表只写入 24h 之前的完整分钟桶：保留 N 天时桶覆盖至多 N-1 天；
        // 24h~7d 保留分钟桶，超过 7d 的桶压成小时桶（行数约为分钟桶 1/60）。
        let bucket_retention_days = aggregated_retention_days.saturating_sub(1) as f64;
        let minute_tier_span = (minute_tier_days.saturating_sub(1)) as f64;
        let minute_span = bucket_retention_days.min(minute_tier_span);
        let hourly_span = (bucket_retention_days - minute_span).max(0.0);
        let minute_rows_need = daily_aggregated_rows as f64 * minute_span;
        let (minute_days, hourly_days) = if cap <= minute_rows_need {
            (cap / daily_aggregated_rows as f64, 0.0)
        } else {
            let remain = cap - minute_rows_need;
            let hourly_days = if daily_hourly_rows == 0 {
                0.0
            } else {
                (remain / daily_hourly_rows as f64).min(hourly_span)
            };
            (minute_span, hourly_days)
        };
        let total_bucket_days = minute_days + hourly_days;
        // 容量维度最大覆盖：不按当前 aggregated_retention_days 截断，
        // 先填满 24h~7d 的分钟桶，再按小时桶上限估算可覆盖的最大天数。
        let full_minute_rows = daily_aggregated_rows as f64 * minute_tier_span;
        let capacity_bucket_days = if cap <= full_minute_rows {
            cap / daily_aggregated_rows as f64
        } else {
            let remain_cap = cap - full_minute_rows;
            let hourly_cap_days = if daily_hourly_rows == 0 {
                0.0
            } else {
                remain_cap / daily_hourly_rows as f64
            };
            minute_tier_span + hourly_cap_days
        };
        let capacity_max_coverage = 1.0 + capacity_bucket_days;
        let max_retention = capacity_max_coverage
            .floor()
            .clamp(1.0, MAX_RETENTION_DAYS as f64) as u32;
        (
            Some(round2(by_cap)),
            Some(round2(minute_days)),
            Some(round2(hourly_days)),
            Some(round2(total_bucket_days)),
            Some(round2(1.0 + total_bucket_days)),
            Some(max_retention),
            Some(round2(capacity_max_coverage)),
        )
    };

    HistoryCapacityEstimate {
        active_points,
        daily_raw_rows,
        daily_aggregated_rows,
        max_rows: config.max_rows,
        capacity_pressure_rows,
        raw_retention_days,
        aggregated_retention_days,
        raw_days_by_rows,
        raw_pressure_days,
        estimated_raw_days,
        raw_limited_by,
        rows_for_raw_retention,
        max_rows_for_raw_retention,
        raw_bytes_per_row: RAW_ROW_BYTES_ESTIMATE,
        raw_storage_bytes,
        raw_with_backup_bytes,
        disk_total_bytes,
        disk_budget_pct: DISK_USAGE_BUDGET_PCT,
        raw_disk_budget_bytes,
        max_rows_by_disk,
        raw_days_by_disk,
        raw_disk_feasible,
        suggested_max_rows_fits_disk,
        daily_hourly_rows,
        aggregated_minute_tier_days: minute_tier_days,
        max_aggregated_rows: config.max_aggregated_rows,
        aggregated_cap_rows,
        aggregated_disk_cap_rows,
        actual_db_bytes: None,
        actual_backup_bytes: None,
        actual_total_bytes: None,
        aggregated_days_by_cap,
        estimated_aggregated_minute_days,
        estimated_aggregated_hourly_days,
        estimated_aggregated_days,
        estimated_aggregated_coverage_days,
        max_aggregated_retention_days,
        aggregated_capacity_max_days,
        raw_precision_coverage_days: estimated_raw_days,
        bucketed_query_coverage_days: estimated_aggregated_coverage_days,
        pending_rows_bypass_retention: true,
        max_rows_runtime: None,
        max_rows_restart_required: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(id: &str, interval: u64) -> PointConfig {
        PointConfig {
            id: id.to_string(),
            interval,
            enabled: true,
            ..Default::default()
        }
    }

    #[test]
    fn default_queue_config_exposes_split_retention() {
        let cfg = QueueConfig::default();
        assert_eq!(cfg.raw_retention_days, Some(7));
        assert_eq!(cfg.aggregated_retention_days, Some(30));
        assert_eq!(cfg.effective_raw_retention_days(), 7);
        assert_eq!(cfg.effective_aggregated_retention_days(), 30);
        assert_eq!(cfg.max_aggregated_rows, 5_000_000);
        assert!(cfg.semantic_errors().is_empty());
    }

    #[test]
    fn aggregated_rows_cap_is_configurable_and_validation_bounded() {
        let max = QueueConfig {
            max_aggregated_rows: 20_000_000,
            ..QueueConfig::default()
        };
        assert!(max.semantic_errors().is_empty());
        let too_low = QueueConfig {
            max_aggregated_rows: 100_000,
            ..QueueConfig::default()
        };
        assert!(!too_low.semantic_errors().is_empty());
        let too_high = QueueConfig {
            max_aggregated_rows: 25_000_000,
            ..QueueConfig::default()
        };
        assert!(!too_high.semantic_errors().is_empty());
    }

    #[test]
    fn estimate_uses_configured_aggregated_rows_cap() {
        let cfg = QueueConfig {
            max_aggregated_rows: 20_000_000,
            ..QueueConfig::default()
        };
        let est =
            estimate_history_capacity(&cfg, &[point("p1", 300)], 1024u64 * 1024 * 1024 * 1024);
        assert_eq!(est.max_aggregated_rows, 20_000_000);
        assert_eq!(est.aggregated_cap_rows, 20_000_000);
        assert_eq!(est.aggregated_disk_cap_rows, 20_000_000);
    }

    #[test]
    fn missing_split_retention_uses_new_defaults() {
        let cfg: QueueConfig = serde_json::from_value(serde_json::json!({
            "max_rows": 1000000
        }))
        .expect("config without retention fields should deserialize");
        assert_eq!(cfg.effective_raw_retention_days(), 7);
        assert_eq!(cfg.effective_aggregated_retention_days(), 30);
    }

    #[test]
    fn legacy_retention_days_falls_back_to_both_new_fields() {
        let cfg: QueueConfig = serde_json::from_value(serde_json::json!({
            "max_rows": 1000000,
            "retention_days": 7
        }))
        .expect("legacy config should deserialize");
        assert_eq!(cfg.effective_raw_retention_days(), 7);
        assert_eq!(cfg.effective_aggregated_retention_days(), 7);
    }

    #[test]
    fn new_retention_fields_override_legacy() {
        let cfg: QueueConfig = serde_json::from_value(serde_json::json!({
            "max_rows": 1000000,
            "retention_days": 7,
            "raw_retention_days": 2,
            "aggregated_retention_days": 60
        }))
        .expect("mixed config should deserialize");
        assert_eq!(cfg.effective_raw_retention_days(), 2);
        assert_eq!(cfg.effective_aggregated_retention_days(), 60);
    }

    #[test]
    fn semantic_errors_reject_out_of_range_split_retention() {
        let cfg = QueueConfig {
            raw_retention_days: Some(0),
            aggregated_retention_days: Some(4000),
            ..QueueConfig::default()
        };
        let errs = cfg.semantic_errors();
        assert!(errs.iter().any(|e| e.contains("raw_retention_days")));
        assert!(errs.iter().any(|e| e.contains("aggregated_retention_days")));
    }

    #[test]
    fn estimate_matches_1000_points_5min_default_capacity() {
        let points: Vec<PointConfig> = (0..1000).map(|i| point(&format!("p{i}"), 300)).collect();
        let cfg = QueueConfig::default();
        let est = estimate_history_capacity(&cfg, &points, 32 * 1024 * 1024 * 1024);
        assert_eq!(est.active_points, 1000);
        assert_eq!(est.daily_raw_rows, 288_000);
        assert_eq!(est.daily_aggregated_rows, 288_000);
        assert_eq!(est.capacity_pressure_rows, 900_000);
        assert_eq!(est.raw_limited_by, "max_rows");
        assert_eq!(est.estimated_raw_days, Some(3.47));
        assert_eq!(est.raw_pressure_days, Some(3.13));
        assert_eq!(est.rows_for_raw_retention, 2_016_000);
        assert_eq!(est.raw_bytes_per_row, 200);
        assert_eq!(est.raw_storage_bytes, 200_000_000);
        assert_eq!(est.raw_with_backup_bytes, 400_000_000);
        assert_eq!(est.disk_budget_pct, 75);
        assert_eq!(est.raw_disk_feasible, Some(true));
        assert_eq!(est.suggested_max_rows_fits_disk, Some(true));
        assert_eq!(est.max_rows_by_disk, Some(50_000_000));
        assert_eq!(est.raw_days_by_disk, Some(173.61));
        // 32GB 磁盘按 150B/行、2% 预算 → 约 458 万行；24h~7d 分钟桶(6 天) +
        // >7d 小时桶(23 天) 共 2.28M 行，30 天聚合保留可完整覆盖。
        assert_eq!(est.daily_hourly_rows, 24_000);
        assert_eq!(est.aggregated_minute_tier_days, 7);
        assert_eq!(est.aggregated_cap_rows, 4_581_298);
        assert_eq!(est.aggregated_days_by_cap, Some(15.91));
        assert_eq!(est.estimated_aggregated_minute_days, Some(6.0));
        assert_eq!(est.estimated_aggregated_hourly_days, Some(23.0));
        assert_eq!(est.estimated_aggregated_days, Some(29.0));
        assert_eq!(est.estimated_aggregated_coverage_days, Some(30.0));
        assert_eq!(est.max_aggregated_retention_days, Some(125));
        assert_eq!(est.aggregated_capacity_max_days, Some(125.89));
        assert_eq!(est.raw_precision_coverage_days, Some(3.47));
        assert_eq!(est.bucketed_query_coverage_days, Some(30.0));
        assert!(est.pending_rows_bypass_retention);
        assert_eq!(est.max_rows_runtime, None);
        assert!(!est.max_rows_restart_required);
    }

    #[test]
    fn estimate_exposes_query_coverage_and_pending_note() {
        let points: Vec<PointConfig> = (0..1000).map(|i| point(&format!("p{i}"), 300)).collect();
        let disk = 32 * 1024 * 1024 * 1024;
        let cfg = QueueConfig {
            max_rows: 50_000_000,
            raw_retention_days: Some(30),
            aggregated_retention_days: Some(7),
            ..QueueConfig::default()
        };
        let est = estimate_history_capacity(&cfg, &points, disk);
        assert_eq!(est.raw_precision_coverage_days, Some(30.0));
        assert_eq!(est.bucketed_query_coverage_days, Some(7.0));
        assert!(
            est.bucketed_query_coverage_days < est.raw_precision_coverage_days,
            "聚合保留短于原始保留时，降采样覆盖应小于原始精度覆盖"
        );
        assert!(est.pending_rows_bypass_retention);
    }

    #[test]
    fn estimate_checks_raw_disk_feasibility_and_limits_days() {
        let points: Vec<PointConfig> = (0..1000).map(|i| point(&format!("p{i}"), 300)).collect();
        let disk = 2 * 1024 * 1024 * 1024;
        let cfg = QueueConfig {
            max_rows: 8_640_000,
            raw_retention_days: Some(30),
            aggregated_retention_days: Some(30),
            ..QueueConfig::default()
        };
        let est = estimate_history_capacity(&cfg, &points, disk);
        assert_eq!(est.raw_storage_bytes, 1_728_000_000);
        assert_eq!(est.raw_with_backup_bytes, 3_456_000_000);
        assert_eq!(est.disk_total_bytes, disk);
        assert_eq!(est.disk_budget_pct, 75);
        assert_eq!(est.raw_disk_budget_bytes, 876_609_536);
        assert_eq!(est.max_rows_by_disk, Some(2_191_523));
        assert_eq!(est.raw_days_by_disk, Some(7.61));
        assert_eq!(est.raw_disk_feasible, Some(false));
        assert_eq!(est.suggested_max_rows_fits_disk, Some(false));
        assert_eq!(est.raw_limited_by, "disk");
        assert_eq!(est.estimated_raw_days, Some(7.61));

        // 磁盘容量探测失败：不做磁盘限制，相关字段为空
        let unknown = estimate_history_capacity(&cfg, &points, 0);
        assert_eq!(unknown.max_rows_by_disk, None);
        assert_eq!(unknown.raw_days_by_disk, None);
        assert_eq!(unknown.raw_disk_feasible, None);
        assert_eq!(unknown.suggested_max_rows_fits_disk, None);
        assert_ne!(unknown.raw_limited_by, "disk");

        // 磁盘预算足够且保留期较短：保留期正常生效
        let fits = estimate_history_capacity(
            &QueueConfig {
                max_rows: 1_000_000,
                raw_retention_days: Some(2),
                aggregated_retention_days: Some(30),
                ..QueueConfig::default()
            },
            &points,
            disk,
        );
        assert_eq!(fits.raw_disk_feasible, Some(true));
        assert_eq!(fits.suggested_max_rows_fits_disk, Some(true));
        assert_eq!(fits.estimated_raw_days, Some(2.0));
        assert_eq!(fits.raw_limited_by, "raw_retention_days");
    }

    #[test]
    fn estimate_respects_retention_when_capacity_is_enough() {
        let points: Vec<PointConfig> = (0..100).map(|i| point(&format!("p{i}"), 300)).collect();
        let cfg = QueueConfig {
            max_rows: 5_000_000,
            raw_retention_days: Some(10),
            aggregated_retention_days: Some(20),
            ..QueueConfig::default()
        };
        let est = estimate_history_capacity(&cfg, &points, 32 * 1024 * 1024 * 1024);
        assert_eq!(est.raw_limited_by, "raw_retention_days");
        assert_eq!(est.estimated_raw_days, Some(10.0));
        // 100 点 / 5min → 分钟桶 2.88 万行/天、小时桶 2400 行/天：
        // 保留 20 天时 6 天分钟桶 + 13 天小时桶，加近 24h 原始共 20 天。
        assert_eq!(est.daily_hourly_rows, 2_400);
        assert_eq!(est.estimated_aggregated_minute_days, Some(6.0));
        assert_eq!(est.estimated_aggregated_hourly_days, Some(13.0));
        assert_eq!(est.estimated_aggregated_days, Some(19.0));
        assert_eq!(est.estimated_aggregated_coverage_days, Some(20.0));

        // 聚合只保留 1 天时，超过 24h 的分钟桶立即过期，覆盖只剩近 24h 原始数据
        let one_day = estimate_history_capacity(
            &QueueConfig {
                aggregated_retention_days: Some(1),
                ..cfg
            },
            &points,
            32 * 1024 * 1024 * 1024,
        );
        assert_eq!(one_day.estimated_aggregated_days, Some(0.0));
        assert_eq!(one_day.estimated_aggregated_coverage_days, Some(1.0));
    }

    #[test]
    fn estimate_handles_no_points_without_infinity() {
        let est = estimate_history_capacity(&QueueConfig::default(), &[], 0);
        assert_eq!(est.active_points, 0);
        assert_eq!(est.daily_raw_rows, 0);
        assert_eq!(est.estimated_raw_days, None);
        assert_eq!(est.raw_limited_by, "no_points");
        assert!(serde_json::to_string(&est).is_ok());
    }

    #[test]
    fn estimate_aggregated_rows_capped_per_minute_for_fast_polling() {
        let points: Vec<PointConfig> = (0..1000).map(|i| point(&format!("p{i}"), 10)).collect();
        let est =
            estimate_history_capacity(&QueueConfig::default(), &points, 32 * 1024 * 1024 * 1024);
        assert_eq!(est.daily_raw_rows, 8_640_000);
        assert_eq!(est.daily_aggregated_rows, 1_440_000);
    }
}
