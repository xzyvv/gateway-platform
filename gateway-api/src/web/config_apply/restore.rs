//! 敏感配置脱敏占位值与保存前还原（GET /api/config ↔ POST /api/config round-trip）。

use gateway_core::config::GatewayConfig;

/// GET 响应中敏感配置字段的脱敏占位值（P0-2/P0-3 修复）。
///
/// 前端拿到占位值后原样回传、保存路径在此**还原为旧值**，实现
/// 「显示脱敏 + 不触碰即保留」；用户把字段**清空**（空串 / null）才是
/// 真正清除凭据（如 MQTT「留空=匿名连接」），不做还原。
pub(crate) const REDACTED_SECRET: &str = "********";

pub(crate) fn is_redacted_secret(s: &str) -> bool {
    s == REDACTED_SECRET
}

fn restore_secret_opt(old: &Option<String>, new: &mut Option<String>) {
    if new.as_deref().is_some_and(is_redacted_secret) {
        *new = old.clone();
    }
}

/// 北向目标 / 预设 `opts` 凭据的脱敏（GET /api/config 与专用目标接口共用）。
///
/// 路径清单来自 `gateway_core::config::NORTH_OPTS_SECRET_POINTERS`，与落盘加密
/// （`crypto::secret`）同源；值为非空字符串才替换，空串语义仍是「无凭据」。
pub(crate) fn redact_north_opts_secrets(opts: &mut serde_json::Value) {
    for pointer in gateway_core::config::NORTH_OPTS_SECRET_POINTERS {
        if let Some(slot) = opts.pointer_mut(pointer) {
            if slot.as_str().is_some_and(|s| !s.is_empty()) {
                *slot = serde_json::Value::String(REDACTED_SECRET.to_string());
            }
        }
    }
}

/// [`redact_north_opts_secrets`] 的逆操作：占位符回填旧值，其余原样保留。
pub(crate) fn restore_north_opts_secrets(old: &serde_json::Value, new: &mut serde_json::Value) {
    for pointer in gateway_core::config::NORTH_OPTS_SECRET_POINTERS {
        let is_placeholder = new
            .pointer(pointer)
            .and_then(|v| v.as_str())
            .is_some_and(is_redacted_secret);
        if !is_placeholder {
            continue;
        }
        if let Some(orig) = old.pointer(pointer).and_then(|v| v.as_str()) {
            if let Some(slot) = new.pointer_mut(pointer) {
                *slot = serde_json::Value::String(orig.to_string());
            }
        }
    }
}

/// 保存前把 new 中被脱敏的敏感字段还原为 old 的实际值。
///
/// 字段集合与 `system::handlers::config::redact_config_secrets` 共用唯一来源
/// [`gateway_core::config::sensitive_field_paths`]（静态路径）；`webhook.headers`
/// 是动态键 Map，两侧均按 [`gateway_core::config::SENSITIVE_SECRET_HEADERS_PATH`]
/// 逐键处理。新增含密字段时只改清单，并由本模块的 round-trip 测试守护两侧覆盖一致。
pub(crate) fn restore_redacted_secrets(old: &GatewayConfig, new: &mut GatewayConfig) {
    if let (Some(o), Some(n)) = (&old.web, &mut new.web) {
        if is_redacted_secret(&n.api_token) {
            n.api_token = o.api_token.clone();
        }
        if is_redacted_secret(&n.password_hash) {
            n.password_hash = o.password_hash.clone();
        }
        // 多用户账号：按 username 匹配还原 password_hash（用户名匹配不到时退回同下标），
        // 避免前端原样回传脱敏占位符覆盖真实哈希。
        for (i, user) in n.users.iter_mut().enumerate() {
            if !is_redacted_secret(&user.password_hash) {
                continue;
            }
            let old_user = o
                .users
                .iter()
                .find(|u| u.username == user.username)
                .or_else(|| o.users.get(i));
            if let Some(old_user) = old_user {
                user.password_hash = old_user.password_hash.clone();
            }
        }
    }
    restore_secret_opt(&old.mqtt.username, &mut new.mqtt.username);
    restore_secret_opt(&old.mqtt.password, &mut new.mqtt.password);
    // Bug: webhook.headers 逐项脱敏（见 system::handlers::config::redact_config_secrets），
    // 保存时按键还原：键名保留，值为占位符即回填旧值；旧配置无此键则保持前端原样输入。
    if let (Some(o), Some(n)) = (&old.webhook, &mut new.webhook) {
        for (name, v) in n.headers.iter_mut() {
            if is_redacted_secret(v) {
                if let Some(orig) = o.headers.get(name) {
                    *v = orig.clone();
                }
            }
        }
    }
    // P0-3: buses[].opcua 凭据按 **port_name** 匹配还原（数组下标在前端增删总线后不稳定）。
    // 匹配不到同名旧总线时退回同下标旧项，避免前端仅调整顺序时凭据被占位符覆盖；
    // 两者都找不到（新增总线却回传占位符）则保持输入，交由校验/用户修正。
    for (i, bus) in new.buses.iter_mut().enumerate() {
        let Some(new_opcua) = bus.opcua.as_mut() else {
            continue;
        };
        let old_opcua = old
            .buses
            .iter()
            .find(|b| b.port_name == bus.port_name)
            .or_else(|| old.buses.get(i))
            .and_then(|b| b.opcua.as_ref());
        let Some(old_opcua) = old_opcua else {
            continue;
        };
        restore_secret_opt(&old_opcua.username, &mut new_opcua.username);
        restore_secret_opt(&old_opcua.password, &mut new_opcua.password);
    }
    // 北向目标 / 预设：`opts` 凭据按名称匹配还原（数组下标随前端排序不稳定）；
    // 名称匹配不到时退回同下标旧项，避免仅调整顺序时凭据被占位符覆盖。
    for (i, t) in new.north_targets.iter_mut().enumerate() {
        let old_opts = old
            .north_targets
            .iter()
            .find(|o| o.name == t.name)
            .or_else(|| old.north_targets.get(i))
            .map(|o| o.opts.clone());
        if let Some(old_opts) = old_opts {
            restore_north_opts_secrets(&old_opts, &mut t.opts);
        }
    }
    for (i, p) in new.north_presets.iter_mut().enumerate() {
        let old_opts = old
            .north_presets
            .iter()
            .find(|o| !p.id.is_empty() && o.id == p.id)
            .or_else(|| old.north_presets.get(i))
            .map(|o| o.opts.clone());
        if let Some(old_opts) = old_opts {
            restore_north_opts_secrets(&old_opts, &mut p.opts);
        }
    }
}
