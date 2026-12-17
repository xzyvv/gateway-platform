//! 北向多目标 / 场景预设持久化接口
//!
//! - `GET  /api/north/targets`：返回持久化目标（凭据脱敏）与场景预设
//! - `PUT  /api/north/targets`：整表保存，并映射第一条启用的 MQTT / Webhook 目标
//!   到现有 `mqtt` / `webhook` 运行配置节（先落盘 + 单目标生效）
//! - `GET  /api/north/presets` / `PUT /api/north/presets`：自定义场景预设持久化

use super::*;
use crate::web::config_apply::{ConfigWrite, REDACTED_SECRET};
use gateway_core::config::{
    apply_effective_north_targets, validate_north_presets, validate_north_targets,
    NorthPresetConfig, NorthTargetConfig,
};
use serde_json::Value;

#[derive(Debug, serde::Deserialize)]
pub(crate) struct NorthTargetsBody {
    pub targets: Vec<NorthTargetConfig>,
}

#[derive(Debug, serde::Deserialize)]
pub(crate) struct NorthPresetsBody {
    pub presets: Vec<NorthPresetConfig>,
}

fn redact_target_secrets(t: &mut NorthTargetConfig) {
    for key in ["/MQTT/pass", "/Webhook/token"] {
        if let Some(slot) = t.opts.pointer_mut(key) {
            if slot.as_str().is_some_and(|s| !s.is_empty()) {
                *slot = Value::String(REDACTED_SECRET.to_string());
            }
        }
    }
}

fn restore_target_secrets(old: &[NorthTargetConfig], new: &mut [NorthTargetConfig]) {
    for t in new.iter_mut() {
        let Some(prev) = old.iter().find(|o| o.name == t.name) else {
            continue;
        };
        for key in ["/MQTT/pass", "/Webhook/token"] {
            let Some(cur) = t.opts.pointer(key).and_then(Value::as_str) else {
                continue;
            };
            if cur != REDACTED_SECRET {
                continue;
            }
            if let Some(orig) = prev.opts.pointer(key).and_then(Value::as_str) {
                if let Some(slot) = t.opts.pointer_mut(key) {
                    *slot = Value::String(orig.to_string());
                }
            }
        }
    }
}

fn effective_summary(targets: &[NorthTargetConfig]) -> Value {
    let mqtt = targets
        .iter()
        .find(|t| t.on && t.proto == "MQTT")
        .map(|t| t.name.clone());
    let webhook = targets
        .iter()
        .find(|t| t.on && t.proto == "Webhook")
        .map(|t| t.name.clone());
    serde_json::json!({
        "mqtt_target": mqtt,
        "webhook_target": webhook,
        "note": "遵循「先落盘 + 单目标生效」：仅第一条启用的 MQTT 与 Webhook 目标驱动运行时通道，其余目标保存不执行",
    })
}

pub(crate) async fn get_north_targets(
    State(state): State<Arc<AppState>>,
) -> Json<ApiResponse<Value>> {
    let cfg = state.config.load_full();
    let mut targets = cfg.north_targets.clone();
    for t in &mut targets {
        redact_target_secrets(t);
    }
    Json(ApiResponse::ok(serde_json::json!({
        "targets": targets,
        "presets": cfg.north_presets,
        "effective": effective_summary(&cfg.north_targets),
    })))
}

pub(crate) async fn replace_north_targets(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NorthTargetsBody>,
) -> Result<Json<ApiResponse<Value>>, ApiError> {
    let mut incoming = body.targets;
    let errs = validate_north_targets(&incoming);
    if !errs.is_empty() {
        return Err(ApiError::bad_request(format!(
            "北向目标校验失败: {}",
            errs.join("; ")
        )));
    }
    let old_snapshot = state.config.load_full();
    let mut tx = ConfigWrite::begin(&state).await;
    restore_target_secrets(&old_snapshot.north_targets, &mut incoming);
    {
        let cfg = tx.new_cfg();
        cfg.north_targets = incoming.clone();
        apply_effective_north_targets(cfg);
    }
    let mut outcome = tx.commit(&state).await?;
    let effective = effective_summary(&incoming);
    if let Some(name) = effective["webhook_target"].as_str() {
        if outcome.scope.restart_required.contains(&"webhook") {
            outcome.notes.push(format!(
                "Webhook 目标「{name}」已写入配置并启用；Webhook 运行通道需重启网关后建立连接（MQTT 已在线热重载）"
            ));
        }
    }
    if effective["mqtt_target"].is_null() {
        outcome
            .notes
            .push("当前没有启用的 MQTT 目标，运行时 MQTT 通道已停用".to_string());
    }
    if effective["webhook_target"].is_null() {
        outcome
            .notes
            .push("当前没有启用的 Webhook 目标，运行时 Webhook 通道已停用".to_string());
    }
    let fresh = state.config.load_full();
    let mut targets = fresh.north_targets.clone();
    for t in &mut targets {
        redact_target_secrets(t);
    }
    let mut resp = serde_json::json!({
        "status": "ok",
        "targets": targets,
        "effective": effective,
    });
    outcome.apply_to(&mut resp);
    Ok(Json(ApiResponse::ok(resp)))
}

pub(crate) async fn get_north_presets(
    State(state): State<Arc<AppState>>,
) -> Json<ApiResponse<Value>> {
    let cfg = state.config.load_full();
    Json(ApiResponse::ok(serde_json::json!({
        "presets": cfg.north_presets,
    })))
}

pub(crate) async fn replace_north_presets(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NorthPresetsBody>,
) -> Result<Json<ApiResponse<Value>>, ApiError> {
    let presets = body.presets;
    let errs = validate_north_presets(&presets);
    if !errs.is_empty() {
        return Err(ApiError::bad_request(format!(
            "场景预设校验失败: {}",
            errs.join("; ")
        )));
    }
    let mut tx = ConfigWrite::begin(&state).await;
    tx.new_cfg().north_presets = presets.clone();
    tx.commit(&state).await?;
    Ok(Json(ApiResponse::ok(serde_json::json!({
        "status": "ok",
        "presets": presets,
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(name: &str) -> NorthTargetConfig {
        NorthTargetConfig {
            name: name.into(),
            opts: serde_json::json!({"MQTT": {"pass": "secret"}, "Webhook": {"token": "tok"}}),
            ..Default::default()
        }
    }

    #[test]
    fn redact_and_restore_round_trip_keeps_secrets() {
        let old = vec![t("a")];
        let mut shown = old.clone();
        for x in &mut shown {
            redact_target_secrets(x);
        }
        assert_eq!(
            shown[0].opts.pointer("/MQTT/pass").unwrap(),
            REDACTED_SECRET
        );
        assert_eq!(
            shown[0].opts.pointer("/Webhook/token").unwrap(),
            REDACTED_SECRET
        );
        restore_target_secrets(&old, &mut shown);
        assert_eq!(shown[0].opts.pointer("/MQTT/pass").unwrap(), "secret");
        assert_eq!(shown[0].opts.pointer("/Webhook/token").unwrap(), "tok");
    }
}
