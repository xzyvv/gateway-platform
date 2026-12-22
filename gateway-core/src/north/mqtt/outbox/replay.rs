//! Outbox 重放：待发分页读取、容量回收、游标持久化、待发计数。
//!
//! 从 `outbox.rs` 拆出（C24 行数预算），行为不变。

use rusqlite::params;

use super::*;

impl OutboxStore {
    /// 取出所有待发送消息（启动时 + 周期调用）
    /// 注意：全量加载，仅用于测试。生产环境请用 replay_pending_batch。
    pub fn replay_pending(&mut self) -> GatewayResult<Vec<(i64, OutgoingMsg)>> {
        self.replay_pending_batch("mqtt", 0, i64::MAX)
    }

    /// 分页取出指定协议的待发送消息（生产环境使用，避免积压时一次性加载全部到内存）
    ///
    /// Bug C4: MQTT 与 Webhook 共用同一 outbox 库（bootstrap 两处都
    /// `OutboxStore::open(default_outbox_db())`），必须在 SQL 内按 protocol 隔离取数，
    /// 否则：
    /// - MQTT replay 会把 `protocol='http'` 的消息当 MQTT 消息 publish 到 webhook 的
    ///   URL（topic 字段），并对伪造的 data_ids 误执行 `queue.ack` → 丢数据；
    /// - Webhook 若"先 LIMIT 后 filter protocol"，MQTT 消息会占满 LIMIT 窗口导致
    ///   HTTP 消息长期饥饿（见 C19）。
    ///
    /// SQL 内先按 protocol 过滤再 LIMIT，一次解决这两点。
    pub fn replay_pending_batch(
        &mut self,
        protocol: &str,
        after_id: i64,
        limit: i64,
    ) -> GatewayResult<Vec<(i64, OutgoingMsg)>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, data_id, data_ids, topic, payload, qos, protocol
                 FROM mqtt_outbox
                 WHERE status = 0 AND protocol = ?1 AND id > ?2
                 ORDER BY id
                 LIMIT ?3",
            )
            .map_err(|e| GatewayError::Queue(format!("replay prepare: {}", e)))?;
        let rows = stmt
            .query_map(params![protocol, after_id, limit], |row| {
                let data_ids_blob: Vec<u8> = row.get(2)?;
                let data_ids = decode_i64_list(&data_ids_blob);
                Ok((
                    row.get::<_, i64>(0)?,
                    OutgoingMsg {
                        data_id: row.get(1)?,
                        data_ids,
                        topic: row.get(3)?,
                        payload: row.get(4)?,
                        qos: row.get(5)?,
                        protocol: row.get(6)?,
                    },
                ))
            })
            .map_err(|e| GatewayError::Queue(format!("replay query: {}", e)))?;
        let mut msgs = Vec::new();
        for r in rows {
            msgs.push(r.map_err(|e| GatewayError::Queue(format!("replay row: {}", e)))?);
        }
        Ok(msgs)
    }

    /// 按 outbox id 精确取回指定协议的 pending 行（供 Webhook 退避行到期重试）。
    ///
    /// 与 `replay_pending_batch` 列顺序一致；不存在的 id（已被删除/确认）自然缺席。
    pub fn replay_pending_by_ids(
        &mut self,
        protocol: &str,
        ids: &[i64],
    ) -> GatewayResult<Vec<(i64, OutgoingMsg)>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let sql = format!(
            "SELECT id, data_id, data_ids, topic, payload, qos, protocol
             FROM mqtt_outbox
             WHERE status = 0 AND protocol = ? AND id IN ({placeholders})
             ORDER BY id"
        );
        let mut params_vec: Vec<rusqlite::types::Value> =
            Vec::with_capacity(ids.len().saturating_add(1));
        params_vec.push(rusqlite::types::Value::Text(protocol.to_string()));
        params_vec.extend(ids.iter().copied().map(rusqlite::types::Value::Integer));
        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| GatewayError::Queue(format!("replay by ids prepare: {}", e)))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params_vec), |row| {
                let data_ids_blob: Vec<u8> = row.get(2)?;
                Ok((
                    row.get::<_, i64>(0)?,
                    OutgoingMsg {
                        data_id: row.get(1)?,
                        data_ids: decode_i64_list(&data_ids_blob),
                        topic: row.get(3)?,
                        payload: row.get(4)?,
                        qos: row.get(5)?,
                        protocol: row.get(6)?,
                    },
                ))
            })
            .map_err(|e| GatewayError::Queue(format!("replay by ids query: {}", e)))?;
        let mut msgs = Vec::new();
        for r in rows {
            msgs.push(r.map_err(|e| GatewayError::Queue(format!("replay by ids row: {}", e)))?);
        }
        Ok(msgs)
    }

    /// 查询指定协议下若干 pending 行的持久化尝试次数（id → attempt_count）。
    ///
    /// Webhook 进程重启后内存 `RetryState` 会清零；首轮 flush 在发送前读取 DB
    /// 真实计数，确保跨重启的总尝试次数仍不超过 `max_retries`。
    pub fn attempt_counts_by_ids(
        &mut self,
        protocol: &str,
        ids: &[i64],
    ) -> GatewayResult<Vec<(i64, u32)>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let sql = format!(
            "SELECT id, attempt_count FROM mqtt_outbox
             WHERE status = 0 AND protocol = ? AND id IN ({placeholders})"
        );
        let mut params_vec: Vec<rusqlite::types::Value> =
            Vec::with_capacity(ids.len().saturating_add(1));
        params_vec.push(rusqlite::types::Value::Text(protocol.to_string()));
        params_vec.extend(ids.iter().copied().map(rusqlite::types::Value::Integer));
        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| GatewayError::Queue(format!("attempt counts prepare: {}", e)))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params_vec), |row| {
                let attempts: i64 = row.get(1)?;
                Ok((row.get::<_, i64>(0)?, attempts.max(0) as u32))
            })
            .map_err(|e| GatewayError::Queue(format!("attempt counts query: {}", e)))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| GatewayError::Queue(format!("attempt counts row: {}", e)))?);
        }
        Ok(out)
    }

    /// 清理已 ack 且超过 1 小时的旧记录（避免表无限增长）
    pub fn cleanup_acked(&mut self, older_than_ms: i64) -> GatewayResult<usize> {
        let cutoff = now_ms() - older_than_ms;
        let n = self
            .conn
            .execute(
                "DELETE FROM mqtt_outbox WHERE status = 1 AND created_at < ?1",
                params![cutoff],
            )
            .map_err(|e| GatewayError::Queue(format!("cleanup_acked: {}", e)))?;
        Ok(n)
    }

    /// F2: 限制未 ACK（pending）消息数量，防止断网期间 outbox 无限增长
    ///
    /// 当指定 `protocol` 的 pending 消息超过 `max_pending` 条时，删除该协议最旧的
    /// pending 消息。默认上限 100,000 条（约 50MB payload），可通过参数调整。
    ///
    /// F2 修复：MQTT 与 Webhook 共用同一张 `mqtt_outbox` 表（见 `protocol` 列），
    /// 因此**统计与删除都必须按协议过滤**。否则 MQTT 发布循环触发的一次维护会删掉
    /// Webhook（protocol='http'）尚未发送的消息，而 HTTP 消息的唯一持久副本就在
    /// 这张表里，被删即永久丢失且无补传通道。
    ///
    /// # r71-OBX1：`grace_ms` 宽限窗口
    ///
    /// r67 把 publish/ack fail 行交由本函数容量上限回收——但「立即删」存在 churn：
    /// broker 已收到但 PubAck 丢失的行（`status=0` 且 `last_attempt_at` 较新）若在
    /// 容量回收时被立即删掉，broker 端会保留这份数据但 outbox 已无副本——
    /// reconcile_puback 迟到时无对应行可对账，orphan_acks 永久 +1。
    ///
    /// `grace_ms` 指定「自上次尝试以来多少毫秒内**不删**」——broker 收到但 PubAck
    /// 仍可能在途的消息得以保留。`None` = 旧行为（无宽限，立即删最旧）。生产路径
    /// 由调用方按 `ack_timeout_secs` 的 6 倍余量传入（默认 10s → 60_000）。
    ///
    /// 宽限期内若仍超限（graced 行占用了大部分容量），本函数在 commit 后 warn
    /// 一行 `still_over_limit` 提示运维——不会无限重试或死循环。
    pub fn enforce_pending_limit(
        &mut self,
        protocol: &str,
        max_pending: i64,
        grace_ms: Option<u64>,
    ) -> GatewayResult<usize> {
        // r27-OBX1（修复）：将 COUNT + DELETE 包在单个事务中。
        //
        // 旧实现两次独立 query：先 SELECT COUNT(*) 决定删除数量，再 DELETE 旧行。
        // 当前 &mut self 已保证单线程独占，无并发风险；但若未来重构放宽 self 约束
        // （如改为 &self、或允许多 writer 共享连接），中间窗口存在 TOCTOU：
        // 并发两次 enforce_pending_limit 可能计数两次、双倍删除。
        // 用事务包成原子单元后，read-modify-write 一致，COUNT 与 DELETE
        // 看到的是同一快照，避免双删/少删。
        //
        // r76-OBX1：replay_cursor 必须在 `tx` 创建之前读取（`load_replay_cursor`
        // 是 `&self`，与 `&mut self.conn.transaction()` 互斥）。读到的 cursor
        // 在事务内作为 SQL 参数使用——这里有意不重读，事务短、cursor 在该
        // 期间只会前进（更保守的视角），不会影响安全性。
        let cursor = self.load_replay_cursor(protocol);

        let tx = self
            .conn
            .transaction()
            .map_err(|e| GatewayError::Queue(format!("enforce_pending_limit tx: {}", e)))?;

        let count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM mqtt_outbox WHERE status = 0 AND protocol = ?1",
                params![protocol],
                |row| row.get(0),
            )
            .map_err(|e| GatewayError::Queue(format!("enforce_pending_limit count: {}", e)))?;

        if count <= max_pending {
            // 不需删除——但仍 commit 事务（SELECT 在事务内必须 commit 才能释放锁）
            tx.commit()
                .map_err(|e| GatewayError::Queue(format!("enforce_pending_limit commit: {}", e)))?;
            return Ok(0);
        }

        let to_delete = count - max_pending;
        // r71-OBX1：宽限窗口过滤——`last_attempt_at` 距今不足 `grace_ms` 的行
        // （或从未尝试过、`created_at` 距今不足的行）从候选中排除，避免 broker 已
        // 收到但 PubAck 在途的行被立即删掉，导致 reconcile 永久 orphan。
        // `None` → 不加宽限过滤（保持旧行为）。
        //
        // r76-OBX1：把「`id > replay_cursor`」并入删除候选过滤。
        // 旧实现按 `ORDER BY id ASC LIMIT N` 删最旧——**完全无视 replay_cursor**。
        // 这意味着可能删掉「id > cursor 但 status=0」的行，而这些行**仍在
        // replay 保护范围**（replay 用 `id > cursor` 拉取），删除后 replay
        // 永远不会再拉到它们 → **数据永久丢失**。
        //
        // 关键不变式：删除的行必须满足 `id > cursor`。
        // `id <= cursor` 的行已被 replay 视为「已推进过的下界」删除无害
        // （r67 已说明），但**当前 enforcement 不再需要**——cursor 之前的
        // 行并不在「积压」中（cursor 是 replay 的下界而非「已 ack」），删
        // 它们并不会释放更多 replay 视野。出于简化与一致性，只删 cursor 之后。
        //
        // 兼容性：r67 cursor 加载是 `load_replay_cursor(protocol)`——失败回退
        // 0（最保守的「重扫全表」语义）。即使 cursor=0 也满足 `id > 0` 删除
        // 全部旧行，**等同旧行为**——所以这是向后兼容的修复。
        //（cursor 已在事务前读取，见上方注释）
        let cutoff_ms: Option<i64> = grace_ms.map(|g| now_ms().saturating_sub(g as i64));
        let n = if let Some(cutoff) = cutoff_ms {
            tx.execute(
                // 括号必须把「已尝试」与「未尝试」两条判定各自包住：写成
                // `A AND B OR C` 时优先级等价于 `(A AND B) OR C`，任何
                // `created_at < cutoff` 的行（哪怕刚刚 record_attempt 过、PubAck
                // 仍在途）都会满足 C 被删掉，宽限窗口形同虚设。
                "DELETE FROM mqtt_outbox WHERE id IN (
                    SELECT id FROM mqtt_outbox
                    WHERE status = 0 AND protocol = ?1
                      AND id > ?4
                      AND ((last_attempt_at IS NOT NULL AND last_attempt_at < ?2)
                           OR (last_attempt_at IS NULL AND created_at < ?2))
                    ORDER BY id ASC LIMIT ?3
                )",
                params![protocol, cutoff, to_delete, cursor],
            )
            .map_err(|e| GatewayError::Queue(format!("enforce_pending_limit delete: {}", e)))?
        } else {
            tx.execute(
                "DELETE FROM mqtt_outbox WHERE id IN (
                SELECT id FROM mqtt_outbox WHERE status = 0 AND protocol = ?1
                  AND id > ?3
                ORDER BY id ASC LIMIT ?2
            )",
                params![protocol, to_delete, cursor],
            )
            .map_err(|e| GatewayError::Queue(format!("enforce_pending_limit delete: {}", e)))?
        };
        tx.commit()
            .map_err(|e| GatewayError::Queue(format!("enforce_pending_limit commit: {}", e)))?;

        // r71-OBX1：宽限模式下实际删除数可能 < to_delete。函数返回实际删除数，
        // 并在剩余仍超限时 warn——运维可据此判断是否需要调高 max_pending 或调高
        // grace_ms。`pending_count` 已在事务提交后，反映最新行数。
        if n > 0 {
            tracing::warn!(
                "outbox pending overflow: protocol={} had {} (limit {}), deleted {} oldest pending",
                protocol,
                count,
                max_pending,
                n
            );
        }
        if n < (to_delete as usize) {
            // 实际删除少于期望——说明有 (to_delete - n) 行处于宽限窗口内。
            // 重新计数当前 pending（事务已 commit），看是否仍超限。
            let after_count: i64 = self
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM mqtt_outbox WHERE status = 0 AND protocol = ?1",
                    params![protocol],
                    |row| row.get(0),
                )
                .map_err(|e| {
                    GatewayError::Queue(format!("enforce_pending_limit recount: {}", e))
                })?;
            if after_count > max_pending {
                tracing::warn!(
                    "outbox still over limit after grace-window reap: protocol={} pending={} limit={} grace_ms={:?} (宽限窗口内 {} 行被保留；考虑调高 max_pending 或降低 grace_ms)",
                    protocol, after_count, max_pending, grace_ms, to_delete as usize - n
                );
            }
        }
        Ok(n)
    }

    /// 统计待发送数（监控用）
    ///
    /// r27-OBX2（修复）：加 `protocol: Option<&str>` 参数过滤。
    ///
    /// 旧签名 `pending_count() -> i64` 永远返回所有 protocol 的总数。
    /// 与 `enforce_pending_limit(protocol, max_pending)` 的口径（按协议隔离）不一致——
    /// 监控告警若期望"protocol='mqtt' pending=N"，调用旧 API 会拿到 MQTT+HTTP 合计，
    /// 触发误报 / 漏报。`Some("mqtt")` / `Some("http")` 按协议过滤；`None` 保留旧行为（合计）。
    pub fn pending_count(&self, protocol: Option<&str>) -> GatewayResult<i64> {
        let n: i64 = match protocol {
            Some(proto) => self
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM mqtt_outbox WHERE status = 0 AND protocol = ?1",
                    params![proto],
                    |row| row.get(0),
                )
                .map_err(|e| GatewayError::Queue(format!("pending_count: {}", e)))?,
            None => self
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM mqtt_outbox WHERE status = 0",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| GatewayError::Queue(format!("pending_count: {}", e)))?,
        };
        Ok(n)
    }

    // ===== r67-OBX1：replay 游标持久化 =====

    /// 读取指定协议的 replay 游标（=「已经安全推进到的 outbox id 下界」）。
    ///
    /// 返回 0 表示该协议从未被 replay 推进过（或表刚建好）。
    /// 读取失败不 panic——视为 0，让上层走 fallback（重扫全表）。这是最保守
    /// 的选择：游标归零不会丢数据，只会让游标 reset 前的那段 pending 被多扫
    /// 一次；多扫得到的行要么是 status=0 真的需要重发，要么是 status=1 但
    /// SQL filter 已排除。
    pub fn load_replay_cursor(&self, protocol: &str) -> i64 {
        self.conn
            .query_row(
                "SELECT after_id FROM outbox_replay_cursor WHERE protocol = ?1",
                params![protocol],
                |row| row.get::<_, i64>(0),
            )
            .unwrap_or_else(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => 0,
                other => {
                    tracing::warn!(
                        "outbox load_replay_cursor({}) failed: {}, fall back to 0",
                        protocol,
                        other
                    );
                    0
                }
            })
    }

    /// 保存指定协议的 replay 游标。
    ///
    /// `INSERT ... ON CONFLICT DO UPDATE`——首次写入直接插入，后续冲突时
    /// 覆盖；保证幂等。`save_replay_cursor` 失败时仅 warn（不抛错）——游标
    /// 没推进不会导致数据丢失，只会让下次重扫多走一段。
    pub fn save_replay_cursor(&self, protocol: &str, after_id: i64) {
        let res = self.conn.execute(
            "INSERT INTO outbox_replay_cursor (protocol, after_id) VALUES (?1, ?2)
             ON CONFLICT(protocol) DO UPDATE SET after_id = excluded.after_id",
            params![protocol, after_id],
        );
        if let Err(e) = res {
            tracing::warn!(
                "outbox save_replay_cursor({}, {}) failed: {}",
                protocol,
                after_id,
                e
            );
        }
    }
}
