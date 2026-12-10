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
/// webhook / cellular 挂在 `/northbound` 下的嵌套布局复用同一清单）。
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
    // OPC UA Server 用户名/密码用户列表同理是动态数组：脱敏 `password`，
    // 保存时由 `config_apply::restore_redacted_secrets` 按 username 匹配还原。
    // 与 buses 相同，带前缀的布局把 opcua 挂在 `/northbound` 下，完整配置在根层级。
    redact_opcua_users_secrets(value, &format!("{}/opcua/users", prefix));
    if !prefix.is_empty() {
        redact_opcua_users_secrets(value, "/opcua/users");
    }
}

/// 对指定 `opcua.users` 数组路径逐项脱敏 `password`（见 [`redact_secrets_at`]）。
///
/// `username` 不是凭据（同时是 OPC UA user token id），保留明文以便前端回显与
/// 保存时按用户名匹配还原密码。
fn redact_opcua_users_secrets(value: &mut serde_json::Value, users_path: &str) {
    use crate::web::config_apply::REDACTED_SECRET;
    if let Some(serde_json::Value::Array(users)) = value.pointer_mut(users_path) {
        for user in users.iter_mut() {
            if let Some(v) = user.get_mut("password") {
                if v.is_string() {
                    *v = serde_json::Value::String(REDACTED_SECRET.to_string());
                }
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
    // 1.5 v2.0 license 配额校验（点位/协议/北向）—— 在变更前拦截超限保存
    // 统一走 config_apply::check_config_quota，与其余写端点（persist_then_apply）共用同一实现。
    // 结构完整性校验（D1）已收敛到 config_apply::persist_then_apply 内部统一执行。
    crate::web::config_apply::check_config_quota(&state, &new_config)?;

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

/// 计算两份配置的字段级差异（供 config_diff 使用）
pub(crate) fn config_field_diffs(old: &GatewayConfig, new: &GatewayConfig) -> Vec<String> {
    // DD-21：比较序列化后的**全部顶层小节**，不再手写 15 个字段。
    // 旧实现漏掉 convert_rules / self_heal / queue / sim_consumer / point_trash /
    // license / schema_version 等，这些小节改了也永远显示「无变化」。
    // 遍历序列化结果还能在以后新增小节时自动覆盖，无需再维护白名单。
    let (Ok(old_v), Ok(new_v)) = (serde_json::to_value(old), serde_json::to_value(new)) else {
        // 序列化失败说明配置不可用，按「全部变化」保守处理，避免误报无变化。
        return vec!["*".to_string()];
    };
    let old_obj = old_v.as_object();
    let new_obj = new_v.as_object();
    let mut keys: Vec<&String> = old_obj
        .into_iter()
        .flat_map(|m| m.keys())
        .chain(new_obj.into_iter().flat_map(|m| m.keys()))
        .collect();
    keys.sort_unstable();
    keys.dedup();
    keys.into_iter()
        .filter(|k| old_obj.and_then(|m| m.get(*k)) != new_obj.and_then(|m| m.get(*k)))
        .cloned()
        .collect()
}

/// 配置差异对比：比较提交的配置与当前内存配置，返回差异字段
pub(crate) async fn config_diff(
    State(state): State<Arc<AppState>>,
    Json(new_config): Json<GatewayConfig>,
) -> Result<impl IntoResponse, ApiError> {
    let old = state.config.load_full();
    let diffs = config_field_diffs(&old, &new_config);
    Ok(Json(serde_json::json!({
        "changed_fields": diffs,
        "has_changes": !diffs.is_empty(),
    })))
}

#[cfg(test)]
mod field_diffs_tests {
    use super::*;

    /// DD-21 回归：旧白名单之外的小节（schema_version / sim_consumer /
    /// convert_rules / queue …）发生变化也必须被识别为「有变化」。
    #[test]
    fn detects_sections_outside_legacy_whitelist() {
        let old = GatewayConfig::default();
        let mut new = old.clone();
        new.schema_version = old.schema_version + 1;
        assert_eq!(
            config_field_diffs(&old, &new),
            vec!["schema_version".to_string()]
        );
        assert!(
            config_field_diffs(&old, &old.clone()).is_empty(),
            "相同配置不应报告差异"
        );
    }
}
