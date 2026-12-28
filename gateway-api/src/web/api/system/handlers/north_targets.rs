//! 北向多目标 / 场景预设持久化接口
//!
//! - `PUT /api/north/targets`：整表保存，并映射第一条启用的 MQTT / Webhook 目标
//!   到现有 `mqtt` / `webhook` 运行配置节（先落盘 + 单目标生效）
//! - `PUT /api/north/presets`：自定义场景预设持久化
//!
//! 读取统一走 `GET /api/config` 的 `north_targets` / `north_presets` 快照。

use super::*;
use crate::web::config_apply::ConfigWrite;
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
    crate::web::config_apply::redact_north_opts_secrets(&mut t.opts);
}

fn restore_target_secrets(old: &[NorthTargetConfig], new: &mut [NorthTargetConfig]) {
    // 与 config_apply::restore_redacted_secrets 共用同一实现：名称 → 端点唯一 → 单目标重命名兜底，
    // 多目标删除+改名不再无条件按下标还原，避免旧凭据串到新目标。
    crate::web::config_apply::restore_north_target_secrets(old, new);
}

fn redact_preset_secrets(p: &mut NorthPresetConfig) {
    crate::web::config_apply::redact_north_opts_secrets(&mut p.opts);
}

fn restore_preset_secrets(old: &[NorthPresetConfig], new: &mut [NorthPresetConfig]) {
    crate::web::config_apply::restore_north_preset_secrets(old, new);
}

/// 保存前处理北向目标：先按旧值还原脱敏占位，再做校验。
///
/// 顺序不能颠倒：`GET` 响应会把 `/Webhook/header` 整体脱敏成 `"********"`，
/// 若先校验，严格 header 行检查（必须含 `:`）会把占位符判成非法 header，
/// 导致「带回显配置原样保存」失败；同时旧配置必须来自已加锁的事务快照。
fn prepare_north_targets(
    old: &[NorthTargetConfig],
    incoming: Vec<NorthTargetConfig>,
) -> Result<Vec<NorthTargetConfig>, ApiError> {
    let mut targets = incoming;
    restore_target_secrets(old, &mut targets);
    let errs = validate_north_targets(&targets);
    if errs.is_empty() {
        Ok(targets)
    } else {
        Err(ApiError::bad_request(format!(
            "北向目标校验失败: {}",
            errs.join("; ")
        )))
    }
}

