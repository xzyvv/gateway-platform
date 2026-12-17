//! 采集量趋势（概览页实时趋势图）
//!
//! 数据来自队列 SQLite 历史表 `data_queue` 的真实落库样本，按固定时间桶聚合为
//! `good / uncertain / bad` 三档质量计数；空桶补零返回，前端可直接按时间轴绘制。

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use gateway_core::engine::TrendBucket;

use crate::web::clock::now_ms;
use crate::web::types::{ApiError, ApiResponse, AppState};

/// 趋势查询的默认回看小时数。
const DEFAULT_HOURS: i64 = 12;
/// 趋势查询允许的最大回看小时数（覆盖原表 24h 原始精度窗口）。
const MAX_HOURS: i64 = 24;
/// 默认目标桶数：把窗口切成约 24 个桶，避免一屏几百个点。
const TARGET_BUCKETS: i64 = 24;
/// 桶宽范围（秒）：最短 1 分钟，最长 6 小时。
const MIN_BUCKET_SECS: i64 = 60;
const MAX_BUCKET_SECS: i64 = 6 * 3600;

#[derive(Debug, Deserialize)]
pub(crate) struct TrendQuery {
    /// 回看小时数（1~24，默认 12）
    #[serde(default)]
    pub hours: Option<i64>,
    /// 桶宽（秒）；缺省按窗口自动选择约 24 个桶
    #[serde(default)]
    pub bucket_secs: Option<i64>,
}

/// 采集量趋势响应
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export)]
pub struct CollectTrendResponse {
    #[ts(type = "number")]
    pub start_at_ms: i64,
    #[ts(type = "number")]
    pub end_at_ms: i64,
    pub bucket_secs: i64,
    pub buckets: Vec<TrendBucketDto>,
}

/// 单个趋势桶（与 `gateway_core::queue::TrendBucket` 同形，独立定义便于 TS 导出）
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export)]
pub struct TrendBucketDto {
    #[ts(type = "number")]
    pub timestamp: i64,
    pub total: i64,
    pub good: i64,
    pub uncertain: i64,
    pub bad: i64,
}

/// 计算趋势查询参数（纯函数，便于单测）：返回 `(start, end, bucket_ms)`。
pub(crate) fn resolve_trend_window(
    hours: Option<i64>,
    bucket_secs: Option<i64>,
    now: i64,
) -> (i64, i64, i64) {
    let hours = hours.unwrap_or(DEFAULT_HOURS).clamp(1, MAX_HOURS);
    let span_ms = hours * 3_600_000;
    let end = now;
    let start = end - span_ms;
    let default_secs = (span_ms / 1000 / TARGET_BUCKETS).max(MIN_BUCKET_SECS);
    let bucket_secs = bucket_secs
        .unwrap_or(default_secs)
        .clamp(MIN_BUCKET_SECS, MAX_BUCKET_SECS);
    (start, end, bucket_secs * 1000)
}

/// 把稀疏的聚合结果按时间轴补零成连续桶。
fn fill_buckets(
    start: i64,
    end: i64,
    bucket_ms: i64,
    sparse: Vec<TrendBucket>,
) -> Vec<TrendBucket> {
    let first = (start / bucket_ms) * bucket_ms;
    let by_ts: std::collections::HashMap<i64, TrendBucket> =
        sparse.into_iter().map(|b| (b.timestamp, b)).collect();
    let mut out = Vec::new();
    let mut ts = first;
    while ts <= end {
        out.push(by_ts.get(&ts).cloned().unwrap_or(TrendBucket {
            timestamp: ts,
            total: 0,
            good: 0,
            uncertain: 0,
            bad: 0,
        }));
        ts += bucket_ms;
        // 防御：异常大的窗口/极小桶宽不应无限循环（参数已钳制，这里再兜底）
        if out.len() > 10_000 {
            break;
        }
    }
    out
}

pub(crate) async fn get_collect_trend(
    State(state): State<Arc<AppState>>,
    Query(q): Query<TrendQuery>,
) -> Result<Json<ApiResponse<CollectTrendResponse>>, ApiError> {
    let now = now_ms();
    let (start, end, bucket_ms) = resolve_trend_window(q.hours, q.bucket_secs, now);
    let sparse = state
        .south
        .queue
        .collect_trend(start, end, bucket_ms)
        .await
        .map_err(ApiError::from)?;
    let buckets = fill_buckets(start, end, bucket_ms, sparse)
        .into_iter()
        .map(|b| TrendBucketDto {
            timestamp: b.timestamp,
            total: b.total,
            good: b.good,
            uncertain: b.uncertain,
            bad: b.bad,
        })
        .collect();
    Ok(Json(ApiResponse::ok(CollectTrendResponse {
        start_at_ms: start,
        end_at_ms: end,
        bucket_secs: bucket_ms / 1000,
        buckets,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trend_window_clamps_hours_and_bucket() {
        let now = 1_700_000_000_000i64;
        let (start, end, bucket) = resolve_trend_window(None, None, now);
        assert_eq!(end, now);
        assert_eq!(end - start, DEFAULT_HOURS * 3_600_000);
        assert_eq!(bucket, 30 * 60 * 1000, "12h 默认切成约 24 个半小时桶");

        let (start, _, _) = resolve_trend_window(Some(999), None, now);
        assert_eq!((now - start) / 3_600_000, MAX_HOURS, "hours 上限钳制到 24");

        let (_, _, bucket) = resolve_trend_window(Some(1), Some(1), now);
        assert_eq!(bucket, MIN_BUCKET_SECS * 1000, "桶宽下限 60s");

        let (_, _, bucket) = resolve_trend_window(Some(24), Some(999_999), now);
        assert_eq!(bucket, MAX_BUCKET_SECS * 1000, "桶宽上限 6h");
    }

    #[test]
    fn fill_buckets_zero_fills_gaps_in_order() {
        let bucket = 60_000i64;
        let start = 1_700_000_000_000i64;
        let aligned = (start / bucket) * bucket;
        let sparse = vec![TrendBucket {
            timestamp: aligned + bucket,
            total: 3,
            good: 2,
            uncertain: 1,
            bad: 0,
        }];
        let filled = fill_buckets(start, aligned + 2 * bucket, bucket, sparse);
        assert_eq!(filled.len(), 3);
        assert_eq!(filled[0].timestamp, aligned);
        assert_eq!(filled[0].total, 0, "空桶补零");
        assert_eq!(filled[1].good, 2);
        assert_eq!(filled[2].timestamp, aligned + 2 * bucket);
        assert_eq!(filled[2].total, 0);
    }
}
