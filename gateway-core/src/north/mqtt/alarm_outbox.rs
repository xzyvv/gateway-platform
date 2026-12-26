//! 报警事件持久化上报：入队 `alarm_outbox` + 按配置 QoS 排空 + 重试/回放。
//!
//! 与数据面队列完全解耦：报警引擎/磁盘告警只调用 `AlarmPublisher::publish_alarm`，
//! 本模块负责把事件持久化并在 MQTT 连接可用时可靠投递。数据库不可用时退化为
//! 既有 best-effort 直发（`publish_raw`），保证报警通道不会因存储故障整体静默。

use std::sync::atomic::Ordering;
use std::time::Duration;

use tokio::sync::oneshot;

use super::{
    next_ack_id, qos_from_u8, qos_needs_ack, remove_slot_and_count_orphan, remove_slot_by_ack_id,
    MqttClient, PendingAckSlot,
};

/// 每轮最多排空的报警事件条数（避免报警风暴单轮长期占用发布信号量）。
const ALARM_DRAIN_LIMIT: usize = 32;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl MqttClient {
    /// 报警事件持久化入口：优先写入 alarm_outbox 并唤醒排空；失败时 best-effort 直发。
    pub(crate) async fn enqueue_alarm_persisted(&self, topic: &str, payload: Vec<u8>) {
        let Some(outbox) = &self.outbox else {
            // 未配置持久化 outbox：沿用既有 best-effort 直发
            let ok = self.publish_raw(topic, payload).await;
            if !ok {
                tracing::debug!(
                    "alarm publish skipped or failed (no outbox): topic={}",
                    topic
                );
            }
            return;
        };
        let outbox_c = outbox.clone();
        let topic_s = topic.to_string();
        let payload_c = payload.clone();
        let ts = now_ms();
        let result = tokio::task::spawn_blocking(move || {
            let mut store = outbox_c.blocking_lock();
            store.enqueue_alarm(&topic_s, &payload_c, ts)
        })
        .await;
        match result {
            Ok(Ok((_id, dropped))) => {
                self.metrics
                    .mqtt
                    .alarm_outbox_enqueued
                    .fetch_add(1, Ordering::Relaxed);
                if dropped > 0 {
                    self.metrics
                        .mqtt
                        .alarm_outbox_dropped
                        .fetch_add(dropped, Ordering::Relaxed);
                    tracing::warn!(
                        "alarm outbox dropped {} old event(s) (cap/TTL), topic={}",
                        dropped,
                        topic
                    );
                }
                self.alarm_notify.notify_one();
            }
            other => {
                // DB 失败：降级为 best-effort 直发，并计数
                self.metrics
                    .mqtt
                    .alarm_outbox_fallback
                    .fetch_add(1, Ordering::Relaxed);
                match other {
                    Ok(Err(e)) => tracing::warn!(
                        "alarm outbox enqueue failed, fallback best-effort publish: {}",
                        e
                    ),
                    Err(e) => tracing::warn!(
                        "alarm outbox enqueue join failed, fallback best-effort publish: {}",
                        e
                    ),
                    Ok(Ok(_)) => {}
                }
                let _ = self.publish_raw(topic, payload).await;
            }
        }
    }

    /// 排空 alarm_outbox：按配置 QoS 发布（QoS1/2 等待 broker 确认，QoS0 发布成功即确认），
    /// 确认后删除；失败保留待重试。
    pub(crate) async fn drain_alarm_outbox(
        &self,
        hb: &crate::engine::monitor::heartbeat::Heartbeat,
    ) {
        let Some(outbox) = &self.outbox else {
            return;
        };
        if !self.config.enabled || !self.is_connected() || self.is_circuit_open() {
            return;
        }
        let _permit = match self.publish_semaphore.try_acquire() {
            Ok(p) => p,
            Err(_) => return,
        };
        let outbox_c = outbox.clone();
        let rows = match tokio::task::spawn_blocking(move || {
            outbox_c.blocking_lock().pending_alarms(ALARM_DRAIN_LIMIT)
        })
        .await
        {
            Ok(Ok(rows)) => rows,
            Ok(Err(e)) => {
                tracing::warn!("alarm outbox pending query failed: {}", e);
                return;
            }
            Err(e) => {
                tracing::warn!("alarm outbox pending query join failed: {}", e);
                return;
            }
        };
        if rows.is_empty() {
            return;
        }
        let ack_timeout = Duration::from_secs(self.config.ack_timeout_secs.unwrap_or(10));
        // 上行 QoS 由配置决定：QoS0 无确认事件，发布成功即视为送达（不登记槽位）。
        let qos = qos_from_u8(self.config.qos);
        let needs_ack = qos_needs_ack(qos);
        for row in rows {
            hb.kick();
            if !self.is_connected() {
                break;
            }
            if !needs_ack {
                match self
                    .client
                    .publish(&row.topic, qos, false, row.payload.clone())
                    .await
                {
                    Ok(_) => {
                        self.delete_alarm_after_ack(row.id).await;
                    }
                    Err(e) => {
                        self.metrics
                            .mqtt
                            .alarm_outbox_retry
                            .fetch_add(1, Ordering::Relaxed);
                        self.mark_alarm_attempt(row.id).await;
                        tracing::warn!(
                            topic = %row.topic,
                            "alarm publish failed (qos0), kept in outbox for retry: {}",
                            e
                        );
                        self.record_circuit_failure();
                        break;
                    }
                }
                continue;
            }
            let (tx, rx) = oneshot::channel();
            let ack_id = next_ack_id(&self.ack_id_gen);
            self.pending_ack.lock().push_back(PendingAckSlot {
                ack_id,
                data_id: -row.id, // 负数标记报警事件，避免与数据队列 id 混淆
                tx,
            });
            match self
                .client
                .publish(&row.topic, qos, false, row.payload.clone())
                .await
            {
                Ok(_) => {
                    let ack_ok = matches!(tokio::time::timeout(ack_timeout, rx).await, Ok(Ok(())));
                    if ack_ok {
                        self.delete_alarm_after_ack(row.id).await;
                    } else {
                        remove_slot_and_count_orphan(&self.pending_ack, &self.orphan_acks, ack_id);
                        self.metrics
                            .mqtt
                            .alarm_outbox_retry
                            .fetch_add(1, Ordering::Relaxed);
                        self.mark_alarm_attempt(row.id).await;
                        tracing::warn!(
                            topic = %row.topic,
                            "alarm publish PubAck timeout, kept in outbox for retry"
                        );
                        self.record_circuit_failure();
                        break;
                    }
                }
                Err(e) => {
                    remove_slot_by_ack_id(&self.pending_ack, ack_id);
                    self.metrics
                        .mqtt
                        .alarm_outbox_retry
                        .fetch_add(1, Ordering::Relaxed);
                    self.mark_alarm_attempt(row.id).await;
                    tracing::warn!(
                        topic = %row.topic,
                        "alarm publish failed, kept in outbox for retry: {}",
                        e
                    );
                    self.record_circuit_failure();
                    break;
                }
            }
        }
    }

    /// 确认送达后物理删除报警 outbox 行（删除失败仅告警，最坏情况是下次重发一次）。
    async fn delete_alarm_after_ack(&self, id: i64) {
        let Some(outbox) = &self.outbox else {
            return;
        };
        let outbox_c = outbox.clone();
        let del =
            tokio::task::spawn_blocking(move || outbox_c.blocking_lock().delete_alarm(id)).await;
        match del {
            Ok(Ok(())) => {
                self.metrics
                    .mqtt
                    .alarm_outbox_acked
                    .fetch_add(1, Ordering::Relaxed);
            }
            _ => {
                tracing::warn!(
                    "alarm outbox delete after ack failed (id={}), may redeliver",
                    id
                );
            }
        }
    }

    async fn mark_alarm_attempt(&self, id: i64) {
        let Some(outbox) = &self.outbox else {
            return;
        };
        let outbox_c = outbox.clone();
        let ts = now_ms();
        let _ = tokio::task::spawn_blocking(move || {
            outbox_c.blocking_lock().mark_alarm_attempt(id, ts)
        })
        .await;
    }
}
