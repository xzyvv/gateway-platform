//! 北向统一状态与磁盘健康历史端点。
//!
//! 从 `status.rs` 拆出（C24 行数预算），行为不变。

use super::super::*;

/// C1: 北向服务统一状态页
/// 聚合所有上行通道（MQTT/Webhook）的启用状态、连接状态、队列积压，
/// 对应网关核心使命"上传到数据库"：一眼看清数据上行链路是否健康。
///
/// 响应结构与前端 NorthStatus.vue 对齐。
/// - channels[].extra：通道专属字段（broker/circuit_open/success_count/...）
/// - aggregated：跨通道汇总统计（通道数/已连接数/队列积压/上行消息总数）
pub(crate) async fn north_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.config.load_full();
    let mqtt_enabled = cfg.mqtt.enabled;
    // 直接取当前运行中的 MQTT 客户端：热重载替换客户端后，启动时注册到
    // north_dispatcher 的旧 status source 不会自动更新，不能用它判断 MQTT 状态。
    let mqtt_client = state.north.gateway.mqtt();
    let mqtt_connected = mqtt_client
        .as_ref()
        .map(|m| m.is_connected())
        .unwrap_or(false);
    let mqtt_circuit_open = mqtt_client
        .as_ref()
        .map(|m| m.is_circuit_open())
        .unwrap_or(false);
    let mqtt_last_error = mqtt_client.as_ref().and_then(|m| m.last_error());
    let queue_len = state.south.queue.len().await;
    // outbox 真实待发量：按协议分桶 + 全量合计。统计不可用（Noop）时降级为 0，
    // 只影响积压展示，不阻断状态页；数据队列长度另作 data_queue_length 下发。
    let outbox = &state.north.outbox;
    let mqtt_data_pending = outbox.pending_count(Some("mqtt")).await.unwrap_or(0);
    let mqtt_alarm_pending = outbox.alarm_pending_count().await.unwrap_or(0);
    let http_data_pending = outbox.pending_count(Some("http")).await.unwrap_or(0);
    let http_alarm_pending = outbox.pending_count(Some("http_alarm")).await.unwrap_or(0);
    let shared_total_pending = outbox.pending_count(None).await.unwrap_or(0);
    let (mqtt_pending, http_pending, total_pending) = north_pending_totals(
        mqtt_data_pending,
        mqtt_alarm_pending,
        http_data_pending,
        http_alarm_pending,
        shared_total_pending,
    );
    let webhook_enabled = cfg.webhook.as_ref().map(|w| w.enabled).unwrap_or(false);
    let webhook_url = cfg
        .webhook
        .as_ref()
        .map(|w| w.url.clone())
        .unwrap_or_default();

    // N-7：各 connector 的真实 health()（不再由配置推断）。
    // 配置已启用但连接器未注册（如 outbox 打开失败）时，如实报「未连接 + 原因」，
    // 避免状态页把故障通道显示成「已启用」而不暴露问题。
    let connectors = state.north.north_dispatcher.connector_status();
    let find = |name: &str| connectors.iter().find(|c| c.name == name);
    let (webhook_connected, webhook_last_error) = match find("webhook") {
        Some(c) => (Some(c.connected), c.last_error.clone()),
        None if webhook_enabled => (
            Some(false),
            Some("connector not initialized (see gateway startup logs)".to_string()),
        ),
        None => (None, None),
    };

    // RealtimeBus 按消费端类别统计的 Lagged 丢批（north / websocket / alarm）。
    // 同一份快照同时供旧字段（north）与按类别展开的新字段使用，避免口径漂移。
    let lagged = state.south.realtime_bus.lagged_counts();

    let metrics = &state.platform.metrics;
    let wh_success = metrics
        .webhook
        .publish_success
        .load(std::sync::atomic::Ordering::Relaxed);
    let wh_failure = metrics
        .webhook
        .publish_failure
        .load(std::sync::atomic::Ordering::Relaxed);
    let mqtt_success = metrics
        .mqtt
        .publish_success
        .load(std::sync::atomic::Ordering::Relaxed);

    Json(build_north_status_json(
        &NorthStatusParams {
            mqtt_enabled,
            mqtt_connected,
            mqtt_circuit_open,
            mqtt_last_error,
            mqtt_broker: cfg.mqtt.broker.clone(),
            webhook_enabled,
            webhook_connected,
            webhook_last_error,
            webhook_url,
            wh_success,
            wh_failure,
            queue_len,
            mqtt_pending,
            http_pending,
            total_pending,
            mqtt_success,
            // N-7：把实时广播丢帧接入状态响应，Ops 可在页面/接口直接看到背压缺口。
            lagged_dropped_batches: lagged.north,
            lagged_by_consumer: lagged,
        },
        &state.platform.metrics,
    ))
}

/// N22：按通道汇总待发量。Webhook 报警走共享 outbox 的 `http_alarm` 协议分桶，
/// MQTT 报警在独立 `alarm_outbox` 表；通道值与总积压都必须计入这两类报警积压。
fn north_pending_totals(
    mqtt_data: i64,
    mqtt_alarm: i64,
    http_data: i64,
    http_alarm: i64,
    shared_total: i64,
) -> (i64, i64, i64) {
    (
        mqtt_data + mqtt_alarm,
        http_data + http_alarm,
        shared_total + mqtt_alarm,
    )
}

/// D10: 磁盘健康趋势历史
/// 返回最近 N 条磁盘剩余空间采样，对应网关核心使命"暂存数据"。
/// 本地存储承载待上传数据，磁盘空间趋势直接决定数据能否安全暂存。
pub(crate) async fn disk_health_history(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let samples = state.platform.disk_history.list();
    Json(serde_json::json!({
        "samples": samples,
        "count": samples.len(),
    }))
}

#[cfg(test)]
mod pending_tests {
    use super::north_pending_totals;

    /// N22：Webhook 通道待发量必须含 `http_alarm`，MQTT 通道与总积压必须含 `alarm_outbox`。
    #[test]
    fn pending_totals_include_alarm_queues() {
        // mqtt 数据 3 + 报警 2，http 数据 1 + 报警 4，共享 outbox 合计 10（含 http 与 http_alarm）
        let (mqtt, http, total) = north_pending_totals(3, 2, 1, 4, 10);
        assert_eq!(mqtt, 5, "MQTT 待发量应包含 alarm_outbox");
        assert_eq!(http, 5, "Webhook 待发量应包含 http_alarm");
        assert_eq!(total, 12, "总积压应额外包含 MQTT alarm_outbox");

        let (mqtt, http, total) = north_pending_totals(0, 0, 0, 0, 0);
        assert_eq!((mqtt, http, total), (0, 0, 0));
    }
}
