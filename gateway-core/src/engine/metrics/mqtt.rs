//! MQTT 北向指标（counter）
//!
//! 取代旧 `Metrics.mqtt_publish_success` / `mqtt_publish_failure` /
//! `mqtt_connack_refused_total` 三个顶层字段。
//!
//! `render` 输出的 HELP/TYPE/样本行与拆分前逐字节一致（Prom 契约不变）。
//! `mqtt_in_flight` 属 Gauge 且语义为「跨模块共享状态」，仍留在 `Metrics` 顶层。

use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

#[derive(Default)]
pub struct MqttMetrics {
    /// 发布成功次数。
    pub publish_success: AtomicU64,
    /// 发布失败次数。
    pub publish_failure: AtomicU64,
    /// R2: ConnAck 被拒次数（鉴权失败 / 服务不可用 / 标识被拒）。
    pub connack_refused: AtomicU64,
    /// X2: outbox 命令通道 (try_send) 满时退化为同步 `spawn_blocking` 持久化的次数。
    ///
    /// `publish.rs` 的正常路径是：
    ///   1) `try_send(OutboxCmd::Persist(msg))` 进命令通道；
    ///   2) `try_send` 失败（通道满）→ `sync_msg = Some(msg)`，后续在
    ///      `spawn_blocking` 里同步写 sqlite。
    ///
    /// 第 2 步退化本身是设计选择（背压超额时立即落盘不让采集侧阻塞），
    /// 但**只能在日志里看到频率**——上一轮 Bug-N1 给 `outbox_degraded_total`
    /// 加了 sqlite open 失败的兜底（不同失败模式），这条通道满到退化路径
    /// 仍未被任何 metric 覆盖。
    ///
    /// 告警示例：
    ///   `rate(gateway_mqtt_outbox_sync_fallback_total[5m]) > 1 for 5m` ——
    /// 表示 outbox task 已成吞吐瓶颈，需调大 outbox capacity 或后端落盘速度。
    pub outbox_sync_fallback: AtomicU64,

    /// outbox 确认（mark_acked）/删除（remove）失败次数。
    ///
    /// 失败意味着该行状态未能推进：mark_acked 失败会让 pending 行残留，
    /// 重启 replay 时重复上报；remove 失败会让已失败批次的行长期占用 outbox。
    /// 旧实现以 `let _ = ...` 完全吞掉错误，现场只能靠「数据重复」反推。
    /// 告警示例：`rate(gateway_mqtt_outbox_confirm_failed_total[5m]) > 0`。
    pub confirm_failed: AtomicU64,

    /// outbox 容量清理（COUNT + DELETE）失败次数。
    ///
    /// 失败意味着超限的 pending 行不会被裁剪：断网 / 端点不可达期间 outbox
    /// 可能无限增长直到磁盘耗尽，而旧实现把错误 `let _ =` 吞掉，现场无感知。
    pub outbox_cleanup_failed: AtomicU64,

    /// outbox 因 pending 超过上限被按最旧删除的行数（数据丢失）。
    ///
    /// 与 webhook 的 `outbox_dropped` 同口径：这一路是容量背压导致的物理删除，
    /// 与「重试用尽」不同，但同样不可恢复，必须可告警。
    pub outbox_dropped: AtomicU64,

    /// 报警点级/系统级事件写入持久化 alarm_outbox 的次数。
    pub alarm_outbox_enqueued: AtomicU64,
    /// 报警事件收到 PubAck 并确认删除的次数。
    pub alarm_outbox_acked: AtomicU64,
    /// 报警事件重试/超时次数（仍保留在 outbox 等待重发）。
    pub alarm_outbox_retry: AtomicU64,
    /// 报警 outbox 因容量上限（10000）/TTL（24h）被淘汰的事件数。
    pub alarm_outbox_dropped: AtomicU64,
    /// alarm_outbox 写库失败后降级为 best-effort 直发的次数。
    pub alarm_outbox_fallback: AtomicU64,

    /// 反向控制：事件循环收到并投递到 worker 的指令数。
    pub command_received: AtomicU64,
    /// 反向控制：指令处理结果（ok / partial / failed / rejected / replayed）。
    pub command_ok: AtomicU64,
    pub command_partial: AtomicU64,
    pub command_failed: AtomicU64,
    pub command_rejected: AtomicU64,
    pub command_replayed: AtomicU64,
    /// 反向控制：队列满/超大被丢弃的指令数。
    pub command_dropped: AtomicU64,
    /// 反向控制：响应发布失败次数。
    pub command_publish_failed: AtomicU64,
}

