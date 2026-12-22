//! 主动 retention 清理与 WAL checkpoint 截断。
//!
//! 从 `limit.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::AtomicI64;

use rusqlite::Connection;

use crate::engine::model::DataPoint;

use super::super::sqlite_storage::SqliteStorage;

impl SqliteStorage {
    /// #19: 按保留期清理旧记录——**只删已送达行（含仅本地历史行），不删待补传行**。
    ///
    /// 保留时长按保留天数换算（days × 24h，固定 30 天），由调用方传入；
    /// None = 不限，跳过清理。
    ///
    /// 产品语义：
    /// - 待投递行（`delivered = 0`）是断网补传的唯一依据，无论多旧都不得被
    ///   时间清理删除，只能由容量上限 FIFO 淘汰最旧非在途行；
    /// - 已送达行（`delivered = 1`；无北向消费者时写入的仅本地历史行插入即
    ///   `delivered = 1`）到期即可回收，避免本地历史无界增长；
    /// - 在途行（`in_flight = 1`）始终受保护。
    ///
    /// 删除只影响 `rows_total`（含全表行）；`depth` 只统计待投递行，无需扣减。
    ///
    /// 兜底告警：若清理后仍有已送达的超期行卡在在途状态，打 error 日志而不是静默。
    pub(in crate::queue::storage::sqlite) fn cleanup_old_records(
        conn: &mut Connection,
        max_age_hours: Option<u64>,
        rows_total: &AtomicI64,
    ) -> i64 {
        let Some(max_age_hours) = max_age_hours else {
            return 0;
        };
        let cutoff_ms = DataPoint::now() - (max_age_hours as i64 * 3600 * 1000);

        let tx = match conn.transaction() {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!("cleanup_old_records: begin tx failed: {}", e);
                return 0;
            }
        };
        // r15-QL5：原 DELETE 无 LIMIT，一次事务可删数十万行、长时间持写锁，
        // 阻塞采集写入（与本模块 :301 的 1000 条批量上限自相矛盾）。
        // 改为每维护周期（30s）只删一批，剩余下轮继续；id 升序保证公平。
        const CLEANUP_BATCH: i64 = 1000;
        let ids: Vec<i64> = tx
            .prepare(
                "SELECT id FROM data_queue INDEXED BY idx_queue_retention \
                 WHERE in_flight = 0 AND delivered = 1 AND timestamp < ?1 \
                 ORDER BY id LIMIT ?2",
            )
            .and_then(|mut stmt| {
                stmt.query_map(rusqlite::params![cutoff_ms, CLEANUP_BATCH], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<i64>>>()
            })
            .unwrap_or_default();
        if ids.is_empty() {
            if let Err(e) = tx.commit() {
                tracing::warn!("cleanup_old_records: commit failed: {}", e);
            }
            return 0;
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let deleted = match tx.execute(
            &format!("DELETE FROM data_queue WHERE id IN ({placeholders})"),
            rusqlite::params_from_iter(ids.iter().copied()),
        ) {
            Ok(n) => n as i64,
            Err(e) => {
                tracing::warn!("cleanup_old_records failed: {}", e);
                0
            }
        };
        // 分批后仍会留下大量 in_flight=0 的超期行（下轮再删），因此只统计
        // 真正删不掉、长期卡在在途状态的行，避免误报。
        let still_stale: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM data_queue \
                 WHERE in_flight = 1 AND delivered = 1 AND timestamp < ?1",
                rusqlite::params![cutoff_ms],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if let Err(e) = tx.commit() {
            tracing::warn!("cleanup_old_records: commit failed: {}", e);
            return 0;
        }

        if deleted > 0 {
            // P1-2：retention 删的是全表行，`rows_total` 必须同步扣减，
            // 否则计数器单调虚高 → 容量判定误认为一直超限、每批入队都触发淘汰。
            Self::saturating_dec(rows_total, deleted);
            tracing::info!(
                "retention cleanup: deleted {} delivered/history-only records older than {}h (cutoff={})",
                deleted,
                max_age_hours,
                cutoff_ms
            );
        }
        if still_stale > 0 {
            tracing::error!(
                "retention blocked: {} delivered/history-only rows older than {}h are still in_flight and cannot be pruned (check upstream ack / stale in_flight reclaim)",
                still_stale,
                max_age_hours
            );
        }
        deleted
    }

    /// #19: 主动 WAL checkpoint（TRUNCATE 模式）
    ///
    /// WAL 文件可能膨胀到几十 MB，主动 checkpoint 让 SQLite 把 WAL 内容写回主库并截断。
    pub(in crate::queue::storage::sqlite) fn wal_checkpoint_truncate(conn: &mut Connection) {
        match conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);") {
            Ok(()) => tracing::debug!("WAL checkpoint TRUNCATE done"),
            Err(e) => tracing::warn!("wal_checkpoint_truncate failed: {}", e),
        }
    }
}
