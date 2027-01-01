//! MQTT 反向控制调试接口。
//!
//! - `GET  /api/mqtt/command/status`：返回当前反向控制配置、连接/订阅与最近指令健康状态
//! - `POST /api/mqtt/command/debug`：默认本地注入走同一命令管线（不经过 MQTT 网络）；
//!   `?mode=broker` 时经 Broker 环回（发布到指令主题 → 订阅收到 → worker 处理 → 响应回执）。
//!
//! 说明：本地注入用于验证命令契约与写链路；Broker 环回用于验证真实订阅/发布/ACL 全链路。

use super::*;
use gateway_core::config::MQTT_COMMAND_TTL_MAX_MS;
use gateway_core::north::mqtt::{
    MAX_COMMAND_PAYLOAD_BYTES, SUPPORTED_COMMAND_OPERATIONS, SUPPORTED_COMMAND_VERSIONS,
};

/// 调试接口查询参数。
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct MqttCommandDebugQuery {
    /// local（默认）| broker（经 Broker 环回）
    #[serde(default)]
    pub mode: Option<String>,
}

/// 查询反向控制配置与运行状态。
pub(crate) async fn mqtt_command_status(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let config = state.config.load_full();
    let cmd = &config.mqtt.command;
    let client = state.north.gateway.mqtt();
    let connected = client.as_ref().map(|c| c.is_connected()).unwrap_or(false);
    let subscribed = client
        .as_ref()
        .map(|c| c.command_subscribed())
        .unwrap_or(false);
    let subscribe_error = client.as_ref().and_then(|c| c.command_subscribe_error());
    let last_command = client.as_ref().map(|c| c.command_health());
    // 网关当前时间（毫秒）：调试面板据此校正浏览器与网关的时钟偏差，
    // 避免浏览器时钟落后超过 TTL 时指令被误判 EXPIRED。
    let server_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Json(serde_json::json!({
        "enabled": cmd.enabled,
        "mqtt_enabled": config.mqtt.enabled,
        "connected": connected,
        "subscribed": subscribed,
        "subscribe_error": subscribe_error,
        "server_ts": server_ts,
        "gateway_id": config.mqtt.effective_gateway_id(),
        "command_topic": config.mqtt.command_topic(),
        "response_topic": config.mqtt.command_response_topic(),
        "qos": cmd.qos,
        "default_ttl_ms": cmd.default_ttl_ms,
        "max_writes": cmd.max_writes,
        "supported_versions": SUPPORTED_COMMAND_VERSIONS,
        "supported_operations": SUPPORTED_COMMAND_OPERATIONS,
        "max_payload_bytes": MAX_COMMAND_PAYLOAD_BYTES,
        "dedup_window_ms": MQTT_COMMAND_TTL_MAX_MS,
        /* 去重/幂等缓存目前仅在进程内，重启后失效；调用方需据此决定重试策略 */
        "dedup_persistent": false,
        "allowed_operators": cmd.allowed_operators,
        "last_command": last_command,
    }))
}

/// 指令调试：本地注入（默认）或 Broker 环回（`?mode=broker`）。
pub(crate) async fn mqtt_command_debug(
    State(state): State<Arc<AppState>>,
    Query(query): Query<MqttCommandDebugQuery>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let config = state.config.load_full();
    if !config.mqtt.enabled || !config.mqtt.command.enabled {
        return Err(ApiError::bad_request(
            "MQTT 反向控制未启用：请先在北向配置的 MQTT 目标中启用 MQTT 上报与反向控制并保存",
        ));
    }
    let client = state
        .north
        .gateway
        .mqtt()
        .ok_or_else(|| ApiError::bad_request("MQTT 客户端尚未初始化"))?;
    if !body.is_object() {
        return Err(ApiError::bad_request("指令请求体必须是 JSON 对象"));
    }
    let mode = query
        .mode
        .as_deref()
        .unwrap_or("local")
        .trim()
        .to_ascii_lowercase();
    if !matches!(mode.as_str(), "" | "local" | "broker") {
        return Err(ApiError::bad_request(format!(
            "未知调试模式 \"{mode}\"（仅支持 local / broker）"
        )));
    }
    let payload = serde_json::to_vec(&body)
        .map_err(|e| ApiError::bad_request(format!("指令序列化失败: {e}")))?;
    let resp = if mode == "broker" {
        client
            .broker_loopback_command(&payload)
            .await
            .map_err(ApiError::bad_request)?
    } else {
        client.simulate_command(&payload).await
    };
    serde_json::to_value(resp)
        .map(Json)
        .map_err(|e| ApiError::internal(format!("指令响应序列化失败: {e}")))
}
