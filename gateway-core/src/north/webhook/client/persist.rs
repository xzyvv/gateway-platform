//! Webhook 入队：按批切片持久化到 outbox，并做容量上限回收。
//!
//! 从 `client.rs` 拆出（C24 行数预算），行为不变。

use super::super::retry::{webhook_data_id, MAX_WEBHOOK_PENDING};
use super::*;
use crate::north::mqtt::outbox::OutgoingMsg;

impl WebhookClient {
    /// 将一批数据持久化到 outbox（protocol='http'）。
    ///
    /// DD-24：单片失败不再静默吞掉——记录首个错误、继续尝试其余片，
    /// 最后统一返回，由 `publish_batch` 按现有惯例向上暴露（避免一片失败丢整批）。
    pub(super) async fn persist_batch(&self, points: Vec<DataPoint>) -> GatewayResult<()> {
        if points.is_empty() {
            return Ok(());
        }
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
            if let Err(e) = self.persist_one_chunk(chunk).await {
                if first_err.is_none() {
                    first_err = Some(e);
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

    /// P0：限制 outbox 中 `protocol='http'` 的 pending 行数，超出按最旧物理删除。
    ///
    /// 与 `mqtt/event_loop.rs`、`kafka/mod.rs` 的 `enforce_pending_limit` 同级保护。
    /// `Some(60_000)` 宽限窗口：不删 `last_attempt_at` 较新的行，避免把「已 POST 出去、
    /// 响应在途」的行当垃圾回收（reqwest timeout 默认 30s，60s 是 2 倍余量）。
    pub(super) async fn enforce_pending_limit(&self) {
        let timer = self.outbox_cleanup_timing.start();
        let outbox = self.outbox.clone();
        let joined = tokio::task::spawn_blocking(move || {
            // parking_lot::Mutex 永不自毒；spawn_blocking 内是同步调用，不阻塞运行时。
            let mut store = outbox.lock();
            store.enforce_pending_limit("http", MAX_WEBHOOK_PENDING, Some(60_000))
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
                    "webhook outbox over limit ({}): dropped {} oldest pending rows (data lost)",
                    MAX_WEBHOOK_PENDING,
                    n
                );
            }
            Ok(Err(e)) => tracing::error!("webhook enforce_pending_limit failed: {}", e),
            Err(e) => tracing::warn!("webhook enforce_pending_limit join error: {}", e),
        }
    }

    /// 单片持久化（Bug P1-B6 提取：persist_batch 切片后单片复用）
    ///
    /// DD-24：失败必须计数并返回——落库失败 = 本片数据丢失，此前只有日志
    /// （且内层 `Ok(Err)` 曾整段静默），指标上与「超限回收」口径不一致。
    async fn persist_one_chunk(&self, chunk: &[DataPoint]) -> GatewayResult<()> {
        if chunk.is_empty() {
            return Ok(());
        }
        let timer = self.outbox_persist_timing.start();
        let payload = match serde_json::to_vec(chunk) {
            Ok(v) => v,
            Err(e) => {
                tracing::error!(
                    "webhook serialize failed, {} points dropped: {}",
                    chunk.len(),
                    e
                );
                if let Some(m) = &self.metrics {
                    m.inc_webhook_data_lost();
                }
                return Err(GatewayError::Message(format!(
                    "webhook serialize failed: {}",
                    e
                )));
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
                // DD-24：outbox 落库失败 = 本片数据未持久化，计数后向上返回。
                tracing::error!(
                    "webhook persist failed, {} points dropped: {}",
                    chunk.len(),
                    e
                );
                if let Some(m) = &self.metrics {
                    m.inc_webhook_data_lost();
                }
                Err(e)
            }
            Err(e) => {
                tracing::error!(
                    "webhook persist join error, {} points dropped: {}",
                    chunk.len(),
                    e
                );
                if let Some(m) = &self.metrics {
                    m.inc_webhook_data_lost();
                }
                Err(GatewayError::Message(format!(
                    "webhook persist join error: {}",
                    e
                )))
            }
        };
        timer.finish(outcome.is_err());
        outcome
    }
}
