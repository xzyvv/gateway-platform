//! 系统 API 处理函数（从 system.rs 拆分）

use super::*;

pub(crate) fn redact_config_secrets(value: &mut serde_json::Value) {
    redact_secrets_at(value, "");
}

/// GET 响应脱敏：把敏感字段值替换为占位符 [`crate::web::config_apply::REDACTED_SECRET`]。
///
/// P0-2/P0-3：allow_anon_read 默认开启，匿名请求也能读到配置；
/// 这些字段在内存中已是明文（decrypt_config_secrets 解密），不外泄。
/// 占位值由保存路径还原（config_apply::restore_redacted_secrets）。
///
/// 字段清单是**唯一来源** [`gateway_core::config::sensitive_field_paths`]，
/// 与 `config_apply::restore_redacted_secrets` 共用；`webhook.headers` 为动态键
/// Map，按 [`gateway_core::config::SENSITIVE_SECRET_HEADERS_PATH`] 单独处理。
///
/// 在 `prefix` 下按清单脱敏；`prefix` 形如 `"/northbound"`（把 mqtt /
/// webhook 挂在 `/northbound` 下的嵌套布局复用同一清单）。
pub(crate) fn redact_secrets_at(value: &mut serde_json::Value, prefix: &str) {
    use crate::web::config_apply::REDACTED_SECRET;
    for rel in gateway_core::config::sensitive_field_paths() {
        let path = format!("{}{}", prefix, rel);
        if let Some(slot) = value.pointer_mut(&path) {
            if slot.is_string() {
                *slot = serde_json::Value::String(REDACTED_SECRET.to_string());
            }
        }
    }
    // Bug: webhook.headers 是 `HashMap<String, String>`（常装 Authorization 等凭据），
    // 不属于上面的「字符串字段」白名单，旧实现会明文回传。它是对象而非字符串，
    // 需逐项脱敏：保留键名、把值替换为占位符，保存时由
    // `config_apply::restore_redacted_secrets` 按键还原。
    let headers_path = format!(
        "{}{}",
        prefix,
        gateway_core::config::SENSITIVE_SECRET_HEADERS_PATH
    );
    if let Some(serde_json::Value::Object(headers)) = value.pointer_mut(&headers_path) {
        for (_name, v) in headers.iter_mut() {
            if v.is_string() {
                *v = serde_json::Value::String(REDACTED_SECRET.to_string());
            }
        }
    }
    // P0-3: OPC UA Client 凭据藏在 `buses[]` 数组项里，无法用静态 JSON Pointer 表达，
    // 与 webhook.headers 同理逐项脱敏；保存时由
    // `config_apply::restore_redacted_secrets` 按 `port_name` 匹配还原。
    //
    // 带前缀的布局只有北向通道挂在 `/northbound` 下，`buses` 恒在根层级；
    // 因此除带前缀路径外，还要固定处理根 `/buses`（prefix 为空时两者相同，跳过重复）。
    redact_buses_secrets(value, &format!("{}/buses", prefix));
    if !prefix.is_empty() {
        redact_buses_secrets(value, "/buses");
    }
    // 北向目标 / 预设：`opts` 里的 MQTT pass / Webhook token 同样藏在数组项里，
    // 逐项脱敏；保存时由 `config_apply::restore_redacted_secrets` 按名称还原。
    for array_path in ["/north_targets", "/north_presets"] {
        redact_north_array_secrets(value, array_path);
        if !prefix.is_empty() {
            redact_north_array_secrets(value, &format!("{}{}", prefix, array_path));
        }
    }
    // 多用户账号的 password_hash 藏在 `web.users[]` 数组项里，逐项脱敏；
    // 保存时由 `config_apply::restore_redacted_secrets` 按 username 匹配还原。
    redact_web_users_secrets(value, "/web/users");
    if !prefix.is_empty() {
        redact_web_users_secrets(value, &format!("{}/web/users", prefix));
    }
}

/// 对 `web.users[]` 逐项脱敏 `password_hash`。
fn redact_web_users_secrets(value: &mut serde_json::Value, users_path: &str) {
    use crate::web::config_apply::REDACTED_SECRET;
    if let Some(serde_json::Value::Array(users)) = value.pointer_mut(users_path) {
        for user in users.iter_mut() {
            if let Some(v) = user.get_mut("password_hash") {
                if v.is_string() {
                    *v = serde_json::Value::String(REDACTED_SECRET.to_string());
                }
            }
        }
    }
}

/// 对指定 `north_targets` / `north_presets` 数组路径逐项脱敏 `opts` 凭据。
fn redact_north_array_secrets(value: &mut serde_json::Value, array_path: &str) {
    if let Some(serde_json::Value::Array(items)) = value.pointer_mut(array_path) {
        for item in items.iter_mut() {
            if let Some(opts) = item.get_mut("opts") {
                crate::web::config_apply::redact_north_opts_secrets(opts);
            }
        }
    }
}

