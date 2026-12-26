//! Webhook 入队：按批切片持久化到 outbox，并做容量上限回收。
//!
//! 从 `client.rs` 拆出（C24 行数预算），行为不变。

use super::super::retry::{
    webhook_data_id, MAX_WEBHOOK_ALARM_PENDING, MAX_WEBHOOK_PENDING,
    WEBHOOK_PERSIST_RETRY_MAX_POINTS,
};
use super::*;
use crate::north::mqtt::outbox::OutgoingMsg;

#[cfg(test)]
impl WebhookClient {
    /// 测试探针：内存中等待重写的分片数。
    pub(super) fn persist_retry_len(&self) -> usize {
        self.persist_retry.lock().len()
    }
}

/// 单片持久化失败的两种性质。
///
/// 区分它们是为了避免两种错误处理互相污染：
/// - 序列化失败重试也不会成功，只能计丢失；
/// - outbox 写入失败（SQLITE_BUSY / IO / join）是暂时性的，分片保留在内存重写。
enum ChunkPersistError {
    /// 数据本身无法序列化：重试无意义。
    Fatal(GatewayError),
    /// outbox 写入失败：分片可暂存内存稍后重试。
    Transient(GatewayError),
}

impl WebhookClient {
    /// 将一批数据持久化到 outbox（protocol='http'）。
    ///
    /// DD-24：单片失败不再静默吞掉——记录首个错误、继续尝试其余片，
    /// 最后统一返回，由 `publish_batch` 按现有惯例向上暴露（避免一片失败丢整批）。
    ///
    /// 写失败不再直接丢数据：分片进入有界内存队列，等待后续重写（见
    /// [`WebhookClient::buffer_persist_retry`] / [`WebhookClient::flush_persist_retries`]）。
    pub(super) async fn persist_batch(&self, points: Vec<DataPoint>) -> GatewayResult<()> {
        if points.is_empty() {
            return Ok(());
        }
        // 先把上轮暂存的分片写回 outbox。后端仍不可用时这里会在第一片失败后
        // 立即返回，不拖慢本轮入队。
        self.flush_persist_retries().await;

        // Bug P1-B6 (fix): 旧实现对整批 points 一次性 serialize + persist，
        // 5000 条 payload 约 5MB，HTTP 慢端点会触发 reqwest timeout_secs 失败
        // 8 次后整批丢弃。改为按 self.config.batch_size（默认 100）切片，
        // 每片独立 outbox 行：
        //   1) 单片 payload 在 ~100KB 以内，POST < 1s 完成；
        //   2) 单片失败只重试该片，不影响其他片；
        //   3) flush_pending 的 REPLAY_BATCH_SIZE 仍可控制 DB 读批量。
        // 兜底：batch_size=0（异常配置）退化为 100，避免无限切片或 0 切片。
        let batch_size = self.config.batch_size.clamp(1, 1000);
        let mut first_err: Option<GatewayError> = None;
        for chunk in points.chunks(batch_size) {
            match self.persist_one_chunk(chunk).await {
                Ok(()) => {}
                Err(ChunkPersistError::Fatal(e)) => {
                    // 序列化失败 = 该片确实无法上报，计入丢失并继续处理其余片。
                    // r80-WH5：按批 + 按点分别计数，避免面板把两者混用。
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_data_lost();
                        m.inc_webhook_lost_points(chunk.len() as u64);
                    }
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
                Err(ChunkPersistError::Transient(e)) => {
                    // 写失败只暂存，不计数丢失；顶到上限时由 buffer 内部计丢失。
                    self.buffer_persist_retry(chunk.to_vec());
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
            }
        }
        // P0：每轮入队后做一次容量上限回收。端点长期不可达时 pending 行只增不减
        // （5xx / 超时 / 连不上都保留行），MQTT / Kafka 早已有同等保护，webhook 缺这一环。
        // 放在 persist_batch 末尾（而非每片）——一圈采集只做一次 COUNT+DELETE。
        self.enforce_pending_limit().await;
        match first_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    /// 把写 outbox 失败的分片暂存到内存队列（有界）。
    ///
    /// 超过 [`WEBHOOK_PERSIST_RETRY_MAX_POINTS`] 时按最旧优先淘汰，并计入
    /// `webhook_data_lost_total`（按批）与 `webhook_lost_points_total`（按点）
    /// ——这与缓冲队列满时的语义一致，不能静默丢。
    pub(super) fn buffer_persist_retry(&self, chunk: Vec<DataPoint>) {
        if chunk.is_empty() {
            return;
        }
        let mut queue = self.persist_retry.lock();
        queue.push_back(chunk);
        let mut total: usize = queue.iter().map(Vec::len).sum();
        let mut dropped_points = 0usize;
        while total > WEBHOOK_PERSIST_RETRY_MAX_POINTS {
            let Some(old) = queue.pop_front() else {
                break;
            };
            total -= old.len();
            dropped_points += old.len();
        }
        drop(queue);
        if dropped_points > 0 {
            if let Some(m) = &self.metrics {
                m.inc_webhook_data_lost();
                m.inc_webhook_lost_points(dropped_points as u64);
            }
            tracing::error!(
                "webhook persist retry buffer over {} points: dropped {} oldest points (data lost)",
                WEBHOOK_PERSIST_RETRY_MAX_POINTS,
                dropped_points
            );
        }
    }

    /// 尝试把内存中暂存的分片写回 outbox。
    ///
    /// 逐片推进；遇到一次 `Transient` 失败立刻把该片放回队首并停止，避免
    /// SQLite 持续不可用时在本函数里空转。
    pub(super) async fn flush_persist_retries(&self) {
        loop {
            // 先取出再 await，绝不跨 await 持有 parking_lot 锁。
            let chunk = self.persist_retry.lock().pop_front();
            let Some(chunk) = chunk else {
                break;
            };
            match self.persist_one_chunk(&chunk).await {
                Ok(()) => {}
                Err(ChunkPersistError::Transient(_)) => {
                    self.persist_retry.lock().push_front(chunk);
                    break;
                }
                Err(ChunkPersistError::Fatal(e)) => {
                    // 逻辑上不会发生（同一批数据已成功序列化过）；仍按丢失处理并继续。
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_data_lost();
                        m.inc_webhook_lost_points(chunk.len() as u64);
                    }
                    tracing::error!(
                        "webhook buffered chunk failed terminally, {} points dropped: {}",
                        chunk.len(),
                        e
                    );
                }
            }
        }
    }

    /// 报警事件持久化入队：写入 `protocol='http_alarm'` 的 outbox 行，由 run 循环
    /// 的 `flush_alarm_pending` 按同一套重试/退避/丢弃逻辑投递；写库失败时退化为
    /// best-effort 直发（与 MQTT 报警通道同口径）。
    pub(crate) async fn enqueue_alarm_persisted(&self, payload: Vec<u8>) {
        let Some(url) = self.resolved_alarm_url() else {
            tracing::warn!("webhook alarm skipped: no alarm/data url configured");
            return;
        };
        if let Err(e) = url_safety::check_webhook_url(&url) {
            let (log, _) = e.messages(&url);
            tracing::error!("webhook alarm blocked by SSRF policy: {}", log);
            return;
        }
        let msg = OutgoingMsg {
            data_id: webhook_data_id(),
            data_ids: Vec::new(),
            topic: url,
            payload,
            qos: 1,
            protocol: "http_alarm".into(),
        };
        let outbox = self.outbox.clone();
        let to_persist = msg.clone();
        let result = tokio::task::spawn_blocking(move || {
            // parking_lot::Mutex 永不自毒；spawn_blocking 内是同步调用。
            outbox.lock().persist(&to_persist)
        })
        .await;
        match result {
            Ok(Ok(_rowid)) => {
                self.enforce_alarm_pending_limit().await;
            }
            Ok(Err(e)) => {
                tracing::warn!(
                    "webhook alarm outbox persist failed, fallback best-effort send: {}",
                    e
                );
                let _ = self.send_once(&msg).await;
            }
            Err(e) => {
                tracing::warn!(
                    "webhook alarm outbox persist join failed, fallback best-effort send: {}",
                    e
                );
                let _ = self.send_once(&msg).await;
            }
        }
    }

    /// P0：限制 outbox 中 `protocol='http'` 的 pending 行数，超出按最旧物理删除。
    ///
    /// 与 `mqtt/event_loop.rs`、`kafka/mod.rs` 的 `enforce_pending_limit` 同级保护。
    /// 宽限窗口不删 `last_attempt_at` 较新的行，避免把「已 POST 出去、响应在途」的行
    /// 当垃圾回收。窗口跟随 `config.timeout_secs`（2 倍余量，reqwest 默认 30s → 60s）：
    /// 固定 60s 在运维把超时调大（如 90s）后小于单次在途时间，同样会删掉在途行。
    pub(super) async fn enforce_pending_limit(&self) {
        self.enforce_pending_limit_for("http", MAX_WEBHOOK_PENDING)
            .await;
    }

    /// 报警通道（protocol='http_alarm'）独立容量上限回收。
    pub(super) async fn enforce_alarm_pending_limit(&self) {
        self.enforce_pending_limit_for("http_alarm", MAX_WEBHOOK_ALARM_PENDING)
            .await;
    }

    async fn enforce_pending_limit_for(&self, protocol: &'static str, limit: i64) {
        let timer = self.outbox_cleanup_timing.start();
        let outbox = self.outbox.clone();
        let grace_ms = self
            .config
            .timeout_secs
            .saturating_mul(2)
            .saturating_mul(1000);
        let joined = tokio::task::spawn_blocking(move || {
            // parking_lot::Mutex 永不自毒；spawn_blocking 内是同步调用，不阻塞运行时。
            let mut store = outbox.lock();
            store.enforce_pending_limit(protocol, limit, Some(grace_ms))
        })
        .await;
        let failed = !matches!(&joined, Ok(Ok(_)));
        timer.finish(failed);
        match joined {
            Ok(Ok(0)) => {}
            Ok(Ok(n)) => {
                // r15-WH4：原实现只打 error 日志，Grafana 告警看不到 →
                // 端点健康但下游积压时的背压丢弃长期静默。
                if let Some(m) = &self.metrics {
                    m.inc_webhook_outbox_dropped(n as u64);
                }
                tracing::error!(
                    "webhook outbox ({}) over limit ({}): dropped {} oldest pending rows (data lost)",
                    protocol,
                    limit,
                    n
                );
            }
            Ok(Err(e)) => {
                tracing::error!("webhook enforce_pending_limit ({}) failed: {}", protocol, e)
            }
            Err(e) => tracing::warn!(
                "webhook enforce_pending_limit ({}) join error: {}",
                protocol,
                e
            ),
        }
    }

    /// 单片持久化（Bug P1-B6 提取：persist_batch 切片后单片复用）
    ///
    /// 错误分两类返回，由调用方决定「计丢失」还是「暂存重试」：
    /// - 序列化失败 → `Fatal`；
    /// - outbox 写入 / join 失败 → `Transient`。
    async fn persist_one_chunk(&self, chunk: &[DataPoint]) -> Result<(), ChunkPersistError> {
        if chunk.is_empty() {
            return Ok(());
        }
        let timer = self.outbox_persist_timing.start();
        let inputs: Vec<crate::north::payload::PayloadInput<'_>> = chunk
            .iter()
            .map(|dp| crate::north::payload::PayloadInput {
                device_id: dp.device_id.as_str(),
                point_id: dp.point_id.as_str(),
                value: dp.value,
                quality: dp.quality.as_str(),
                quality_reason: dp.quality_reason.as_str(),
                source_ts: dp.source_ts,
                timestamp: dp.timestamp,
                value_text: dp.value_text.clone().filter(|s| !s.is_empty()),
            })
            .collect();
        let payload = {
            let meta = self.payload_meta.read();
            match crate::north::payload::build_payload(&inputs, &meta, &self.payload_seq) {
                Ok(v) => v,
                Err(e) => {
                    timer.finish(true);
                    tracing::error!(
                        "webhook serialize failed, {} points dropped: {}",
                        chunk.len(),
                        e
                    );
                    return Err(ChunkPersistError::Fatal(GatewayError::Message(format!(
                        "webhook serialize failed: {}",
                        e
                    ))));
                }
            }
        };
        // Bug C17: 不能用裸 timestamp_millis()（同毫秒两批会撞唯一索引被丢弃）。
        // 改用带进程内序号的自增生成器，见 `webhook_data_id`。
        let data_id = webhook_data_id();
        // Bug C4: http 消息不参与队列 ack（flush 不用 mark_acked 删 outbox 行）。
        // 原先伪造的 (0..len) 序号在共享 outbox 表里是误导性脏数据，置空。
        let data_ids: Vec<i64> = Vec::new();
        let msg = OutgoingMsg {
            data_id,
            data_ids,
            topic: self.config.url.clone(),
            payload,
            qos: 1,
            protocol: "http".into(),
        };
        let outbox = self.outbox.clone();
        let result = tokio::task::spawn_blocking(move || {
            // Bug 57: parking_lot::Mutex.lock() 永不中毒，无需 unwrap
            outbox.lock().persist(&msg)
        })
        .await;
        // Bug 152: 旧实现 `if let Err(e) = result` 只匹配外层 JoinError，
        // 内层 `Ok(Err(_))`（outbox.persist 失败）无分支被静默吞掉，整批数据
        // 既未入 outbox 也无任何日志，永久丢失。现补齐内层错误分支并记 error。
        //
        // 注：persist() 返回 `Result<i64, GatewayError>`（i64 = last_insert_rowid），
        // 此处用模式 `Ok(_)` 吞掉 rowid 仅做错误处理——webhook 路径不需要这个 id。
        let outcome = match result {
            Ok(Ok(_rowid)) => Ok(()),
            Ok(Err(e)) => {
                tracing::error!(
                    "webhook persist failed, {} points kept for retry: {}",
                    chunk.len(),
                    e
                );
                Err(ChunkPersistError::Transient(e))
            }
            Err(e) => {
                tracing::error!(
                    "webhook persist join error, {} points kept for retry: {}",
                    chunk.len(),
                    e
                );
                Err(ChunkPersistError::Transient(GatewayError::Message(
                    format!("webhook persist join error: {}", e),
                )))
            }
        };
        timer.finish(outcome.is_err());
        outcome
    }
}
