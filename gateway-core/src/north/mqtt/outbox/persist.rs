//! Outbox 写入路径：持久化、确认、删除、尝试计数。
//!
//! 从 `outbox.rs` 拆出（C24 行数预算），行为不变。

use rusqlite::params;

use super::*;

impl OutboxStore {
    /// 持久化待发送消息（写入即返回 outbox_id）
    pub fn persist(&mut self, msg: &OutgoingMsg) -> GatewayResult<i64> {
        let pending = self.pending_count(Some(&msg.protocol))?;
        if pending >= self.max_pending {
            if self.reject_new {
                return Ok(0);
            }
            self.enforce_pending_limit(
                &msg.protocol,
                self.max_pending.saturating_sub(1).max(1),
                None,
            )?;
        }
        let now = now_ms();
        let data_ids_blob = encode_i64_list(&msg.data_ids);
        let affected = self.conn
            .execute(
                "INSERT OR IGNORE INTO mqtt_outbox (data_id, data_ids, topic, payload, qos, created_at, status, protocol)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                params![msg.data_id, data_ids_blob, msg.topic, msg.payload, msg.qos, now, msg.protocol],
            )
            .map_err(|e| GatewayError::Queue(format!("outbox persist: {}", e)))?;
        // affected == 0 表示同协议下 data_id 已存在（幂等跳过），返回 0 表示未插入新行
        if affected == 0 {
            return Ok(0);
        }
        Ok(self.conn.last_insert_rowid())
    }

    /// 批量持久化待发送消息（单事务多值 INSERT，减少事务开销）
    pub fn persist_batch(&mut self, msgs: &[OutgoingMsg]) -> GatewayResult<Vec<Option<i64>>> {
        if msgs.is_empty() {
            return Ok(Vec::new());
        }
        let protocol = msgs[0].protocol.as_str();
        let pending = self.pending_count(Some(protocol))?;
        let mut allowed = msgs.len();
        if self.reject_new {
            let remaining = (self.max_pending - pending).max(0) as usize;
            allowed = remaining.min(msgs.len());
            if allowed == 0 {
                return Ok(vec![None; msgs.len()]);
            }
        } else if pending + msgs.len() as i64 > self.max_pending {
            let keep = self.max_pending.saturating_sub(msgs.len() as i64).max(1);
            self.enforce_pending_limit(protocol, keep, None)?;
        }
        let now = now_ms();
        let tx = self
            .conn
            .transaction()
            .map_err(|e| GatewayError::Queue(format!("outbox batch tx: {}", e)))?;

        let mut ids: Vec<Option<i64>> = Vec::with_capacity(msgs.len());

        // Bug 55 修复：INSERT OR IGNORE 遇到已存在的 (protocol, data_id) 会跳过，rowid 不连续。
        // 原实现 last_id - len + 1 推断 ID 会与实际 INSERT 出的 ID 错位。
        // 改为单条 INSERT OR IGNORE 逐条执行，仅 last_insert_rowid() == 0 时表示 IGNORE 跳过。
        let mut stmt = tx.prepare_cached(
            "INSERT OR IGNORE INTO mqtt_outbox (data_id, data_ids, topic, payload, qos, created_at, status, protocol)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
        ).map_err(|e| GatewayError::Queue(format!("outbox batch prepare: {}", e)))?;
        for (idx, msg) in msgs.iter().enumerate() {
            if idx >= allowed {
                ids.push(None);
                continue;
            }
            match stmt.execute(params![
                msg.data_id,
                encode_i64_list(&msg.data_ids),
                msg.topic,
                msg.payload,
                msg.qos,
                now,
                msg.protocol,
            ]) {
                Ok(affected) => {
                    if affected == 0 {
                        // IGNORE 跳过：同协议下该 data_id 已有 pending 记录，幂等返回 None
                        ids.push(None);
                    } else {
                        ids.push(Some(tx.last_insert_rowid()));
                    }
                }
                Err(e) => {
                    tracing::warn!("outbox batch persist single failed: {}", e);
                    ids.push(None);
                }
            }
        }
        // Bug 55 后续修复：stmt 必须先 drop 才能 commit tx（rusqlite 要求）
        drop(stmt);
        tx.commit()
            .map_err(|e| GatewayError::Queue(format!("outbox batch commit: {}", e)))?;
        Ok(ids)
    }

    /// 标记已确认
    pub fn mark_acked(&mut self, outbox_id: i64) -> GatewayResult<()> {
        self.conn
            .execute(
                "UPDATE mqtt_outbox SET status = 1 WHERE id = ?1",
                params![outbox_id],
            )
            .map_err(|e| GatewayError::Queue(format!("outbox mark_acked: {}", e)))?;
        Ok(())
    }

