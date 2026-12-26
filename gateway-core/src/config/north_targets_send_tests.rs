//! 北向目标「测点上送节奏」：批量上送周期 → 运行配置映射与校验回归。
//!
//! 旧的 `send.reportMode` / `ptChange` / `ptTrig` / `ptDead` / `ptFallback`
//! 已下线：上报策略下沉到点位级 `ReportPolicy`；旧字段忽略不激活、不报错。

use serde_json::{json, Value};

use super::{
    apply_effective_north_targets, validate_north_targets, GatewayConfig, MqttConfig,
    NorthTargetConfig,
};

fn mqtt_target(on: bool, send: Value) -> NorthTargetConfig {
    NorthTargetConfig {
        name: "mqtt-main".into(),
        proto: "MQTT".into(),
        host: "192.168.1.10".into(),
        port: "1883".into(),
        on,
        opts: json!({"MQTT": {
            "topic": "factory/data",
            "auth": "匿名",
            "tls": "不加密"
        }}),
        send,
        ..Default::default()
    }
}

#[test]
fn ui_cycle_maps_to_runtime_mqtt_publish_interval() {
    let mut cfg = GatewayConfig {
        north_targets: vec![mqtt_target(
            true,
            json!({"ptCycle": "60", "reportMode": "snapshot"}),
        )],
        ..Default::default()
    };
    assert!(validate_north_targets(&cfg.north_targets).is_empty());

    apply_effective_north_targets(&mut cfg);
    assert!(cfg.mqtt.enabled);
    assert_eq!(cfg.mqtt.publish_interval, 60);
    // 旧的 reportMode 已下线：不激活任何全局快照行为，默认仍为 full_detail
    assert_eq!(
        cfg.reporting.default_policy.strategy,
        crate::config::ReportStrategy::FullDetail
    );
}

#[test]
fn numeric_cycle_overrides_existing_interval_and_ignores_report_mode() {
    let mut cfg = GatewayConfig {
        mqtt: MqttConfig {
            publish_interval: 5,
            ..Default::default()
        },
        north_targets: vec![mqtt_target(
            true,
            json!({"ptCycle": 15, "reportMode": "stream"}),
        )],
        ..Default::default()
    };
    assert!(validate_north_targets(&cfg.north_targets).is_empty());

    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.publish_interval, 15);
}

#[test]
fn missing_send_fields_preserve_existing_mqtt_values() {
    let mut cfg = GatewayConfig {
        mqtt: MqttConfig {
            publish_interval: 30,
            ..Default::default()
        },
        north_targets: vec![mqtt_target(true, json!({"timeout": "5000", "retry": "2"}))],
        ..Default::default()
    };
    assert!(validate_north_targets(&cfg.north_targets).is_empty());

    apply_effective_north_targets(&mut cfg);
    assert!(cfg.mqtt.enabled);
    assert_eq!(cfg.mqtt.publish_interval, 30, "旧目标缺 ptCycle 时保留原值");
}

#[test]
fn valid_cycle_boundaries_are_accepted() {
    for send in [
        json!({"ptCycle": "1"}),
        json!({"ptCycle": "86400"}),
        json!({"ptCycle": 1}),
        json!({"ptCycle": 86400}),
    ] {
        let t = mqtt_target(true, send.clone());
        let errs = validate_north_targets(&[t]);
        assert!(errs.is_empty(), "合法 send 应通过校验: {send} -> {errs:?}");
    }
}

#[test]
fn legacy_send_fields_are_ignored_not_validated() {
    for send in [
        json!({"reportMode": "latest"}),
        json!({"reportMode": 1}),
        json!({"ptChange": true, "ptTrig": "a", "ptDead": 1, "ptFallback": "x"}),
    ] {
        let t = mqtt_target(true, send.clone());
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.is_empty(),
            "已下线字段应忽略不激活: {send} -> {errs:?}"
        );
    }
}

#[test]
fn invalid_cycle_is_rejected() {
    for send in [
        json!({"ptCycle": "0"}),
        json!({"ptCycle": "86401"}),
        json!({"ptCycle": "abc"}),
        json!({"ptCycle": true}),
    ] {
        let t = mqtt_target(true, send.clone());
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.iter().any(|e| e.contains("ptCycle")),
            "非法 ptCycle 必须被拒: {send} -> {errs:?}"
        );
    }
}

fn webhook_target(on: bool, send: Value) -> NorthTargetConfig {
    NorthTargetConfig {
        name: "hook-main".into(),
        proto: "Webhook".into(),
        host: "10.0.0.5".into(),
        port: "8080".into(),
        on,
        opts: json!({"Webhook": {"path": "/api/energy", "auth": "匿名", "tls": "HTTP（不加密）"}}),
        send,
        ..Default::default()
    }
}

