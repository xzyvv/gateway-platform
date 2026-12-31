//! 队列 retention 清理：删除超过保留期的聚合历史记录
//!
//! 聚合保留天数由配置的 `queue.aggregated_retention_days` 提供（默认 30 天），
//! 配置热重载/运维测试通过存储后端槽位调整。`None` = 不限，跳过时间维清理。
//!
//! 聚合表是「时间界 + 行数界 + 磁盘水位」三重约束：
//! - 时间界：`window_start < now - 保留天数`；
//! - 行数界：超过按设备容量自适应的上限后，按 `window_start` 从旧到新淘汰
//!   （点位很多时分钟桶仍可能把库撑大，时间界内也可能超量）；
//! - 水位联动：磁盘预警（Warn）时保留天数收紧到 14 天、上限减半；
//!   严重/阻断（Critical/Blocking）时清空聚合历史，只保原始队列——
//!   原始队列是断点续传的唯一依据，聚合历史可以随时由新数据重建。
//!
//! 注意：data_queue（原始待上报表）的 FIFO 截断由 maintenance 第 6 步的
//! `cleanup_old_records` 执行——它是 depth 计数器的同步点，raw 删除必须
//! 走它，避免两处删除导致计数漂移。本函数只负责聚合历史表。
//!
//! 行数上界的实际淘汰逻辑在 `aggregated_trim`（拆出以守住单文件行数预算）。

use super::aggregated_trim::enforce_aggregated_row_cap;
use crate::engine::model::DataPoint;
use crate::engine::monitor::health::DiskLevel;
use crate::queue::core::limit::{MAX_AGGREGATED_ROWS, MAX_CONFIGURED_AGGREGATED_ROWS};
use rusqlite::{params, Connection};

// 水位联动直接比较 `DiskLevel` 枚举值。
//
// 不用数字（1/2）或 as i64 判别值：枚举新增档位或重排时，比较式会跟着
// 编译期的严重度顺序走，不会把「严重」静默当成「预警」用。跨层传递也已改为
// `DiskLevel` 本身（`metrics.disk_level_snapshot()`），不再以裸 u8/i64 穿透。

/// 聚合表占用磁盘的预算比例（2%）。
///
/// 取 2% 而不是固定行数：2GB eMMC 与 64GB 工控机的合理历史深度不同，
/// 固定 500 万行在 2GB 设备上会直接吃掉四分之一的盘。
const AGGREGATED_DISK_SHARE: f64 = 0.02;

/// 单行聚合记录的估算占用（含两个索引 + UNIQUE，实测约 150B/行）。
const AGGREGATED_BYTES_PER_ROW: f64 = 150.0;

/// 自适应上限的下界：再小就失去降采样历史的意义。
const MIN_AGGREGATED_ROWS: i64 = 200_000;

/// 容量探测失败时的保守上限（比固定 500 万行更保守）。
const FALLBACK_AGGREGATED_ROWS: i64 = 1_000_000;

/// 磁盘预警时聚合历史的保留天数上限（覆盖更长的保留配置）。
const WARN_AGGREGATED_DAYS: u32 = 14;

/// S-4: retention 清理——删除超过保留期的聚合历史记录 + 行数界 + 水位联动
///
/// - `storage_days`：聚合历史保留天数（默认 30 天；`None` = 不限）；
/// - `disk_level`：当前磁盘水位档位（[`DiskLevel`]，由指标层解码后传入）；
/// - `disk_total_bytes`：库所在分区总容量（0 表示探测失败，用保守上限）。
pub(crate) fn run_retention_cleanup(
    conn: &mut Connection,
    storage_days: Option<u32>,
    disk_level: DiskLevel,
    disk_total_bytes: u64,
    max_aggregated_rows: i64,
) {
    // 严重/阻断：聚合历史全部丢弃，把空间让给原始队列（断点续传依赖）。
    if disk_level >= DiskLevel::Critical {
        match conn.execute("DELETE FROM data_queue_aggregated", []) {
            Ok(n) if n > 0 => tracing::warn!(
                "retention: 磁盘水位 level={}，已清空聚合历史 {} 行，仅保留原始队列",
                disk_level.as_str(),
                n
            ),
            Ok(_) => {}
            Err(e) => tracing::warn!("retention: 清空聚合历史失败: {}", e),
        }
        return;
    }

    let days = effective_aggregated_days(storage_days, disk_level);
    let now = DataPoint::now();
    if let Some(days) = days {
        let cutoff = now - (days as i64) * 24 * 3600 * 1000;
        // 分钟桶保持按桶起点判断；小时桶等更粗桶必须等桶尾也越过保留期再删，
        // 否则小时桶起点刚过 cutoff 就会把桶内仍在保留窗口内的最多 1 小时数据提前删掉。
        match conn.execute(
            "DELETE FROM data_queue_aggregated \
             WHERE window_start < ?1 \
               AND (granularity_secs <= 60 OR window_start + granularity_secs * 1000 <= ?1)",
            params![cutoff],
        ) {
            Ok(n) => {
                if n > 0 {
                    tracing::info!("retention: deleted {} aggregated rows (>{}d)", n, days);
                }
            }
            Err(e) => tracing::warn!("retention cleanup aggregated failed: {}", e),
        }
    }
    // 时间界之外再压一层行数界：`storage_days = None`（不限）时也要生效。
    enforce_aggregated_row_cap(
        conn,
        policy_aggregated_cap(disk_level, disk_total_bytes, max_aggregated_rows),
    );
}

