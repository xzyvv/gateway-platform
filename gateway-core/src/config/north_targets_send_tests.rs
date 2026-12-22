//! 北向目标「测点上送节奏」：批量上送周期 / 上报模式 → 运行配置映射与校验回归。

use serde_json::{json, Value};

use super::mqtt::ReportMode;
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
fn ui_cycle_and_report_mode_map_to_runtime_mqtt_config() {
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
    assert_eq!(cfg.mqtt.report_mode, ReportMode::Snapshot);
}

#[test]
fn numeric_cycle_and_stream_mode_override_existing_values() {
    let mut cfg = GatewayConfig {
        mqtt: MqttConfig {
            publish_interval: 5,
            report_mode: ReportMode::Snapshot,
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
    assert_eq!(cfg.mqtt.report_mode, ReportMode::Stream);
}

#[test]
fn missing_send_fields_preserve_existing_mqtt_values() {
    let mut cfg = GatewayConfig {
        mqtt: MqttConfig {
            publish_interval: 30,
            report_mode: ReportMode::Snapshot,
            ..Default::default()
        },
        north_targets: vec![mqtt_target(true, json!({"timeout": "5000", "retry": "2"}))],
        ..Default::default()
    };
    assert!(validate_north_targets(&cfg.north_targets).is_empty());

    apply_effective_north_targets(&mut cfg);
    assert!(cfg.mqtt.enabled);
    assert_eq!(cfg.mqtt.publish_interval, 30, "旧目标缺 ptCycle 时保留原值");
    assert_eq!(
        cfg.mqtt.report_mode,
        ReportMode::Snapshot,
        "旧目标缺 reportMode 时保留原值"
    );
}

#[test]
fn valid_cycle_boundaries_and_modes_are_accepted() {
    for send in [
        json!({"ptCycle": "1", "reportMode": "stream"}),
        json!({"ptCycle": "86400", "reportMode": "snapshot"}),
        json!({"ptCycle": 1, "reportMode": "stream"}),
        json!({"ptCycle": 86400, "reportMode": "snapshot"}),
    ] {
        let t = mqtt_target(true, send.clone());
        let errs = validate_north_targets(&[t]);
        assert!(errs.is_empty(), "合法 send 应通过校验: {send} -> {errs:?}");
    }
}

#[test]
fn invalid_cycle_or_report_mode_are_rejected() {
    for (send, needle) in [
        (json!({"ptCycle": "0", "reportMode": "stream"}), "ptCycle"),
        (json!({"ptCycle": "86401"}), "ptCycle"),
        (json!({"ptCycle": "abc"}), "ptCycle"),
        (json!({"ptCycle": true}), "ptCycle"),
        (json!({"reportMode": "latest"}), "reportMode"),
        (json!({"reportMode": 1}), "reportMode"),
    ] {
        let t = mqtt_target(true, send.clone());
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.iter().any(|e| e.contains(needle)),
            "非法 send 必须被拒: {send} -> {errs:?}"
        );
    }
}