#[test]
fn webhook_only_target_cycle_maps_to_mqtt_publish_interval_and_validates() {
    let mut cfg = GatewayConfig {
        mqtt: MqttConfig {
            publish_interval: 5,
            ..Default::default()
        },
        north_targets: vec![webhook_target(
            true,
            json!({
                "ptCycle": "60",
                "reportStrategy": "window_aggregate",
                "reportWindow": "300",
                "reportFunc": "avg"
            }),
        )],
        ..Default::default()
    };
    assert!(validate_north_targets(&cfg.north_targets).is_empty());
    apply_effective_north_targets(&mut cfg);
    assert!(!cfg.mqtt.enabled, "仅 Webhook 启用时 MQTT 通道保持停用");
    assert_eq!(
        cfg.mqtt.publish_interval, 60,
        "仅 Webhook 启用时上报周期也必须映射到策略节拍"
    );
    assert_eq!(
        cfg.reporting.default_policy.strategy,
        crate::config::ReportStrategy::WindowAggregate
    );

    // 非法 ptCycle 在 Webhook 目标上同样必须被校验拦截
    let bad = webhook_target(true, json!({"ptCycle": "abc"}));
    let errs = validate_north_targets(&[bad]);
    assert!(
        errs.iter().any(|e| e.contains("ptCycle")),
        "Webhook 目标非法 ptCycle 必须被拒: {errs:?}"
    );
}

#[test]
fn webhook_timeout_rounds_up_to_whole_seconds_and_mqtt_send_fields_are_validated() {
    let mut cfg = GatewayConfig {
        north_targets: vec![webhook_target(
            true,
            json!({"ptCycle": "5", "timeout": "1500", "retry": "2"}),
        )],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.webhook.as_ref().expect("webhook config").timeout_secs,
        2,
        "1500ms 应向上取整为 2s"
    );

    let bad_mqtt = mqtt_target(
        true,
        json!({"ptCycle": "5", "timeout": "0", "retry": "999"}),
    );
    let errs = validate_north_targets(&[bad_mqtt]);
    assert!(
        errs.iter().any(|e| e.contains("timeout")) && errs.iter().any(|e| e.contains("retry")),
        "MQTT 目标的 timeout/retry 也必须校验: {errs:?}"
    );
}

#[test]
fn target_send_report_policy_maps_to_global_default_and_clears_point_override() {
    let mut cfg = GatewayConfig {
        north_targets: vec![mqtt_target(
            true,
            json!({
                "ptCycle": "5",
                "reportStrategy": "window_aggregate",
                "reportWindow": "300",
                "reportFunc": "avg",
                "deadband": "0.5",
                "heartbeat": "30"
            }),
        )],
        points: vec![serde_json::from_value(json!({
            "id": "p1", "name": "p1", "device_id": "d1", "bus": "", "protocol": "modbus",
            "address": "1", "slave_id": 1, "address_num": 0, "function_code": 3,
            "data_type": "u16", "interval": 1,
            "report_policy": {"strategy": "latest_snapshot"}
        }))
        .expect("point config")],
        ..Default::default()
    };
    assert!(validate_north_targets(&cfg.north_targets).is_empty());

    apply_effective_north_targets(&mut cfg);
    let dp = &cfg.reporting.default_policy;
    assert_eq!(
        dp.strategy,
        gateway_core::config::ReportStrategy::WindowAggregate
    );
    assert_eq!(dp.window_secs, Some(300));
    assert_eq!(dp.function, Some(gateway_core::engine::model::AggFn::Avg));
    assert_eq!(dp.deadband, 0.5);
    assert_eq!(dp.heartbeat_secs, 30);
    assert!(cfg.points[0].report_policy.is_none());
}

#[test]
fn heartbeat_upper_bound_is_validated_and_boundary_accepted() {
    let ok = mqtt_target(
        true,
        json!({"ptCycle": "5", "reportStrategy": "full_detail", "heartbeat": "2592000"}),
    );
    let errs = validate_north_targets(&[ok]);
    assert!(errs.is_empty(), "心跳上限边界值应通过校验: {errs:?}");

    let bad = mqtt_target(
        true,
        json!({"ptCycle": "5", "reportStrategy": "full_detail", "heartbeat": "2592001"}),
    );
    let errs = validate_north_targets(&[bad]);
    assert!(
        errs.iter().any(|e| e.contains("heartbeat")),
        "超过上限的心跳必须被校验拦截: {errs:?}"
    );
}