/// 水位联动后的聚合保留天数：预警时收紧到 [`WARN_AGGREGATED_DAYS`]。
fn effective_aggregated_days(storage_days: Option<u32>, disk_level: DiskLevel) -> Option<u32> {
    if disk_level < DiskLevel::Warn {
        return storage_days;
    }
    Some(match storage_days {
        Some(days) => days.min(WARN_AGGREGATED_DAYS),
        None => WARN_AGGREGATED_DAYS,
    })
}

/// 当前水位下的聚合表行数上限：按分区容量取 2%，预警时减半。
fn policy_aggregated_cap(disk_level: DiskLevel, disk_total_bytes: u64, max_rows: i64) -> i64 {
    let cap = adaptive_aggregated_row_cap_with_limit(disk_total_bytes, max_rows);
    if disk_level >= DiskLevel::Warn {
        (cap / 2).max(MIN_AGGREGATED_ROWS.min(max_rows.max(MIN_AGGREGATED_ROWS)))
    } else {
        cap
    }
}

/// 按分区容量自适应计算聚合表行数上界（默认 500 万行封顶）。
pub(crate) fn adaptive_aggregated_row_cap(disk_total_bytes: u64) -> i64 {
    adaptive_aggregated_row_cap_with_limit(disk_total_bytes, MAX_AGGREGATED_ROWS)
}

/// 按分区容量 + 配置的聚合表行数上限计算生效上限。
///
/// 行数 ≈ 总容量 × [`AGGREGATED_DISK_SHARE`] ÷ [`AGGREGATED_BYTES_PER_ROW`]，
/// 再钳在 `[MIN_AGGREGATED_ROWS, max_rows]`；容量探测失败时保守取 100 万行（同样受配置上限约束）。
pub(crate) fn adaptive_aggregated_row_cap_with_limit(disk_total_bytes: u64, max_rows: i64) -> i64 {
    let limit = max_rows.max(MIN_AGGREGATED_ROWS);
    if disk_total_bytes == 0 {
        return FALLBACK_AGGREGATED_ROWS.min(limit);
    }
    let rows = (disk_total_bytes as f64 * AGGREGATED_DISK_SHARE / AGGREGATED_BYTES_PER_ROW) as i64;
    rows.clamp(MIN_AGGREGATED_ROWS, limit)
}

