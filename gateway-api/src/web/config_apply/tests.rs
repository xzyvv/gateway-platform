use super::*;
use crate::web::api::redact_config_secrets;
use gateway_core::config::{
    sensitive_field_paths, BusConfig, NorthPresetConfig, NorthTargetConfig, OpcUaClientConfig,
    WebConfig, WebhookConfig, NORTH_OPTS_SECRET_POINTERS, SENSITIVE_SECRET_HEADERS_PATH,
};
use std::collections::HashMap;

/// 一份所有敏感字段都已填真实值的配置（相当于脱敏前的 GET 响应来源）。
fn sample_config() -> GatewayConfig {
    let mut cfg = GatewayConfig::default();

    let web = WebConfig {
        api_token: "real-web-token".to_string(),
        password_hash: "real-password-hash".to_string(),
        users: vec![gateway_core::config::WebUser {
            id: "u1".to_string(),
            username: "operator1".to_string(),
            display_name: "操作员".to_string(),
            role_id: gateway_core::config::UserRole::Operator,
            enabled: true,
            password_hash: "real-user-password-hash".to_string(),
            created_at: 0,
            last_login_at: None,
        }],
        ..Default::default()
    };
    cfg.web = Some(web);

    cfg.mqtt.username = Some("real-mqtt-username".to_string());
    cfg.mqtt.password = Some("real-mqtt-password".to_string());

    let webhook = WebhookConfig {
        headers: HashMap::from([(
            "Authorization".to_string(),
            "real-webhook-authorization".to_string(),
        )]),
        ..Default::default()
    };
    cfg.webhook = Some(webhook);

    // P0-3：总线级 OPC UA 凭据（数组内字段，脱敏/还原单独处理）。
    cfg.buses = vec![BusConfig {
        port_name: "opcua_1".to_string(),
        protocol: "opcua".to_string(),
        opcua: Some(OpcUaClientConfig {
            auth: "username".to_string(),
            username: Some("real-opcua-username".to_string()),
            password: Some("real-opcua-password".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    }];

    // 北向目标 / 预设：凭据藏在 opts.MQTT.pass / opts.Webhook.token 里。
    cfg.north_targets = vec![NorthTargetConfig {
        name: "t1".to_string(),
        opts: serde_json::json!({
            "MQTT": {"user": "real-north-mqtt-user", "pass": "real-north-mqtt-pass"},
            "Webhook": {
                "token": "real-north-webhook-token",
                "header": "Authorization: Bearer real-north-webhook-header"
            }
        }),
        ..Default::default()
    }];
    cfg.north_presets = vec![NorthPresetConfig {
        id: "preset-1".to_string(),
        opts: serde_json::json!({
            "MQTT": {"user": "real-preset-mqtt-user", "pass": "real-preset-mqtt-pass"},
            "Webhook": {
                "token": "real-preset-webhook-token",
                "header": "X-Api-Key: real-preset-webhook-header"
            }
        }),
        ..Default::default()
    }];

    cfg
}

/// 样本 JSON 中所有真实凭据值（静态路径 + webhook.headers 逐键）。
fn secret_values(original: &serde_json::Value) -> Vec<String> {
    let mut values: Vec<String> = sensitive_field_paths()
        .iter()
        .filter_map(|p| {
            original
                .pointer(p)
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .collect();
    if let Some(headers) = original
        .pointer(SENSITIVE_SECRET_HEADERS_PATH)
        .and_then(|v| v.as_object())
    {
        values.extend(
            headers
                .values()
                .filter_map(|v| v.as_str().map(str::to_string)),
        );
    }
    // 多用户账号 password_hash（数组路径，非静态清单）。
    if let Some(users) = original.pointer("/web/users").and_then(|v| v.as_array()) {
        for user in users {
            if let Some(hash) = user.get("password_hash").and_then(|v| v.as_str()) {
                values.push(hash.to_string());
            }
        }
    }
    // P0-3：buses[].opcua 用户名/密码（数组路径，非静态清单）。
    if let Some(buses) = original.get("buses").and_then(|v| v.as_array()) {
        for bus in buses {
            if let Some(opcua) = bus.get("opcua").and_then(|v| v.as_object()) {
                values.extend(
                    ["username", "password"]
                        .iter()
                        .filter_map(|k| opcua.get(*k).and_then(|v| v.as_str()).map(str::to_string)),
                );
            }
        }
    }
    // 北向目标 / 预设 opts 凭据（数组路径，非静态清单）。
    for array_key in ["north_targets", "north_presets"] {
        if let Some(items) = original.get(array_key).and_then(|v| v.as_array()) {
            for item in items {
                if let Some(opts) = item.get("opts") {
                    values.extend(NORTH_OPTS_SECRET_POINTERS.iter().filter_map(|p| {
                        opts.pointer(p).and_then(|v| v.as_str()).map(str::to_string)
                    }));
                }
            }
        }
    }
    values
}

/// 清单快照：这是脱敏与还原的唯一来源，任何增删都必须同步更新本测试与
/// round-trip 样本（样本缺字段会让 round-trip 断言直接失败）。
#[test]
fn sensitive_field_paths_are_single_source_snapshot() {
    let expected: &[&str] = &[
        "/web/api_token",
        "/web/password_hash",
        "/mqtt/username",
        "/mqtt/password",
    ];
    assert_eq!(sensitive_field_paths(), expected);
}

/// `redact_secrets_at` 的 `/northbound` 前缀分支必须同时覆盖根层级 `buses`，
/// 否则带该前缀的导出仍会带出 OPC UA 明文凭据。
#[test]
fn project_prefix_redaction_covers_root_buses() {
    let old = sample_config();
    let mut value = serde_json::to_value(&old).expect("serialize sample config");
    crate::web::api::redact_secrets_at(&mut value, "/northbound");
    for key in ["username", "password"] {
        assert_eq!(
            value
                .pointer(&format!("/buses/0/opcua/{key}"))
                .and_then(|v| v.as_str()),
            Some(REDACTED_SECRET),
            "工程导出（/northbound 前缀）未脱敏 buses[].opcua.{key}"
        );
    }
}

/// round-trip 不变性：脱敏 → 原样回传 → 还原后，所有敏感字段恢复原值，
/// 且脱敏结果不含任何原始凭据明文。
///
/// 该断言表驱动自 `sensitive_field_paths()`：
/// - 清单新增路径但还原侧未实现 → 第 3 步失败；
/// - 还原侧多处理了清单外字段 → 第 2 步「脱敏后不得含明文」失败。
#[test]
fn redact_then_restore_round_trip_keeps_all_sensitive_fields() {
    let old = sample_config();
    let original = serde_json::to_value(&old).expect("serialize sample config");

    // 1) 脱敏：清单内每个路径都变为占位符
    let mut redacted = original.clone();
    redact_config_secrets(&mut redacted);
    for path in sensitive_field_paths() {
        assert_eq!(
            redacted.pointer(path).and_then(|v| v.as_str()),
            Some(REDACTED_SECRET),
            "敏感路径 {path} 未被脱敏（清单与样本不一致？）"
        );
    }
    let headers = redacted
        .pointer(SENSITIVE_SECRET_HEADERS_PATH)
        .and_then(|v| v.as_object())
        .expect("样本应含 webhook.headers");
    for (name, v) in headers {
        assert_eq!(
            v.as_str(),
            Some(REDACTED_SECRET),
            "webhook.headers.{name} 未被脱敏"
        );
    }
    for key in ["username", "password"] {
        assert_eq!(
            redacted
                .pointer(&format!("/buses/0/opcua/{key}"))
                .and_then(|v| v.as_str()),
            Some(REDACTED_SECRET),
            "buses[].opcua.{key} 未被脱敏"
        );
    }
    for array_path in ["/north_targets/0/opts", "/north_presets/0/opts"] {
        for pointer in NORTH_OPTS_SECRET_POINTERS {
            assert_eq!(
                redacted
                    .pointer(&format!("{array_path}{pointer}"))
                    .and_then(|v| v.as_str()),
                Some(REDACTED_SECRET),
                "{array_path}{pointer} 未被脱敏"
            );
        }
    }
    // 2) 脱敏后的 JSON 不得再出现任何原始凭据明文
    let redacted_text = redacted.to_string();
    for value in secret_values(&original) {
        assert!(
            !redacted_text.contains(&value),
            "脱敏后仍出现原始凭据 {value}"
        );
    }

    // 3) 模拟前端原样回传（占位符反序列化为 typed config），再走保存路径还原
    let mut submitted: GatewayConfig =
        serde_json::from_value(redacted).expect("deserialize redacted config");
    restore_redacted_secrets(&old, &mut submitted);
    let restored = serde_json::to_value(&submitted).expect("serialize restored config");

    for path in sensitive_field_paths() {
        assert_eq!(
            restored.pointer(path),
            original.pointer(path),
            "敏感路径 {path} 往返后未恢复原值"
        );
    }
    assert_eq!(
        restored.pointer(SENSITIVE_SECRET_HEADERS_PATH),
        original.pointer(SENSITIVE_SECRET_HEADERS_PATH),
        "webhook.headers 往返后未恢复原值"
    );
    for key in ["username", "password"] {
        assert_eq!(
            restored.pointer(&format!("/buses/0/opcua/{key}")),
            original.pointer(&format!("/buses/0/opcua/{key}")),
            "buses[].opcua.{key} 往返后未恢复原值"
        );
    }
    for array_path in ["/north_targets/0/opts", "/north_presets/0/opts"] {
        for pointer in NORTH_OPTS_SECRET_POINTERS {
            assert_eq!(
                restored.pointer(&format!("{array_path}{pointer}")),
                original.pointer(&format!("{array_path}{pointer}")),
                "{array_path}{pointer} 往返后未恢复原值"
            );
        }
    }
    // 非敏感字段不受脱敏/还原影响
    assert_eq!(
        restored.pointer("/web/username"),
        original.pointer("/web/username")
    );
}

/// `validate_all` 看不到模板库，手工点位与 devices 展开出的点位可能撞名。
/// 队列去重索引不含 device_id，撞名会在同批次互相覆盖 → 必须在落盘前拒绝。
#[test]
fn expanded_point_ids_must_be_unique_across_sources() {
    let manual = PointConfig {
        id: "device_pt".into(),
        ..Default::default()
    };
    let from_template = PointConfig {
        id: "device_pt".into(),
        ..Default::default()
    };
    let mqtt = GatewayConfig::default().mqtt;
    let errs =
        gateway_core::config::validate_expanded_points(&[manual, from_template], 1, &mqtt, &[]);
    assert!(
        errs.iter().any(|e| e.contains("重复")),
        "手工点位与模板展开点位撞名必须被拒，实际: {errs:?}"
    );

    let distinct = vec![
        PointConfig {
            id: "manual_pt".into(),
            ..Default::default()
        },
        PointConfig {
            id: "template_pt".into(),
            protocol: "modbus".into(),
            address_num: Some(0),
            interval: 5,
            ..Default::default()
        },
    ];
    assert!(
        gateway_core::config::validate_expanded_points(&distinct, 1, &mqtt, &[]).is_empty(),
        "不同 id 应通过"
    );
}

// ===== P0 提权门禁：系统级凭据字段变更须主 token =====

/// 前端回传占位符（未触碰凭据）不得被判为变更，否则每次保存都要主 token。
#[test]
fn redacted_web_secrets_are_not_treated_as_change() {
    let old = sample_config();
    let mut new = old.clone();
    if let Some(w) = new.web.as_mut() {
        w.api_token = "********".to_string();
        w.password_hash = "********".to_string();
    }
    let mut effective = new.clone();
    restore_redacted_secrets(&old, &mut effective);
    assert!(
        !system_secrets_changed(&old, &effective),
        "回传占位符经还原后应与旧值一致"
    );
}

/// 真实改写 api_token / password_hash / allow_anon_read 必须被识别为变更。
#[test]
fn real_web_secret_changes_are_detected() {
    let old = sample_config();
    for mutate in [
        |w: &mut WebConfig| w.api_token = "attacker-token".to_string(),
        |w: &mut WebConfig| w.password_hash = "attacker-hash".to_string(),
        |w: &mut WebConfig| w.allow_anon_read = !w.allow_anon_read,
    ] {
        let mut new = old.clone();
        if let Some(w) = new.web.as_mut() {
            mutate(w);
        }
        assert!(
            system_secrets_changed(&old, &new),
            "系统级凭据变更必须触发主 token 门禁"
        );
    }
}

/// 登录身份 / 默认凭据 / Cookie Secure / 会话策略 / 监听与跨域边界等
/// Web 动态鉴权字段变更同样必须触发主 token 门禁。
#[test]
fn web_auth_and_session_security_fields_are_detected() {
    let old = sample_config();
    let mutations: Vec<fn(&mut WebConfig)> = vec![
        |w| w.username = "attacker".to_string(),
        |w| w.allow_default_token = !w.allow_default_token,
        |w| w.cookie_secure = Some(true),
        |w| w.session_idle_secs = w.session_idle_secs.saturating_add(60),
        |w| w.session_abs_secs = w.session_abs_secs.saturating_add(60),
        |w| w.session_persist = !w.session_persist,
        |w| w.cors_origins = Some(vec!["*".to_string()]),
        |w| w.listen_addr = "0.0.0.0:8080".to_string(),
    ];
    for (i, mutate) in mutations.into_iter().enumerate() {
        let mut new = old.clone();
        if let Some(w) = new.web.as_mut() {
            mutate(w);
        }
        assert!(
            system_secrets_changed(&old, &new),
            "第 {i} 个 Web 安全字段变更必须触发主 token 门禁"
        );
    }
}

/// 非安全类 Web 调优字段（realtime_buffer）变更不应误触发主 token 门禁。
#[test]
fn non_security_web_tuning_does_not_trigger_primary_token_gate() {
    let old = sample_config();
    let mut new = old.clone();
    if let Some(w) = new.web.as_mut() {
        w.realtime_buffer = w.realtime_buffer.saturating_add(1);
    }
    assert!(!system_secrets_changed(&old, &new));
}

/// 非系统字段（如点位）变更不应触发门禁。
#[test]
fn non_secret_changes_do_not_trigger_primary_token_gate() {
    let old = sample_config();
    let mut new = old.clone();
    new.points
        .push(gateway_core::config::PointConfig::default());
    assert!(!system_secrets_changed(&old, &new));
}

/// 整份配置入口必须接入门禁（文本契约，防止新增入口漏接）。
#[test]
fn all_whole_config_entrypoints_call_primary_token_gate() {
    let system_src = include_str!("../api/system/handlers/config.rs");
    let gate_count = system_src.matches("ensure_system_secrets_allowed").count();
    assert!(
        gate_count >= 1,
        "POST /api/config 必须校验主 token（实际 {gate_count} 处）"
    );
}

/// 北向目标映射条件：目标列表变化，或存在启用目标时必须重新映射；
/// 与加载/体检路径同口径，避免启用目标时直接编辑 mqtt 分节造成双源漂移。
#[test]
fn north_target_mapping_condition_matches_loader_and_report() {
    let base = GatewayConfig::default();
    // 无变化且无启用目标：不映射
    assert!(!should_apply_north_target_mapping(&base, &base.clone()));

    let off = GatewayConfig {
        north_targets: vec![NorthTargetConfig::default()],
        ..Default::default()
    };
    assert!(!should_apply_north_target_mapping(&off, &off.clone()));

    // 目标列表变化（即使全 off）：映射以停用对应通道
    assert!(should_apply_north_target_mapping(&base, &off));

    // 目标列表未变但目标处于启用状态：每轮保存都按目标重映射
    let on = GatewayConfig {
        north_targets: vec![NorthTargetConfig {
            on: true,
            ..Default::default()
        }],
        ..Default::default()
    };
    assert!(should_apply_north_target_mapping(&on, &on.clone()));
}
