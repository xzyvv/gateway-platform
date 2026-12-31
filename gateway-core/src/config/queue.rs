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

/// 历史数据默认保留天数（与配置化前存储层硬编码的 30 天一致）。
pub const DEFAULT_RETENTION_DAYS: u32 = 30;
/// 保留天数允许范围（含端点）。
pub const MIN_RETENTION_DAYS: u32 = 1;
pub const MAX_RETENTION_DAYS: u32 = 3650;

pub fn default_retention_days() -> u32 {
    DEFAULT_RETENTION_DAYS
}

/// 队列容量分节。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct QueueConfig {
    /// 队列表行数硬上限：超过后按 FIFO 淘汰最旧的非在途记录
    #[serde(default = "default_max_rows")]
    pub max_rows: usize,

    /// 历史样本保留天数（1~3650，默认 30）：超过后按时间清理原始表与聚合表。
    /// 兼容旧配置字段；新配置请分别使用 `raw_retention_days` / `aggregated_retention_days`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention_days: Option<u32>,

    /// 原始历史表（data_queue）保留天数（1~3650，默认 30）。
    /// 未配置时回退旧字段 `retention_days`，再回退默认 30。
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
            retention_days: None,
            raw_retention_days: Some(default_retention_days()),
            aggregated_retention_days: Some(default_retention_days()),
        }
    }
}

impl QueueConfig {
    /// 生效的原始历史保留天数：新字段优先，兼容旧字段，最后默认 30。
    pub fn effective_raw_retention_days(&self) -> u32 {
        self.raw_retention_days
            .or(self.retention_days)
            .unwrap_or(DEFAULT_RETENTION_DAYS)
    }

    /// 生效的聚合历史保留天数：新字段优先，兼容旧字段，最后默认 30。
    pub fn effective_aggregated_retention_days(&self) -> u32 {
        self.aggregated_retention_days
            .or(self.retention_days)
            .unwrap_or(DEFAULT_RETENTION_DAYS)
    }

    /// 语义校验：范围 + 与既有水位阈值的顺序（实现见
    /// [`crate::queue::max_rows_errors`]，阈值定义集中在队列内核）。
    pub fn semantic_errors(&self) -> Vec<String> {
        let mut errs = crate::queue::max_rows_errors(self.max_rows as i64);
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
/// - 聚合表行数上限按磁盘容量的 2% 自适应（最小 20 万、最大 500 万）；
/// - 聚合表只保存超过 24h 的完整分钟桶，因此降采样查询覆盖约 `1 + 桶天数` 天。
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
    /// 实际可存原始历史天数（受行数上限与保留天数共同限制）
    pub estimated_raw_days: Option<f64>,
    /// 原始历史限制来源：`max_rows` / `raw_retention_days` / `no_points`
    pub raw_limited_by: String,
    /// 按当前保留天数保存原始历史需要的行数
    pub rows_for_raw_retention: u64,
    /// 按当前保留天数保存原始历史建议的 max_rows 下限
    pub max_rows_for_raw_retention: u64,
    /// 当前磁盘容量下聚合表行数上限
    pub aggregated_cap_rows: i64,
    /// 仅按聚合表行数上限计算的聚合桶天数
    pub aggregated_days_by_cap: Option<f64>,
    /// 聚合表实际可保留的分钟桶天数（仅统计 >24h 数据，受行数上限与
    /// `aggregated_retention_days - 1` 共同限制）
    pub estimated_aggregated_days: Option<f64>,
    /// 降采样查询可覆盖天数（最近 24h 原始 + 聚合桶）
    pub estimated_aggregated_coverage_days: Option<f64>,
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
    for p in points.iter().filter(|p| p.enabled) {
        active_points += 1;
        let interval_secs = p.interval.max(1) as f64;
        let per_point_raw = 86400.0 / interval_secs;
        daily_raw_rows_f += per_point_raw;
        // 聚合表按分钟桶写入：周期小于 60s 时每点位每分钟最多 1 桶
        daily_agg_rows_f += per_point_raw.min(1440.0);
    }
    let daily_raw_rows = daily_raw_rows_f.round() as u64;
    let daily_aggregated_rows = daily_agg_rows_f.round() as u64;
    let raw_retention_days = config.effective_raw_retention_days();
    let aggregated_retention_days = config.effective_aggregated_retention_days();
    let capacity_pressure_rows = ((config.max_rows as u64) * 9 / 10).max(1);

    let (raw_days_by_rows, raw_pressure_days, estimated_raw_days, raw_limited_by) =
        if daily_raw_rows == 0 {
            (None, None, None, "no_points".to_string())
        } else {
            let by_rows = config.max_rows as f64 / daily_raw_rows as f64;
            let pressure = capacity_pressure_rows as f64 / daily_raw_rows as f64;
            let retention = raw_retention_days as f64;
            let limited_by = if by_rows < retention {
                "max_rows"
            } else {
                "raw_retention_days"
            };
            (
                Some(round2(by_rows)),
                Some(round2(pressure)),
                Some(round2(by_rows.min(retention))),
                limited_by.to_string(),
            )
        };

    let rows_for_raw_retention = (daily_raw_rows_f * raw_retention_days as f64).ceil() as u64;
    let max_rows_for_raw_retention = rows_for_raw_retention;

    let aggregated_cap_rows = crate::queue::adaptive_aggregated_row_cap(disk_total_bytes);
    let (aggregated_days_by_cap, estimated_aggregated_days, estimated_aggregated_coverage_days) =
        if daily_aggregated_rows == 0 {
            (None, None, None)
        } else {
            let by_cap = aggregated_cap_rows as f64 / daily_aggregated_rows as f64;
            // 聚合表只写入 24h 之前的完整分钟桶：保留 N 天时桶覆盖至多 N-1 天，
            // 加上最近 24h 原始数据，总覆盖至多 N 天。
            let bucket_retention_days = aggregated_retention_days.saturating_sub(1) as f64;
            let days = by_cap.min(bucket_retention_days);
            (
                Some(round2(by_cap)),
                Some(round2(days)),
                Some(round2(1.0 + days)),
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
        aggregated_cap_rows,
        aggregated_days_by_cap,
        estimated_aggregated_days,
        estimated_aggregated_coverage_days,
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
        assert_eq!(cfg.raw_retention_days, Some(30));
        assert_eq!(cfg.aggregated_retention_days, Some(30));
        assert_eq!(cfg.effective_raw_retention_days(), 30);
        assert_eq!(cfg.effective_aggregated_retention_days(), 30);
        assert!(cfg.semantic_errors().is_empty());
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
        assert_eq!(est.rows_for_raw_retention, 8_640_000);
        // 32GB 磁盘聚合表触顶 500 万行 → 约 17.36 天桶 + 近 24h 原始
        assert_eq!(est.aggregated_cap_rows, 5_000_000);
        assert_eq!(est.estimated_aggregated_days, Some(17.36));
        assert_eq!(est.estimated_aggregated_coverage_days, Some(18.36));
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
        // 100 点 / 5min → 2.88 万行/天，聚合表 500 万行可覆盖 >20 天：
        // 保留 20 天时分钟桶覆盖 19 天，加上近 24h 原始共 20 天。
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