/// 仅按磁盘 2% 预算计算的最大聚合行数（用于前端配置预览：配置上限不能超过它）。
pub(crate) fn adaptive_aggregated_disk_cap(disk_total_bytes: u64) -> i64 {
    adaptive_aggregated_row_cap_with_limit(disk_total_bytes, MAX_CONFIGURED_AGGREGATED_ROWS)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AGG_SCHEMA: &str = "CREATE TABLE data_queue_aggregated (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            point_id TEXT NOT NULL,
            window_start INTEGER NOT NULL,
            avg_value REAL NOT NULL,
            min_value REAL NOT NULL,
            max_value REAL NOT NULL,
            sample_count INTEGER NOT NULL,
            granularity_secs INTEGER NOT NULL DEFAULT 60,
            UNIQUE(point_id, window_start)
        );
        CREATE INDEX idx_agg_window ON data_queue_aggregated(window_start);";

    fn seeded(n: i64) -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute_batch(AGG_SCHEMA).expect("create agg table");
        for i in 0..n {
            conn.execute(
                "INSERT INTO data_queue_aggregated
                 (point_id, window_start, avg_value, min_value, max_value, sample_count)
                 VALUES (?1, ?2, 0.0, 0.0, 0.0, 1)",
                params![format!("p{}", i % 3), 1_700_000_000_000_i64 + i * 60_000],
            )
            .expect("insert agg row");
        }
        conn
    }

    fn count(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM data_queue_aggregated", [], |r| {
            r.get(0)
        })
        .expect("count")
    }

    /// 容量越大上限越高，且始终钳在 [MIN, MAX] 内。
    #[test]
    fn adaptive_cap_scales_with_disk_capacity() {
        let gb = 1024u64 * 1024 * 1024;
        assert_eq!(adaptive_aggregated_row_cap(0), FALLBACK_AGGREGATED_ROWS);
        let cap_2g = adaptive_aggregated_row_cap(2 * gb);
        assert_eq!(cap_2g, 286_331, "2GB 上限异常: {}", cap_2g);
        let cap_4g = adaptive_aggregated_row_cap(4 * gb);
        assert!(cap_4g > cap_2g, "4GB 上限必须高于 2GB");
        assert_eq!(cap_4g, 572_662);
        assert_eq!(adaptive_aggregated_row_cap(32 * gb), 4_581_298);
        assert_eq!(adaptive_aggregated_row_cap(64 * gb), MAX_AGGREGATED_ROWS);
        assert_eq!(
            adaptive_aggregated_row_cap(64 * 1024 * 1024),
            MIN_AGGREGATED_ROWS
        );
    }

    /// 水位预警：保留天数收紧到 14 天、行数上限减半。
    #[test]
    fn warn_level_tightens_days_and_cap() {
        assert_eq!(effective_aggregated_days(Some(30), DiskLevel::Ok), Some(30));
        assert_eq!(effective_aggregated_days(None, DiskLevel::Ok), None);
        assert_eq!(
            effective_aggregated_days(Some(30), DiskLevel::Warn),
            Some(14)
        );
        assert_eq!(effective_aggregated_days(Some(7), DiskLevel::Warn), Some(7));
        assert_eq!(effective_aggregated_days(None, DiskLevel::Warn), Some(14));

        let gb = 1024u64 * 1024 * 1024;
        let normal = policy_aggregated_cap(DiskLevel::Ok, 4 * gb, MAX_AGGREGATED_ROWS);
        let warn = policy_aggregated_cap(DiskLevel::Warn, 4 * gb, MAX_AGGREGATED_ROWS);
        assert_eq!(warn, normal / 2, "预警时行数上限必须减半");
    }

    /// 严重/阻断水位：清空聚合历史，只保原始队列。
    #[test]
    fn critical_level_drops_all_aggregated_rows() {
        let mut conn = seeded(10);
        run_retention_cleanup(
            &mut conn,
            Some(30),
            DiskLevel::Critical,
            0,
            MAX_AGGREGATED_ROWS,
        );
        assert_eq!(count(&conn), 0, "严重水位必须清空聚合历史");
    }

    /// 正常水位且无配额：不误删未超界的行。
    #[test]
    fn normal_level_keeps_recent_rows_without_quota() {
        let mut conn = seeded(6);
        run_retention_cleanup(&mut conn, None, DiskLevel::Ok, 0, MAX_AGGREGATED_ROWS);
        assert_eq!(count(&conn), 6);
    }

    /// 小时桶起点刚过保留期但桶尾仍在保留窗口内时，不能提前删除该桶。
    #[test]
    fn retention_keeps_coarse_bucket_overlapping_cutoff() {
        let mut conn = Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute_batch(AGG_SCHEMA).expect("create agg table");
        let now = DataPoint::now();
        let cutoff = now - 30 * 24 * 3600 * 1000;
        let kept_hour_start = cutoff - 30 * 60 * 1000;
        let deleted_hour_start = cutoff - 2 * 3600 * 1000;
        let deleted_minute_start = cutoff - 60 * 1000;
        for (start, granularity) in [
            (kept_hour_start, 3600),
            (deleted_hour_start, 3600),
            (deleted_minute_start, 60),
        ] {
            conn.execute(
                "INSERT INTO data_queue_aggregated
                 (point_id, window_start, avg_value, min_value, max_value, sample_count, granularity_secs)
                 VALUES ('p', ?1, 1.0, 1.0, 1.0, 1, ?2)",
                params![start, granularity],
            )
            .expect("insert agg row");
        }

        run_retention_cleanup(&mut conn, Some(30), DiskLevel::Ok, 0, MAX_AGGREGATED_ROWS);

        let kept: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM data_queue_aggregated WHERE window_start = ?1",
                params![kept_hour_start],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept, 1, "小时桶仍有样本落在保留窗口内，不应提前删除");
        assert_eq!(count(&conn), 1, "过期小时桶与分钟桶应被清理");
    }

    /// 时间界的换算必须是 `days * 24 * 3600 * 1000` 毫秒。
    ///
    /// 任何一个乘号被写错，cutoff 都会从「30 天前」缩成「几十分钟前」，
    /// 30 天保留期形同虚设，整张聚合表被无差别清空。
    #[test]
    fn retention_cutoff_is_exact_days_in_millis() {
        let mut conn = Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute_batch(AGG_SCHEMA).expect("create agg table");
        let now = DataPoint::now();
        let day = 24 * 3600 * 1000i64;
        // 31 天前（超界 → 删）、29 天前与 1 天前（未超界 → 留）
        for ts in [now - 31 * day, now - 29 * day, now - day] {
            conn.execute(
                "INSERT INTO data_queue_aggregated
                 (point_id, window_start, avg_value, min_value, max_value, sample_count)
                 VALUES ('p', ?1, 0.0, 0.0, 0.0, 1)",
                params![ts],
            )
            .expect("insert agg row");
        }

        run_retention_cleanup(&mut conn, Some(30), DiskLevel::Ok, 0, MAX_AGGREGATED_ROWS);

        assert_eq!(count(&conn), 2, "只有超过 30 天的聚合行应被删");
        let oldest: i64 = conn
            .query_row(
                "SELECT MIN(window_start) FROM data_queue_aggregated",
                [],
                |r| r.get(0),
            )
            .expect("query oldest");
        assert_eq!(oldest, now - 29 * day, "29 天前的行必须保留");
    }
}