#[test]
fn unsupported_tls_labels_are_rejected() {
    let mut mqtt = mqtt_target(true, json!({"ptCycle": "5"}));
    mqtt.opts = json!({"MQTT": {"topic": "factory/data", "auth": "匿名", "tls": "TLS 双向"}});
    let errs = validate_north_targets(&[mqtt]);
    assert!(
        errs.iter().any(|e| e.contains("tls")),
        "MQTT TLS 双向未接入必须拒绝: {errs:?}"
    );

    let mut hook = webhook_target(true, json!({"ptCycle": "5"}));
    hook.opts =
        json!({"Webhook": {"path": "/api/energy", "auth": "匿名", "tls": "HTTPS · 跳过校验"}});
    let errs = validate_north_targets(&[hook]);
    assert!(
        errs.iter().any(|e| e.contains("tls")),
        "Webhook 跳过校验未接入必须拒绝: {errs:?}"
    );

    let mut ok_mqtt = mqtt_target(true, json!({"ptCycle": "5"}));
    ok_mqtt.opts = json!({"MQTT": {"topic": "factory/data", "auth": "匿名", "tls": "TLS 单向"}});
    assert!(validate_north_targets(&[ok_mqtt]).is_empty());

    let mut ok_hook = webhook_target(true, json!({"ptCycle": "5"}));
    ok_hook.opts =
        json!({"Webhook": {"path": "/api/energy", "auth": "匿名", "tls": "HTTPS · 校验证书"}});
    assert!(validate_north_targets(&[ok_hook]).is_empty());
}

#[test]
fn invalid_bracket_hosts_are_rejected_and_valid_ipv6_is_accepted() {
    for host in ["[abc]", "[127.0.0.1]", "foo[bar]", "[::1"] {
        let mut t = mqtt_target(true, json!({"ptCycle": "5"}));
        t.host = host.into();
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.iter().any(|e| e.contains("host")),
            "非法方括号 host {host} 必须被拒绝: {errs:?}"
        );
    }
    let mut ok = mqtt_target(true, json!({"ptCycle": "5"}));
    ok.host = "[::1]".into();
    assert!(
        validate_north_targets(&[ok]).is_empty(),
        "合法 [::1] 应通过"
    );
}

#[test]
fn non_effective_target_policy_is_not_validated_until_it_becomes_effective() {
    let mqtt = mqtt_target(true, json!({"ptCycle": "5"}));
    let hook = webhook_target(
        true,
        json!({
            "ptCycle": "0",
            "reportStrategy": "window_aggregate",
            "reportWindow": "0"
        }),
    );
    // MQTT 生效：Webhook 的策略/周期被运行时忽略，不应阻断保存
    assert!(
        validate_north_targets(&[mqtt.clone(), hook.clone()]).is_empty(),
        "非生效目标的策略/周期不应参与校验"
    );
    // 停用 MQTT 后 Webhook 变为生效目标：此时必须校验并报错
    let mut off_mqtt = mqtt;
    off_mqtt.on = false;
    let errs = validate_north_targets(&[off_mqtt, hook]);
    assert!(
        errs.iter().any(|e| e.contains("上报策略配置非法"))
            && errs.iter().any(|e| e.contains("ptCycle")),
        "生效目标非法策略/周期必须被拦截: {errs:?}"
    );
}

#[test]
fn heartbeat_without_strategy_is_validated_and_applied_as_full_detail() {
    let bad = mqtt_target(true, json!({"ptCycle": "5", "heartbeat": "2592001"}));
    let errs = validate_north_targets(&[bad]);
    assert!(
        errs.iter().any(|e| e.contains("heartbeat")),
        "缺省策略时超限心跳也必须被校验: {errs:?}"
    );

    let mut cfg = GatewayConfig {
        north_targets: vec![mqtt_target(
            true,
            json!({"ptCycle": "5", "heartbeat": "30"}),
        )],
        ..Default::default()
    };
    assert!(validate_north_targets(&cfg.north_targets).is_empty());
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.reporting.default_policy.strategy,
        crate::config::ReportStrategy::FullDetail
    );
    assert_eq!(cfg.reporting.default_policy.heartbeat_secs, 30);
}

#[test]
fn target_send_report_policy_validation_rejects_invalid_window() {
    let target = mqtt_target(
        true,
        json!({
            "ptCycle": "5",
            "reportStrategy": "window_aggregate",
            "reportWindow": "0",
            "reportFunc": "avg"
        }),
    );
    let errs = validate_north_targets(&[target]);
    assert!(!errs.is_empty());
    assert!(errs.iter().any(|e| e.contains("上报策略配置非法")));
}