impl MqttMetrics {
    /// 输出到 Prometheus 文本缓冲区（与拆分前同文案）。
    pub fn render(&self, buf: &mut String) {
        use std::fmt::Write as _;
        let _ = writeln!(
            buf,
            "# HELP gateway_mqtt_publish_total MQTT publish attempts\n\
             # TYPE gateway_mqtt_publish_total counter\n\
             gateway_mqtt_publish_total{{result=\"success\"}} {}\n\
             gateway_mqtt_publish_total{{result=\"failure\"}} {}",
            self.publish_success.load(Ordering::Relaxed),
            self.publish_failure.load(Ordering::Relaxed),
        );
        let _ = writeln!(
            buf,
            "# HELP gateway_mqtt_connack_refused_total MQTT ConnAck refused by broker (auth/permission)\n\
             # TYPE gateway_mqtt_connack_refused_total counter\n\
             gateway_mqtt_connack_refused_total {}",
            self.connack_refused.load(Ordering::Relaxed),
        );
        let fallback = self.outbox_sync_fallback.load(Ordering::Relaxed);
        let _ = writeln!(
            buf,
            "# HELP gateway_mqtt_outbox_sync_fallback_total MQTT outbox task fell back to synchronous sqlite persist (cmd channel full)\n\
             # TYPE gateway_mqtt_outbox_sync_fallback_total counter\n\
             gateway_mqtt_outbox_sync_fallback_total {fallback}"
        );
        let confirm_failed = self.confirm_failed.load(Ordering::Relaxed);
        let _ = writeln!(
            buf,
            "# HELP gateway_mqtt_outbox_confirm_failed_total MQTT outbox mark_acked/remove failed (pending row may remain)\n\
             # TYPE gateway_mqtt_outbox_confirm_failed_total counter\n\
             gateway_mqtt_outbox_confirm_failed_total {confirm_failed}"
        );
        let dropped = self.outbox_dropped.load(Ordering::Relaxed);
        let _ = writeln!(
            buf,
            "# HELP gateway_mqtt_outbox_dropped_total MQTT outbox pending rows dropped by capacity backpressure (data lost)\n\
             # TYPE gateway_mqtt_outbox_dropped_total counter\n\
             gateway_mqtt_outbox_dropped_total {dropped}"
        );
        let cleanup_failed = self.outbox_cleanup_failed.load(Ordering::Relaxed);
        let _ = writeln!(
            buf,
            "# HELP gateway_mqtt_outbox_cleanup_failed_total MQTT outbox enforce_pending_limit failed (pending rows not pruned)\n\
             # TYPE gateway_mqtt_outbox_cleanup_failed_total counter\n\
             gateway_mqtt_outbox_cleanup_failed_total {cleanup_failed}"
        );
        let enqueued = self.alarm_outbox_enqueued.load(Ordering::Relaxed);
        let acked = self.alarm_outbox_acked.load(Ordering::Relaxed);
        let retry = self.alarm_outbox_retry.load(Ordering::Relaxed);
        let dropped = self.alarm_outbox_dropped.load(Ordering::Relaxed);
        let fallback = self.alarm_outbox_fallback.load(Ordering::Relaxed);
        let _ = writeln!(
            buf,
            "# HELP gateway_alarm_outbox_enqueued_total Alarm events persisted to durable alarm outbox\n\
             # TYPE gateway_alarm_outbox_enqueued_total counter\n\
             gateway_alarm_outbox_enqueued_total {enqueued}\n\
             # HELP gateway_alarm_outbox_acked_total Alarm events acknowledged (PubAck) and removed from outbox\n\
             # TYPE gateway_alarm_outbox_acked_total counter\n\
             gateway_alarm_outbox_acked_total {acked}\n\
             # HELP gateway_alarm_outbox_retry_total Alarm event publish retries/timeouts (kept in outbox)\n\
             # TYPE gateway_alarm_outbox_retry_total counter\n\
             gateway_alarm_outbox_retry_total {retry}\n\
             # HELP gateway_alarm_outbox_dropped_total Alarm events dropped by capacity/TTL in outbox\n\
             # TYPE gateway_alarm_outbox_dropped_total counter\n\
             gateway_alarm_outbox_dropped_total {dropped}\n\
             # HELP gateway_alarm_outbox_fallback_total Alarm events falling back to best-effort publish (DB failure)\n\
             # TYPE gateway_alarm_outbox_fallback_total counter\n\
             gateway_alarm_outbox_fallback_total {fallback}"
        );
        let received = self.command_received.load(Ordering::Relaxed);
        let ok = self.command_ok.load(Ordering::Relaxed);
        let partial = self.command_partial.load(Ordering::Relaxed);
        let failed = self.command_failed.load(Ordering::Relaxed);
        let rejected = self.command_rejected.load(Ordering::Relaxed);
        let replayed = self.command_replayed.load(Ordering::Relaxed);
        let dropped = self.command_dropped.load(Ordering::Relaxed);
        let pub_failed = self.command_publish_failed.load(Ordering::Relaxed);
        let _ = writeln!(
            buf,
            "# HELP gateway_mqtt_command_received_total MQTT reverse-control commands received from broker\n\
             # TYPE gateway_mqtt_command_received_total counter\n\
             gateway_mqtt_command_received_total {received}\n\
             # HELP gateway_mqtt_commands_total MQTT reverse-control command results\n\
             # TYPE gateway_mqtt_commands_total counter\n\
             gateway_mqtt_commands_total{{result=\"ok\"}} {ok}\n\
             gateway_mqtt_commands_total{{result=\"partial\"}} {partial}\n\
             gateway_mqtt_commands_total{{result=\"failed\"}} {failed}\n\
             gateway_mqtt_commands_total{{result=\"rejected\"}} {rejected}\n\
             gateway_mqtt_commands_total{{result=\"replayed\"}} {replayed}\n\
             # HELP gateway_mqtt_command_dropped_total MQTT reverse-control commands dropped (queue full/oversize)\n\
             # TYPE gateway_mqtt_command_dropped_total counter\n\
             gateway_mqtt_command_dropped_total {dropped}\n\
             # HELP gateway_mqtt_command_publish_failed_total MQTT reverse-control response publish failures\n\
             # TYPE gateway_mqtt_command_publish_failed_total counter\n\
             gateway_mqtt_command_publish_failed_total {pub_failed}"
        );
    }
}
