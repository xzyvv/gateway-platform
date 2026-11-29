//! B 组调试增强端点：蜂窝状态、透传会话、北向统一状态、磁盘健康历史。
//!
//! 从 `status.rs` 拆出（C24 行数预算），行为不变。

use super::super::*;

/// B3: 蜂窝网络状态
/// CellularManager 未注入时返回 enabled=false 占位
pub(crate) async fn cellular_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    // 4G 拨号依赖 pppd，仅 Linux 支持；非 Linux 只运行 monitor/failover。
    // 显式回传该能力，避免前端把「配置已启用」误当作「可拨号上网」。
    let dial_supported = cfg!(target_os = "linux");
    let platform = std::env::consts::OS;
    match &state.platform.cellular {
        Some(m) => Json(serde_json::json!({
            "enabled": true,
            "dial_supported": dial_supported,
            "platform": platform,
            "status": m.status(),
            "link_state": m.link_state(),
        })),
        None => Json(serde_json::json!({
            "enabled": false,
            "dial_supported": dial_supported,
            "platform": platform,
            "status": serde_json::Value::Null,
            "link_state": serde_json::Value::Null,
        })),
    }
}

/// B11: 透传会话查看
/// 返回 MqttPacketPassthrough 的活跃会话快照
pub(crate) async fn passthrough_sessions(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match &state.south.passthrough {
        Some(m) => Json(serde_json::json!({
            "enabled": true,
            "sessions": m.list_sessions(),
        })),
        None => Json(serde_json::json!({
            "enabled": false,
            "sessions": Vec::<serde_json::Value>::new(),
        })),
    }
}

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
    let mqtt_connected = match state.north.gateway.mqtt() {
        Some(m) => m.is_connected(),
        None => false,
    };
    let mqtt_circuit_open = match state.north.gateway.mqtt() {
        Some(m) => m.is_circuit_open(),
        None => false,
    };
    let queue_len = state.south.queue.len().await;
    // outbox 真实待发量：按协议分桶 + 全量合计。死信箱不可用（Noop）时降级为 0，
    // 只影响积压展示，不阻断状态页；数据队列长度另作 data_queue_length 下发。
    let dead = &state.north.dead_letter;
    let mqtt_pending = dead.pending_count(Some("mqtt")).await.unwrap_or(0);
    let http_pending = dead.pending_count(Some("http")).await.unwrap_or(0);
    let total_pending = dead.pending_count(None).await.unwrap_or(0);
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
    let mqtt_health = find("mqtt");
    let mqtt_last_error = mqtt_health.and_then(|c| c.last_error.clone());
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
            // 第 1 期冗余收口：原独立端点 `/api/north/servers` 并入本响应。
            servers: state
                .north
                .north_servers
                .iter()
                .map(|srv| NorthServerInfo {
                    name: srv.name().to_string(),
                    running: srv.is_running(),
                })
                .collect(),
        },
        &state.platform.metrics,
    ))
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
