//! Webhook 北向指标（counter）
//!
//! 取代旧 `Metrics.webhook_publish_success` / `webhook_publish_failure` /
//! `webhook_data_lost_total` / `webhook_giveup_total` 四个顶层字段。
//! `render` 输出与拆分前逐字节一致。

use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

#[derive(Default)]
pub struct WebhookMetrics {
    /// 投递成功（已进入重试队列）次数。
    pub publish_success: AtomicU64,
    /// 投递失败（可重试）次数。
    pub publish_failure: AtomicU64,
    /// r79-OBX1：进入不可自动恢复路径的**批次数**（4xx 永久失败、重试用尽、
    /// 序列化失败、内存缓冲淘汰、停机残留），运维须立即介入。
    ///
    /// 注意单位是批次/事件，不是点位；点位数量见 [`Self::lost_points`]。
    /// 4xx 永久失败与重试用尽都会删除 outbox 行，属于永久丢失。
    pub data_lost: AtomicU64,
    /// r80-WH5：已知点数的丢失累计值（序列化失败、缓冲淘汰、停机残留）。
    /// 与 `data_lost` 分开统计，避免面板把"批次"和"点"混成一个数。
    pub lost_points: AtomicU64,
    /// r80-WH5：HTTP 已 2xx 确认、但 outbox 行删除失败次数。
    /// 不丢数据，但残留行会让后续 flush 重复上报，必须告警。
    pub outbox_remove_failed: AtomicU64,
    /// r79-OBX1：重试用尽（MAX_WEBHOOK_ATTEMPTS）后放弃、outbox 行被删除次数。
    pub giveup: AtomicU64,
    /// r15-WH4：outbox pending 超上限时按最旧物理删除的行数（数据丢失）。
    /// 与 giveup 分开：这一路是**背压丢弃**，端点可能完全健康，只是下游消费不过来。
    pub outbox_dropped: AtomicU64,
}

impl WebhookMetrics {
    /// 输出到 Prometheus 文本缓冲区（与拆分前同文案）。
    pub fn render(&self, buf: &mut String) {
        use std::fmt::Write as _;
        let _ = writeln!(
            buf,
            "# HELP gateway_webhook_publish_total Webhook publish attempts\n\
             # TYPE gateway_webhook_publish_total counter\n\
             gateway_webhook_publish_total{{result=\"success\"}} {}\n\
             gateway_webhook_publish_total{{result=\"failure\"}} {}",
            self.publish_success.load(Ordering::Relaxed),
            self.publish_failure.load(Ordering::Relaxed),
        );
        let _ = writeln!(
            buf,
            "# HELP gateway_webhook_data_lost_total Webhook batches entering non-recoverable paths \
             (4xx permanent failure, retry exhausted, serialize failure, buffer eviction, shutdown leftovers); \
             unit is batches, not points\n\
             # TYPE gateway_webhook_data_lost_total counter\n\
             gateway_webhook_data_lost_total {}",
            self.data_lost.load(Ordering::Relaxed),
        );
        let _ = writeln!(
            buf,
            "# HELP gateway_webhook_lost_points_total Webhook points lost where the point count is known \
             (serialize failure, buffer eviction, shutdown leftovers)\n\
             # TYPE gateway_webhook_lost_points_total counter\n\
             gateway_webhook_lost_points_total {}",
            self.lost_points.load(Ordering::Relaxed),
        );
        let _ = writeln!(
            buf,
            "# HELP gateway_webhook_outbox_remove_failed_total Acked Webhook messages whose outbox row \
             could not be deleted; residual rows cause duplicate re-POST\n\
             # TYPE gateway_webhook_outbox_remove_failed_total counter\n\
             gateway_webhook_outbox_remove_failed_total {}",
            self.outbox_remove_failed.load(Ordering::Relaxed),
        );
        let _ = writeln!(
            buf,
            "# HELP gateway_webhook_giveup_total Webhook messages dropped after exhausting retries\n\
             # TYPE gateway_webhook_giveup_total counter\n\
             gateway_webhook_giveup_total {}",
            self.giveup.load(Ordering::Relaxed),
        );
        let _ = writeln!(
            buf,
            "# HELP gateway_webhook_outbox_dropped_total Webhook pending rows dropped by outbox backpressure\n\
             # TYPE gateway_webhook_outbox_dropped_total counter\n\
             gateway_webhook_outbox_dropped_total {}",
            self.outbox_dropped.load(Ordering::Relaxed),
        );
    }
}