/// 对指定 `buses` 数组路径逐项脱敏 OPC UA 用户名/密码（见 [`redact_secrets_at`]）。
fn redact_buses_secrets(value: &mut serde_json::Value, buses_path: &str) {
    use crate::web::config_apply::REDACTED_SECRET;
    if let Some(serde_json::Value::Array(buses)) = value.pointer_mut(buses_path) {
        for bus in buses.iter_mut() {
            let Some(opcua) = bus.get_mut("opcua").and_then(|v| v.as_object_mut()) else {
                continue;
            };
            for key in ["username", "password"] {
                if let Some(v) = opcua.get_mut(key) {
                    if v.is_string() {
                        *v = serde_json::Value::String(REDACTED_SECRET.to_string());
                    }
                }
            }
        }
    }
}

/// `GET /api/config` 查询参数（D-01：并入原 `/api/config/export` 的明文导出能力）。
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct ConfigQuery {
    /// 是否返回明文凭据（默认 false）。为 true 时要求主 token 认证并落审计。
    #[serde(default)]
    pub include_secrets: bool,
}

/// GET /api/config
///
/// P2-2：与其余 API 一致使用 [`ApiResponse`] 信封。旧实现直接返回裸配置对象，
/// 前端 `request` 拦截器还得出「有没有 code 字段」来猜是否解包，外部脚本/网关
/// 联调也各写一套判断；统一信封后调用方只读 `data`。
///
/// D-01：原 `/api/config/export` 与本端点载荷逐字节等价，仅多一个 `include_secrets`
/// 分支，故合并为一个端点。默认**脱敏**（见 [`redact_config_secrets`]）；
/// `?include_secrets=true` 返回明文，仅主 token 可用（灾备迁移等场景），并落审计。
pub(crate) async fn get_config(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(q): axum::extract::Query<ConfigQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    let cfg = state.config.load_full();
    let mut value = serde_json::to_value(&*cfg)
        .map_err(|e| ApiError::internal(format!("serialize config failed: {}", e)))?;
    if q.include_secrets {
        crate::web::api::config::handlers::ensure_primary_token(
            &state,
            &headers,
            "config.plaintext",
        )?;
    } else {
        redact_config_secrets(&mut value);
    }
    Ok(Json(ApiResponse::ok(value)))
}

pub(crate) async fn post_config(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(new_config): Json<GatewayConfig>,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    // A5: 串行化整个热重载流程，防止并发配置更新交错产生半旧状态
    let _reload_guard = state.config.config_reload_lock.lock().await;
    let old = state.config.load_full();
    // P0 提权门禁：整份配置可覆盖 web.api_token，须主 token
    crate::web::config_apply::ensure_system_secrets_allowed(&state, &headers, &old, &new_config)?;

    // 2-5. 展开设备模板 + 落盘 + 热重载（E 批起落盘前置：save → reload → store → notify）
    //      统一走 config_apply，消除与 restart_service 的重复实现。
    //      effective 为还原脱敏占位后的真实配置：web 变更判定必须基于它，
    //      否则前端回传的 "********" 会被误报 web 配置已变更。
    let (mut outcome, effective) =
        crate::web::config_apply::persist_then_apply(&state, &old, &new_config).await?;

    // 热重载指标由 `config_apply::persist_then_apply` 内部的 `record_reload_attempt`
    // 统一计数（与 succeeded / rejected 配套）；这里再 `inc_config_reload()` 会对
    // 同一次保存重复 +1 `config_reload_total`，看板上的「热更次数」虚增。

    // 6. Web 配置变更说明（基于真实生效配置比较，避免脱敏占位值造成误判）
    //    监听地址 / CORS / 限流 / 实时缓冲容量在启动期固化，其余鉴权字段由中间件动态读取。
    let web_changed = old.web != effective.web;
    if web_changed {
        if outcome.scope.restart_required.contains(&"web") {
            outcome.notes.push(
                "web config changed: requires gateway restart to take effect \
                 (listen_addr / cors_origins / rate_limit_per_sec / realtime_buffer are bound at startup)"
                    .to_string(),
            );
        } else {
            outcome.notes.push(
                "web config updated online (api_token / allow_anon_read / users take effect immediately)"
                    .to_string(),
            );
        }
    }

    let mut resp = serde_json::json!({"status": "ok"});
    outcome.apply_to(&mut resp);
    Ok(Json(ApiResponse::ok(resp)))
}

pub(crate) async fn get_version() -> impl IntoResponse {
    Json(VersionInfo {
        version: env!("CARGO_PKG_VERSION"),
        build_time: option_env!("BUILD_TIME").unwrap_or("unknown"),
        git_hash: option_env!("GIT_HASH").unwrap_or("unknown"),
    })
}