    /// #9: 物理删除一条 outbox 记录。
    ///
    /// 用于 publish 失败路径（ack 通道关闭 / PubAck 超时 / publish 调用本身失败）：
    /// 这些路径已把队列 ids 通过 `queue.release` 退回（数据仍在 SQLite 队列中可被再次 dequeue），
    /// 如果 outbox 里还留着这条 pending 记录，重连后 `replay_pending` 会再发一次 →
    /// 与队列重新 dequeue 出来的同一批数据形成重复上报。
    ///
    /// 因此失败时统一清理 outbox+queue：outbox 物理删除，queue 仅 release（保留数据）。
    /// 这样只有"队列重新 dequeue → 重新 publish"这一条重发路径，无重复。
    /// 重启期间的健壮性由队列自身的 SQLite 持久化保证（release 后行仍在 data_queue 表中）。
    pub fn remove(&mut self, outbox_id: i64) -> GatewayResult<()> {
        self.conn
            .execute("DELETE FROM mqtt_outbox WHERE id = ?1", params![outbox_id])
            .map_err(|e| GatewayError::Queue(format!("outbox remove: {}", e)))?;
        Ok(())
    }

    /// P3: 按 data_id 标记已确认（异步持久化路径使用）
    ///
    /// r78-OBX1：增加 `protocol` 必传参数，SQL 加 `AND protocol = ?2` 过滤。
    /// 旧实现 `WHERE data_id=?1 AND status=0` **无协议过滤**——双协议（mqtt/http）
    /// 共享 outbox 表的架构下，理论可能跨协议相同 data_id（queue id 不按协议隔离），
    /// 旧行为会**误删另一个协议的 outbox 行**（HTTP 协议的唯一持久副本）→
    /// 永久数据丢失。这是单点脆弱性：现在正常路径不会触发，但任何将来的重构
    /// （如共享 queue id 空间、批量调度跨协议）都会成为 silent data loss 入口。
    pub fn mark_acked_by_data_id(&mut self, data_id: i64, protocol: &str) -> GatewayResult<()> {
        self.conn
            .execute(
                "UPDATE mqtt_outbox SET status = 1 WHERE data_id = ?1 AND status = 0 AND protocol = ?2",
                params![data_id, protocol],
            )
            .map_err(|e| {
                GatewayError::Queue(format!("outbox mark_acked_by_data_id: {}", e))
            })?;
        Ok(())
    }

    /// P3: 按 data_id 物理删除（异步持久化失败路径使用）
    ///
    /// r78-OBX1：与 mark_acked_by_data_id 同型——加 `protocol` 必传参数，
    /// 避免误删另一协议 outbox 行（HTTP 消息的唯一持久副本）。
    pub fn remove_by_data_id(&mut self, data_id: i64, protocol: &str) -> GatewayResult<()> {
        self.conn
            .execute(
                "DELETE FROM mqtt_outbox WHERE data_id = ?1 AND status = 0 AND protocol = ?2",
                params![data_id, protocol],
            )
            .map_err(|e| GatewayError::Queue(format!("outbox remove_by_data_id: {}", e)))?;
        Ok(())
    }

    /// 记录一次尝试发送
    pub fn record_attempt(&mut self, outbox_id: i64) -> GatewayResult<()> {
        let now = now_ms();
        self.conn
            .execute(
                "UPDATE mqtt_outbox SET last_attempt_at = ?1, attempt_count = attempt_count + 1
                 WHERE id = ?2",
                params![now, outbox_id],
            )
            .map_err(|e| GatewayError::Queue(format!("outbox record_attempt: {}", e)))?;
        Ok(())
    }

    /// 物理删除指定协议下 `attempt_count >= max_attempts` 的 pending 行。
    ///
    /// 进程重启后 in-memory 重试状态丢失，但 DB 列 `attempt_count` 仍保留累计值；
    /// 启动首轮调用本方法清理已用尽重试的 pending 行，避免故障端点下同一行
    /// 被无限重试。返回实际删除的行数。
    ///
    /// `max_attempts = 0` 按 1 次上限处理（至少允许首次发送）：`attempt_count = 0`
    /// 的未尝试新行必须保留；只有 `attempt_count >= 1` 的已尝试行才视为耗尽。
    pub fn drop_exhausted_pending(
        &mut self,
        protocol: &str,
        max_attempts: u32,
    ) -> GatewayResult<usize> {
        let threshold = max_attempts.max(1) as i64;
        let dropped = self
            .conn
            .execute(
                "DELETE FROM mqtt_outbox
                 WHERE protocol = ?1 AND status = 0 AND attempt_count >= ?2",
                params![protocol, threshold],
            )
            .map_err(|e| GatewayError::Queue(format!("outbox drop_exhausted_pending: {}", e)))?;
        Ok(dropped)
    }
}
