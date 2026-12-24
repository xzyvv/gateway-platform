//! DD-52：`stored_counts` 必须返回窗口内真实落库的样本数。
//!
//! 覆盖两点：
//! 1. 新段（24h 内）按原始表行计数，旧段（24h 前）按聚合表 `sample_count` 还原，
//!    两段相加；旧段的原始行仍在表里（聚合不删原始行），**不得**与聚合桶重复计；
//! 2. 窗口边界外（早于 start / 晚于 end）的行不计入。

use super::super::history::{aggregate_minute_windows, aligned_horizon, AGG_HORIZON_MS};
use super::SqliteStorage;
use crate::engine::metrics::Metrics;
use crate::engine::model::DataPoint;
use crate::queue::storage::QueueStorage;
use std::sync::Arc;

fn make_storage() -> (tempfile::TempDir, SqliteStorage) {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();
    (dir, storage)
}

fn insert_raw(storage: &SqliteStorage, point_id: &str, ts: i64) {
    let guard = storage.conn.lock();
    guard
        .execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp) \
             VALUES (?1, 1.0, 1.0, 'f64', 'good', ?2)",
            rusqlite::params![point_id, ts],
        )
        .unwrap();
}

fn insert_agg(storage: &SqliteStorage, point_id: &str, window_start: i64, sample_count: i64) {
    let guard = storage.conn.lock();
    guard
        .execute(
            "INSERT INTO data_queue_aggregated \
                 (point_id, window_start, avg_value, min_value, max_value, sample_count) \
             VALUES (?1, ?2, 1.0, 1.0, 1.0, ?3)",
            rusqlite::params![point_id, window_start, sample_count],
        )
        .unwrap();
}

#[test]
fn counts_raw_and_aggregated_samples() {
    let (_dir, storage) = make_storage();
    // 窗口跨过 24h 聚合水位：旧段只能来自聚合表，新段来自原始表。
    let now = DataPoint::now();
    let start = now - 2 * AGG_HORIZON_MS;
    let end = now;

    // 新段（24h 内）：原始行
    insert_raw(&storage, "p1", now - 2_000);
    insert_raw(&storage, "p1", now - 1_000);
    insert_raw(&storage, "p2", now - 3_000);
    // 旧段（24h 前）：一个分钟桶代表 10 条原始样本
    insert_agg(&storage, "p1", start + 30_000, 10);
    // 同一批样本的原始行仍在表里（聚合不删原始行），不得与聚合桶重复计数
    insert_raw(&storage, "p1", start + 30_000);

    let counts = storage.stored_counts(start, end).unwrap();
    assert_eq!(
        counts.get("p1"),
        Some(&12),
        "新段原始 2 行 + 旧段聚合 10 样本；旧段原始行不得重复计"
    );
    assert_eq!(counts.get("p2"), Some(&1));
    assert_eq!(counts.get("missing"), None);
}

#[test]
fn excludes_rows_outside_window() {
    let (_dir, storage) = make_storage();
    // 窗口整体落在 24h 内，原始表覆盖整个窗口。
    let now = DataPoint::now();
    let start = now - 60_000;
    let end = now;

    insert_raw(&storage, "p1", start - 1);
    insert_raw(&storage, "p1", end + 1);
    insert_raw(&storage, "p1", start);
    insert_raw(&storage, "p1", end);
    insert_agg(&storage, "p1", start - 60_000, 99);

    let counts = storage.stored_counts(start, end).unwrap();
    assert_eq!(
        counts.get("p1"),
        Some(&2),
        "只统计闭区间 [start, end] 内的行"
    );
}

/// 回归：24h 边界未整分钟对齐时，切分点必须钳制到对齐分钟边界的聚合覆盖上界。
///
/// 若聚合表里存在旧版写入的残缺边界桶（window_start = aligned_horizon），
/// 旧实现用 `watermark + 1 分钟` 作切分点会越过 24h 边界，`[horizon, split)`
/// 的原始行既不在聚合桶里也不被原始段统计（漏计）。修复后残缺边界桶交给
/// 原始段，旧完整桶仍按 `sample_count` 统计，二者不重不漏。
#[test]
fn boundary_split_is_clamped_to_aligned_aggregation_coverage() {
    let (_dir, storage) = make_storage();
    let now = 1_700_000_000_000i64;
    let horizon = now - AGG_HORIZON_MS;
    let aligned = aligned_horizon(horizon);
    assert_ne!(aligned, horizon, "用例前提：horizon 必须未整分钟对齐");
    let start = now - 2 * AGG_HORIZON_MS;

    // 旧版写入的残缺边界桶：window_start 恰为 aligned_horizon
    insert_agg(&storage, "p1", aligned, 1);
    // 更早的完整聚合桶：2 条样本
    insert_agg(&storage, "p1", aligned - 60_000, 2);
    // 原始行：更早完整桶的原始行（不得与聚合桶重复计）
    insert_raw(&storage, "p1", aligned - 30_000);
    // 边界残缺桶内的原始行：一条在 horizon 前、一条在 horizon 后
    insert_raw(&storage, "p1", aligned + 5_000);
    insert_raw(&storage, "p1", aligned + 30_000);
    // 边界之后的原始行（下一分钟桶）
    insert_raw(&storage, "p1", aligned + 90_000);

    let counts = storage.stored_counts(start, now).unwrap();
    assert_eq!(
        counts.get("p1"),
        Some(&5),
        "完整旧桶 2 样本 + 边界及之后 3 条原始行；残缺边界桶不得造成漏计或重复"
    );
}

/// 端到端：未对齐的 horizon 下执行分钟聚合后，stored_counts 与聚合覆盖范围一致。
#[test]
fn stored_counts_matches_complete_bucket_coverage_after_aggregation() {
    let (_dir, storage) = make_storage();
    let now = 1_700_000_000_000i64;
    let horizon = now - AGG_HORIZON_MS;
    let aligned = aligned_horizon(horizon);
    assert_ne!(aligned, horizon, "用例前提：horizon 必须未整分钟对齐");
    let start = now - 2 * AGG_HORIZON_MS;

    // 完整旧桶 1 条 + 残缺边界桶 2 条 + 边界之后 1 条
    insert_raw(&storage, "p1", aligned - 30_000);
    insert_raw(&storage, "p1", aligned + 5_000);
    insert_raw(&storage, "p1", aligned + 30_000);
    insert_raw(&storage, "p1", aligned + 90_000);

    {
        let guard = storage.conn.lock();
        assert_eq!(
            aggregate_minute_windows(&guard, now).unwrap(),
            1,
            "只有完整旧桶写入聚合表"
        );
    }

    let counts = storage.stored_counts(start, now).unwrap();
    assert_eq!(
        counts.get("p1"),
        Some(&4),
        "聚合桶 1 样本 + 原始段 3 条，必须恰好等于窗口内全部原始行数"
    );
}