fn prepare_north_presets(
    old: &[NorthPresetConfig],
    incoming: Vec<NorthPresetConfig>,
) -> Result<Vec<NorthPresetConfig>, ApiError> {
    let mut presets = incoming;
    restore_preset_secrets(old, &mut presets);
    let errs = validate_north_presets(&presets);
    if errs.is_empty() {
        Ok(presets)
    } else {
        Err(ApiError::bad_request(format!(
            "场景预设校验失败: {}",
            errs.join("; ")
        )))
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

/// N14：Webhook 已接入在线热重载，启用/修改时明确告知无需重启；
/// 停用/删除由下方「当前没有启用的 Webhook 目标，运行时 Webhook 通道已停用」统一提示。
fn webhook_reload_note(webhook_applied: bool, webhook_target: Option<&str>) -> Option<String> {
    if !webhook_applied {
        return None;
    }
    webhook_target.map(|name| format!("Webhook 目标「{name}」已在线生效（热重载，无需重启）"))
}

/// 方案 2：MQTT 保存不再强制等待 Broker 可达，配置落盘后由客户端在后台连接并自动重连。
fn mqtt_reload_note(mqtt_applied: bool, mqtt_target: Option<&str>) -> Option<String> {
    if !mqtt_applied {
        return None;
    }
    mqtt_target.map(|name| {
        format!(
            "MQTT 目标「{name}」已保存并在后台连接 Broker；暂不可达时会自动重连，连接状态与最近错误见「运行状态」"
        )
    })
}

pub(crate) async fn replace_north_targets(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NorthTargetsBody>,
) -> Result<Json<ApiResponse<Value>>, ApiError> {
    let mut tx = ConfigWrite::begin(&state).await;
    let incoming = prepare_north_targets(&tx.old().north_targets, body.targets)?;
    {
        let cfg = tx.new_cfg();
        cfg.north_targets = incoming.clone();
        apply_effective_north_targets(cfg);
    }
    let mut outcome = tx.commit(&state).await?;
    let effective = effective_summary(&incoming);
    let mqtt_applied = outcome.scope.applied.contains(&"mqtt");
    let webhook_applied = outcome.scope.applied.contains(&"webhook");
    if let Some(note) = webhook_reload_note(webhook_applied, effective["webhook_target"].as_str()) {
        // 前端保存提示只展示首条 note：中文热重载提示置顶，避免用户只看到底层英文 note
        outcome.notes.insert(0, note);
    }
    if let Some(note) = mqtt_reload_note(mqtt_applied, effective["mqtt_target"].as_str()) {
        outcome.notes.insert(0, note);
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
    if let (Some(mqtt_name), Some(_)) = (
        effective["mqtt_target"].as_str(),
        effective["webhook_target"].as_str(),
    ) {
        outcome.notes.push(format!(
            "同时启用 MQTT 与 Webhook 时，上报策略与上报周期以 MQTT 目标「{mqtt_name}」为准"
        ));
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

pub(crate) async fn replace_north_presets(
    State(state): State<Arc<AppState>>,
    Json(body): Json<NorthPresetsBody>,
) -> Result<Json<ApiResponse<Value>>, ApiError> {
    let mut tx = ConfigWrite::begin(&state).await;
    let presets = prepare_north_presets(&tx.old().north_presets, body.presets)?;
    tx.new_cfg().north_presets = presets.clone();
    tx.commit(&state).await?;
    let mut shown = presets;
    for p in &mut shown {
        redact_preset_secrets(p);
    }
    Ok(Json(ApiResponse::ok(serde_json::json!({
        "status": "ok",
        "presets": shown,
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::config_apply::REDACTED_SECRET;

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

    #[test]
    fn restore_after_rename_falls_back_to_same_index() {
        let old = vec![t("old-name")];
        let mut renamed = vec![t("new-name")];
        for x in &mut renamed {
            redact_target_secrets(x);
        }
        restore_target_secrets(&old, &mut renamed);
        assert_eq!(
            renamed[0].opts.pointer("/MQTT/pass").unwrap(),
            "secret",
            "重命名后占位符不得覆盖真实凭据"
        );
        assert_eq!(renamed[0].opts.pointer("/Webhook/token").unwrap(), "tok");
    }

    /// 回归：GET 返回脱敏后的 targets（Webhook header 变成 "********"）再原样 PUT，
    /// 必须先还原旧 header 再校验，否则严格 header 校验会把占位符当非法行拒绝保存。
    #[test]
    fn prepare_targets_restores_redacted_header_before_validation() {
        let mut target = t("t1");
        target.proto = "Webhook".into();
        target.on = true;
        target.host = "10.0.0.5".into();
        target.port = "8080".into();
        target.send = serde_json::json!({"timeout": "5000", "retry": "2"});
        target.opts = serde_json::json!({
            "Webhook": {
                "path": "/hook",
                "auth": "Token",
                "token": "tok",
                "header": "X-Src: gw\nY: z"
            }
        });
        let old = vec![target];
        let mut incoming = old.clone();
        for x in &mut incoming {
            redact_target_secrets(x);
        }
        assert_eq!(
            incoming[0].opts.pointer("/Webhook/header").unwrap(),
            REDACTED_SECRET
        );
        let prepared = match prepare_north_targets(&old, incoming) {
            Ok(v) => v,
            Err(_) => panic!("还原脱敏 header 后应通过校验"),
        };
        assert_eq!(
            prepared[0].opts.pointer("/Webhook/header").unwrap(),
            "X-Src: gw\nY: z"
        );
        assert_eq!(prepared[0].opts.pointer("/Webhook/token").unwrap(), "tok");
    }

    /// 回归 F6：旧列表 [A, B] 删除 A 并把 B 重命名为 C 时，C 应按端点命中 B 的凭据，
    /// 绝不能退回下标 0 把已删除 A 的密码串到 C 上。
    #[test]
    fn restore_after_delete_and_rename_does_not_use_deleted_sibling_secret() {
        let mut a = t("A");
        a.proto = "MQTT".into();
        a.host = "10.0.0.1".into();
        a.port = "1883".into();
        a.opts = serde_json::json!({"MQTT": {"pass": "secret-a"}});
        let mut b = t("B");
        b.proto = "MQTT".into();
        b.host = "10.0.0.2".into();
        b.port = "1883".into();
        b.opts = serde_json::json!({"MQTT": {"pass": "secret-b"}});
        let old = vec![a, b];
        let mut c = t("C");
        c.proto = "MQTT".into();
        c.host = "10.0.0.2".into();
        c.port = "1883".into();
        c.opts = serde_json::json!({"MQTT": {"pass": REDACTED_SECRET}});
        let mut new = vec![c];
        restore_target_secrets(&old, &mut new);
        assert_eq!(
            new[0].opts.pointer("/MQTT/pass").unwrap(),
            "secret-b",
            "删除 A 并重命名 B 为 C 后，C 应继承 B 的凭据而不是已删除 A 的凭据"
        );
    }

    /// 回归 N1：删除+改名导致端点匹配歧义或匹配不到旧项时，占位符不得作为字面量凭据落盘。
    #[test]
    fn restore_clears_unmatched_placeholders_instead_of_saving_literal_stars() {
        let mut a = t("A");
        a.proto = "MQTT".into();
        a.host = "10.0.0.1".into();
        a.port = "1883".into();
        a.opts = serde_json::json!({"MQTT": {"pass": "secret-a"}});
        let mut b = t("B");
        b.proto = "MQTT".into();
        b.host = "10.0.0.1".into();
        b.port = "1883".into();
        b.opts = serde_json::json!({"MQTT": {"pass": "secret-b"}});
        let old = vec![a, b];
        let mut c = t("C");
        c.proto = "MQTT".into();
        c.host = "10.0.0.1".into();
        c.port = "1883".into();
        c.opts = serde_json::json!({"MQTT": {"pass": REDACTED_SECRET}});
        let mut new = vec![c];
        restore_target_secrets(&old, &mut new);
        assert_eq!(
            new[0].opts.pointer("/MQTT/pass").unwrap(),
            "",
            "端点歧义无法还原时应清空占位符，不能把 ******** 当密码保存"
        );

        let mut x = t("X");
        x.proto = "Webhook".into();
        x.host = "10.0.0.2".into();
        x.port = "8080".into();
        x.opts = serde_json::json!({"Webhook": {"token": "tok"}});
        let mut z = t("Z");
        z.proto = "Webhook".into();
        z.host = "10.0.0.4".into();
        z.port = "8080".into();
        z.opts = serde_json::json!({"Webhook": {"token": "tok-z"}});
        let old2 = vec![x, z];
        let mut y = t("Y");
        y.proto = "Webhook".into();
        y.host = "10.0.0.3".into();
        y.port = "8080".into();
        y.opts = serde_json::json!({"Webhook": {"token": REDACTED_SECRET}});
        let mut new2 = vec![y];
        restore_target_secrets(&old2, &mut new2);
        assert_eq!(
            new2[0].opts.pointer("/Webhook/token").unwrap(),
            "",
            "改名且改端点无法匹配时应清空占位符"
        );
    }

    #[test]
    fn preset_restore_after_id_change_falls_back_to_same_index() {
        let mk = |id: &str| NorthPresetConfig {
            id: id.into(),
            name: "p".into(),
            opts: serde_json::json!({"MQTT": {"pass": "psecret"}}),
            ..Default::default()
        };
        let old = vec![mk("p1")];
        let mut changed = vec![mk("p2")];
        for p in &mut changed {
            redact_preset_secrets(p);
        }
        restore_preset_secrets(&old, &mut changed);
        assert_eq!(
            changed[0].opts.pointer("/MQTT/pass").unwrap(),
            "psecret",
            "预设 id 变更后占位符不得覆盖真实凭据"
        );
    }

    #[test]
    fn webhook_reload_note_reports_online_without_restart() {
        assert!(webhook_reload_note(false, Some("hook-a")).is_none());
        assert!(webhook_reload_note(true, None).is_none());
        let enabled = webhook_reload_note(true, Some("hook-a")).expect("note");
        assert!(enabled.contains("在线生效"), "{enabled}");
        assert!(enabled.contains("无需重启"), "{enabled}");
        assert!(!enabled.contains("需重启网关"), "{enabled}");
    }

    /// 方案 2：MQTT 保存成功提示必须说明「已保存 + 后台连接/自动重连 + 运行状态查看」，
    /// 不再把 Broker 暂不可达当成保存失败。
    #[test]
    fn mqtt_reload_note_reports_saved_and_background_reconnect() {
        assert!(mqtt_reload_note(false, Some("mqtt-a")).is_none());
        assert!(mqtt_reload_note(true, None).is_none());
        let enabled = mqtt_reload_note(true, Some("mqtt-a")).expect("note");
        assert!(enabled.contains("已保存"), "{enabled}");
        assert!(enabled.contains("后台连接"), "{enabled}");
        assert!(enabled.contains("自动重连"), "{enabled}");
        assert!(enabled.contains("运行状态"), "{enabled}");
        assert!(!enabled.contains("失败"), "{enabled}");
    }
}
