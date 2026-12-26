//! 报警事件持久化 outbox（点级报警 + 系统级磁盘告警共用）
//!
//! 与数据面 `mqtt_outbox` 分离：报警事件是独立事件通道，不依赖 DataQueue 行，
//! 需要自己的 QoS1/PubAck 确认、重试与重启回放。表结构与语义：
//! - `alarm_outbox(id, topic, payload, created_at, last_attempt_at, attempt_count)`；
//! - 容量上限 10000 条，超出按最旧删除并计数（数据丢失可观测）；
//! - TTL 24 小时，过期行在入队时清理并计数；
//! - 收到 PubAck 后物理删除；发布失败/超时保留并累加尝试次数，下轮发布循环重试。

use rusqlite::params;

use super::OutboxStore;
use crate::engine::error::{GatewayError, GatewayResult};

/// alarm_outbox 容量上限（条）。
pub const ALARM_OUTBOX_CAP: i64 = 10_000;
/// alarm_outbox TTL（毫秒，24 小时）。
pub const ALARM_OUTBOX_TTL_MS: i64 = 24 * 60 * 60 * 1000;

/// 待发送报警事件行。
#[derive(Debug, Clone)]
pub struct AlarmOutboxRow {
    pub id: i64,
    pub topic: String,
    pub payload: Vec<u8>,
    pub created_at: i64,
    pub attempt_count: i64,
}

impl OutboxStore {
    /// 写入一条报警事件；同时清理 TTL 过期与超出容量上限的最旧行。
    ///
    /// 返回 `(新行 id, 本次清理/淘汰的旧行数)`。
    pub fn enqueue_alarm(
        &mut self,
        topic: &str,
        payload: &[u8],
        now_ms: i64,
    ) -> GatewayResult<(i64, u64)> {
        let tx = self
            .conn
            .transaction()
            .map_err(|e| GatewayError::Queue(format!("alarm outbox begin failed: {e}")))?;
        let mut dropped = 0u64;
        let cutoff = now_ms.saturating_sub(ALARM_OUTBOX_TTL_MS);
        let expired = tx
            .execute(
                "DELETE FROM alarm_outbox WHERE created_at < ?1",
                params![cutoff],
            )
            .map_err(|e| GatewayError::Queue(format!("alarm outbox ttl cleanup failed: {e}")))?;
        dropped += expired as u64;
        tx.execute(
            "INSERT INTO alarm_outbox (topic, payload, created_at) VALUES (?1, ?2, ?3)",
            params![topic, payload, now_ms],
        )
        .map_err(|e| GatewayError::Queue(format!("alarm outbox insert failed: {e}")))?;
        let id = tx.last_insert_rowid();
        let overflow = tx
            .execute(
                "DELETE FROM alarm_outbox WHERE id NOT IN \
                 (SELECT id FROM alarm_outbox ORDER BY id DESC LIMIT ?1)",
                params![ALARM_OUTBOX_CAP],
            )
            .map_err(|e| GatewayError::Queue(format!("alarm outbox cap cleanup failed: {e}")))?;
        dropped += overflow as u64;
        tx.commit()
            .map_err(|e| GatewayError::Queue(format!("alarm outbox commit failed: {e}")))?;
        Ok((id, dropped))
    }

    /// 读取最早的一批待发送报警事件（按 id 升序）。
    pub fn pending_alarms(&self, limit: usize) -> GatewayResult<Vec<AlarmOutboxRow>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, topic, payload, created_at, attempt_count \
                 FROM alarm_outbox ORDER BY id ASC LIMIT ?1",
            )
            .map_err(|e| GatewayError::Queue(format!("alarm outbox select prepare failed: {e}")))?;
        let rows = stmt
            .query_map(params![limit as i64], |row| {
                Ok(AlarmOutboxRow {
                    id: row.get(0)?,
                    topic: row.get(1)?,
                    payload: row.get(2)?,
                    created_at: row.get(3)?,
                    attempt_count: row.get(4)?,
                })
            })
            .map_err(|e| GatewayError::Queue(format!("alarm outbox select failed: {e}")))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| {
                GatewayError::Queue(format!("alarm outbox row decode failed: {e}"))
            })?);
        }
        Ok(out)
    }

    /// PubAck 后删除已确认的报警事件。
    pub fn delete_alarm(&mut self, id: i64) -> GatewayResult<()> {
        self.conn
            .execute("DELETE FROM alarm_outbox WHERE id = ?1", params![id])
            .map_err(|e| GatewayError::Queue(format!("alarm outbox delete failed: {e}")))?;
        Ok(())
    }

    /// 发布失败/超时后记录一次尝试（保留行等待下轮重试）。
    pub fn mark_alarm_attempt(&mut self, id: i64, now_ms: i64) -> GatewayResult<()> {
        self.conn
            .execute(
                "UPDATE alarm_outbox SET last_attempt_at = ?1, attempt_count = attempt_count + 1 \
                 WHERE id = ?2",
                params![now_ms, id],
            )
            .map_err(|e| GatewayError::Queue(format!("alarm outbox attempt update failed: {e}")))?;
        Ok(())
    }

    /// 当前待发送报警事件数量（诊断/测试用）。
    pub fn alarm_outbox_len(&self) -> GatewayResult<i64> {
        self.conn
            .query_row("SELECT COUNT(*) FROM alarm_outbox", [], |r| r.get(0))
            .map_err(|e| GatewayError::Queue(format!("alarm outbox count failed: {e}")))
    }
}
