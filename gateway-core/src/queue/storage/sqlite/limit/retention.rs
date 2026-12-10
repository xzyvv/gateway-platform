//! 主动 retention 清理与 WAL checkpoint 截断。
//!
//! 从 `limit.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::AtomicI64;

use rusqlite::Connection;

use crate::engine::model::DataPoint;

use super::super::sqlite_storage::SqliteStorage;

impl SqliteStorage {
    /// #19: 删除超过保留期的旧记录（**不在途**的行，含未送达）。
    ///
    /// 保留时长按保留天数换算（days × 24h，固定 30 天），由调用方传入；
    /// None = 不限，跳过清理。
    ///
    /// P0-2 修复：旧实现要求 `delivered = 1`，而直连调试场景（未配北向消费者）
    /// 永远没有任何行被 ack → `delivered` 恒为 0 → 到期也删不掉一行，
    /// 时间上界完全空转，队列表无界增长。
    /// 现放宽为 `in_flight = 0`：不在途的行（无论是否已送达）到期即回收；
    /// 只有正在发送中（`in_flight = 1`）的行仍然受保护。删除未送达行时同步
    /// 扣减 depth（depth 语义 = delivered=0 的行数）。
    ///
    /// 兜底告警：若清理后仍有超期行无法删除（`in_flight = 1`），说明有行长期
    /// 卡在在途状态（正常由 5 分钟 stale 回收兜住），打 error 日志而不是静默。
    pub(in crate::queue::storage::sqlite) fn cleanup_old_records(
        conn: &mut Connection,
        max_age_hours: Option<u64>,
        depth: &AtomicI64,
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
                "SELECT id FROM data_queue \
                 WHERE in_flight = 0 AND timestamp < ?1 \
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
        // undelivered 必须与本批**同一 id 集合**，否则 depth 会按全表超期行
        // 扣减（本批只删 1000 条）→ 计数被扣穿。
        let placeholders = vec!["?"; ids.len()].join(",");
        let undelivered: i64 = tx
            .query_row(
                &format!(
                    "SELECT COUNT(*) FROM data_queue \
                     WHERE id IN ({placeholders}) AND delivered = 0"
                ),
                rusqlite::params_from_iter(ids.iter().copied()),
                |r| r.get(0),
            )
            .unwrap_or(0);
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
                 WHERE in_flight = 1 AND timestamp < ?1",
                rusqlite::params![cutoff_ms],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if let Err(e) = tx.commit() {
            tracing::warn!("cleanup_old_records: commit failed: {}", e);
            return 0;
        }

        if deleted > 0 {
            // 缺陷 73：计数扣减必须与**实际删除行数**绑定。DELETE 命中
            // SQLITE_BUSY / IO 错误时 `deleted = 0`（一行未删），此时绝不能按
            // 探测值 `undelivered` 扣 depth（深度虚低 → unsent_overflow / 容量
            // 判定失真）。另以 `deleted` 为上限：depth 语义是 delivered=0 的行数，
            // 只有未送达子集需要扣（已送达行在 ack 时已扣过），但探测值在只删掉
            // 部分行时可能大于实删行数。
            let undelivered_deleted = undelivered.min(deleted);
            if undelivered_deleted > 0 {
                Self::saturating_dec(depth, undelivered_deleted);
            }
            // P1-2：retention 删的是全表行，`rows_total` 必须同步扣减，
            // 否则计数器单调虚高 → 容量判定误认为一直超限、每批入队都触发淘汰。
            Self::saturating_dec(rows_total, deleted);
            tracing::info!(
                "retention cleanup: deleted {} records older than {}h ({} undelivered, cutoff={})",
                deleted,
                max_age_hours,
                undelivered_deleted,
                cutoff_ms
            );
        }
        if still_stale > 0 {
            tracing::error!(
                "retention blocked: {} rows older than {}h are still in_flight and cannot be pruned (check upstream ack / stale in_flight reclaim)",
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
