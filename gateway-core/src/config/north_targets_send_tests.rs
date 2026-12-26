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
fn webhook_timeout_rounds_up_and_mqtt_legacy_send_fields_are_ignored() {
    let mut cfg = GatewayConfig {
        north_targets: vec![webhook_target(
            true,
            json!({"ptCycle": "5", "timeout": "1500", "retry": "2", "maxPts": "50"}),
        )],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    let wh = cfg.webhook.as_ref().expect("webhook config");
    assert_eq!(wh.timeout_secs, 2, "1500ms 应向上取整为 2s");
    assert_eq!(wh.max_retries, 2);
    assert_eq!(wh.batch_size, 50, "maxPts 应映射到 webhook.batch_size");

    // MQTT 不再使用 timeout/retry/retryGap/maxPts/maxBytes：旧配置残留值忽略且不阻断保存
    let legacy_mqtt = mqtt_target(
        true,
        json!({
            "ptCycle": "5",
            "timeout": "0",
            "retry": "999",
            "retryGap": "abc",
            "maxPts": "0",
            "maxBytes": "1"
        }),
    );
    assert!(
        validate_north_targets(&[legacy_mqtt]).is_empty(),
        "MQTT 目标的旧传输/报文参数应被忽略"
    );
}

#[test]
fn webhook_max_pts_is_validated_and_out_of_range_is_not_applied() {
    for (max_pts, should_err) in [
        (json!("0"), true),
        (json!("1001"), true),
        (json!("abc"), true),
        (json!("1"), false),
        (json!(1000), false),
    ] {
        let mut t = webhook_target(true, json!({"ptCycle": "5", "maxPts": max_pts}));
        t.name = "hook-maxpts".into();
        let errs = validate_north_targets(&[t]);
        assert_eq!(
            !errs.is_empty(),
            should_err,
            "maxPts={max_pts} errs={errs:?}"
        );
        if should_err {
            assert!(
                errs.iter().any(|e| e.contains("maxPts")),
                "错误应指向 send.maxPts: {errs:?}"
            );
        }
    }

    // 绕过校验直接映射：越界 maxPts 不进入运行时，保留旧 batch_size
    let mut cfg = GatewayConfig {
        webhook: Some(crate::config::WebhookConfig {
            batch_size: 77,
            ..Default::default()
        }),
        north_targets: vec![webhook_target(
            true,
            json!({"ptCycle": "5", "maxPts": "99999"}),
        )],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.webhook.as_ref().expect("webhook config").batch_size,
        77,
        "越界 maxPts 必须忽略，保留原 batch_size"
    );
}

#[test]
fn mqtt_protocol_client_id_replay_alarm_topic_and_rate_map_to_runtime() {
    let mut t = mqtt_target(true, json!({"ptCycle": "5"}));
    t.opts = json!({"MQTT": {
        "topic": "factory/data",
        "auth": "匿名",
        "tls": "不加密",
        "clientId": "gw01",
        "mqttClientId": "broker-client-01",
        "resumeTopic": "factory/replay",
        "alarmTopic": "factory/alarm",
        "resumeRate": "120"
    }});
    assert!(validate_north_targets(std::slice::from_ref(&t)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![t],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.gateway_id, "gw01");
    assert_eq!(cfg.mqtt.client_id.as_deref(), Some("broker-client-01"));
    assert_eq!(cfg.mqtt.replay_topic.as_deref(), Some("factory/replay"));
    assert_eq!(cfg.mqtt.alarm_topic.as_deref(), Some("factory/alarm"));
    assert_eq!(cfg.mqtt.resume_rate_limit, Some(120));
}

#[test]
fn mqtt_clean_session_reconnect_will_mtls_and_outbox_fields_map_to_runtime() {
    let mut t = mqtt_target(true, json!({"ptCycle": "5"}));
    t.opts = json!({"MQTT": {
        "topic": "factory/data",
        "auth": "匿名",
        "tls": "TLS 双向",
        "caCert": "/etc/gateway/ca.pem",
        "clientCert": "/etc/gateway/client.pem",
        "clientKey": "/etc/gateway/client.key",
        "cleanSession": "停用",
        "reconnect": "10",
        "will": "factory/status",
        "willPayload": "offline-custom",
        "resume": "启用",
        "resumeStore": "内存",
        "resumeMax": "5000",
        "resumePolicy": "拒绝新数据"
    }});
    assert!(validate_north_targets(std::slice::from_ref(&t)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![t],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert!(!cfg.mqtt.clean_session);
    assert_eq!(
        cfg.mqtt.reconnect_backoff.seconds,
        vec![10, 20, 40, 80, 160, 320]
    );
    assert_eq!(cfg.mqtt.will_topic.as_deref(), Some("factory/status"));
    assert_eq!(cfg.mqtt.will_payload.as_deref(), Some("offline-custom"));
    let tls = cfg.mqtt.tls.as_ref().expect("tls config");
    assert_eq!(
        tls.client_cert_path.as_deref(),
        Some("/etc/gateway/client.pem")
    );
    assert_eq!(
        tls.client_key_path.as_deref(),
        Some("/etc/gateway/client.key")
    );
    assert!(cfg.mqtt.outbox_enabled);
    assert_eq!(cfg.mqtt.outbox_store, "内存");
    assert_eq!(cfg.mqtt.outbox_max_pending, 5000);
    assert_eq!(cfg.mqtt.outbox_overflow, "拒绝新数据");
    assert_eq!(
        cfg.mqtt
            .outbox_path("/var/lib/gateway/outbox.db")
            .as_deref(),
        Some(":memory:")
    );
}

#[test]
fn mqtt_outbox_disabled_and_mtls_validation() {
    let mut t = mqtt_target(true, json!({"ptCycle": "5"}));
    t.opts = json!({"MQTT": {
        "topic": "factory/data", "auth": "匿名", "tls": "TLS 双向",
        "cleanSession": "停用", "resume": "停用", "reconnect": "0"
    }});
    let errs = validate_north_targets(&[t.clone()]);
    assert!(errs.iter().any(|e| e.contains("客户端证书")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("断线重连")), "{errs:?}");

    // 关闭断点续传 -> 不打开 outbox；单向 TLS 不携带客户端证书路径
    t.opts = json!({"MQTT": {
        "topic": "factory/data", "auth": "匿名", "tls": "TLS 单向",
        "clientCert": "/etc/c.pem", "clientKey": "/etc/k.key",
        "resume": "停用", "resumeExplicit": "1"
    }});
    assert!(validate_north_targets(std::slice::from_ref(&t)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![t],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert!(!cfg.mqtt.outbox_enabled);
    assert_eq!(cfg.mqtt.outbox_path("/var/lib/gateway/outbox.db"), None);
    let tls = cfg.mqtt.tls.as_ref().expect("tls config");
    assert!(tls.client_cert_path.is_none());
    assert!(tls.client_key_path.is_none());
}

#[test]
fn mqtt_new_fields_are_validated() {
    let mut bad_topic = mqtt_target(true, json!({"ptCycle": "5"}));
    bad_topic.opts = json!({"MQTT": {
        "topic": "factory/data", "auth": "匿名", "tls": "不加密",
        "alarmTopic": "factory/#", "resumeTopic": "中文主题", "resumeRate": "0"
    }});
    let errs = validate_north_targets(&[bad_topic]);
    assert!(errs.iter().any(|e| e.contains("报警主题")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("补传主题")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("补传速率")), "{errs:?}");
}

#[test]
fn webhook_method_custom_ca_gateway_id_and_ok_body_map_to_runtime() {
    let mut t = webhook_target(true, json!({"ptCycle": "5"}));
    t.opts = json!({"Webhook": {
        "path": "/api/energy",
        "auth": "匿名",
        "tls": "HTTPS · 自定义 CA",
        "caCert": "/etc/gateway/ca.pem",
        "method": "PUT",
        "clientId": "hook-gw",
        "okBody": "code==0"
    }});
    assert!(validate_north_targets(std::slice::from_ref(&t)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![t],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    let wh = cfg.webhook.as_ref().expect("webhook config");
    assert_eq!(wh.method, "PUT");
    assert_eq!(wh.tls_ca_cert_path.as_deref(), Some("/etc/gateway/ca.pem"));
    assert_eq!(wh.gateway_id, "hook-gw");
    assert_eq!(wh.success_body_match.as_deref(), Some("code==0"));
    assert!(cfg.validate_all().err().unwrap_or_default().is_empty());
}

/// MQTT 5.0 协议版本映射与校验：缺省 3.1.1，5.0 原样映射，其它取值拒绝。
#[test]
fn mqtt_protocol_version_maps_and_validates() {
    let mut v5 = mqtt_target(true, json!({"ptCycle": "5"}));
    v5.opts = json!({"MQTT": {"topic": "factory/data", "auth": "匿名", "tls": "不加密", "mqttVer": "5.0"}});
    assert!(validate_north_targets(std::slice::from_ref(&v5)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![v5],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.protocol_version, "5.0");
    assert!(cfg.mqtt.is_mqtt_v5());
    assert!(cfg.validate_all().is_ok(), "{:?}", cfg.validate_all().err());

    // 缺省 → 3.1.1
    let mut defaulted = mqtt_target(true, json!({"ptCycle": "5"}));
    defaulted.opts = json!({"MQTT": {"topic": "factory/data", "auth": "匿名", "tls": "不加密"}});
    let mut cfg_default = GatewayConfig {
        north_targets: vec![defaulted],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg_default);
    assert_eq!(cfg_default.mqtt.protocol_version, "3.1.1");
    assert!(!cfg_default.mqtt.is_mqtt_v5());

    // 非法取值：北向目标校验与 GatewayConfig 语义校验均拦截
    let mut bad = mqtt_target(true, json!({"ptCycle": "5"}));
    bad.opts = json!({"MQTT": {"topic": "factory/data", "auth": "匿名", "tls": "不加密", "mqttVer": "4.0"}});
    let errs = validate_north_targets(&[bad]);
    assert!(errs.iter().any(|e| e.contains("协议版本")), "{errs:?}");

    let mut cfg_bad = GatewayConfig::default();
    cfg_bad.mqtt.protocol_version = "4.0".into();
    let sem = cfg_bad.validate_all().err().unwrap_or_default();
    assert!(
        sem.iter().any(|m| m.contains("protocol_version")),
        "{sem:?}"
    );
}

/// Webhook 报警回调路径 + 双向认证映射到运行时配置。
#[test]
fn webhook_alarm_path_and_mtls_map_to_runtime() {
    let mut w = webhook_target(true, json!({"ptCycle": "5"}));
    w.host = "hooks.example.com".into();
    w.port = "8443".into();
    w.opts = json!({"Webhook": {
        "path": "/api/energy",
        "alarmPath": "/api/alarm",
        "auth": "匿名",
        "tls": "HTTPS · 双向认证",
        "caCert": "/etc/gateway/ca.pem",
        "clientCert": "/etc/gateway/client.pem",
        "clientKey": "/etc/gateway/client.key"
    }});
    assert!(validate_north_targets(std::slice::from_ref(&w)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![w],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    let wh = cfg.webhook.as_ref().expect("webhook config");
    assert_eq!(wh.url, "https://hooks.example.com:8443/api/energy");
    assert_eq!(
        wh.alarm_url.as_deref(),
        Some("https://hooks.example.com:8443/api/alarm"),
        "报警地址与数据地址同主机端口 + 报警路径"
    );
    assert_eq!(wh.tls_ca_cert_path.as_deref(), Some("/etc/gateway/ca.pem"));
    assert_eq!(
        wh.client_cert_path.as_deref(),
        Some("/etc/gateway/client.pem")
    );
    assert_eq!(
        wh.client_key_path.as_deref(),
        Some("/etc/gateway/client.key")
    );
    assert!(cfg.validate_all().is_ok(), "{:?}", cfg.validate_all().err());

    // 报警路径留空 → None（运行时复用数据地址）；未选双向认证时不携带客户端证书
    let mut w2 = webhook_target(true, json!({"ptCycle": "5"}));
    w2.opts = json!({"Webhook": {
        "path": "/api/energy",
        "alarmPath": "",
        "auth": "匿名",
        "tls": "HTTPS · 校验证书",
        "clientCert": "/c.pem",
        "clientKey": "/k.pem"
    }});
    let mut cfg2 = GatewayConfig {
        north_targets: vec![w2],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg2);
    let wh2 = cfg2.webhook.as_ref().expect("webhook config");
    assert!(wh2.alarm_url.is_none());
    assert!(wh2.client_cert_path.is_none());
    assert!(wh2.client_key_path.is_none());
}

/// Webhook 报警路径与双向认证校验：非法路径、缺证书/私钥、配置语义不配对均拒绝。
#[test]
fn webhook_alarm_path_and_mtls_are_validated() {
    let mut bad = webhook_target(true, json!({"ptCycle": "5"}));
    bad.opts = json!({"Webhook": {
        "path": "/api/energy",
        "alarmPath": "api/alarm",
        "auth": "匿名",
        "tls": "HTTPS · 双向认证",
        "clientCert": "",
        "clientKey": ""
    }});
    let errs = validate_north_targets(&[bad]);
    assert!(errs.iter().any(|e| e.contains("报警回调路径")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("双向认证")), "{errs:?}");

    // 报警路径含空白
    let mut space = webhook_target(true, json!({"ptCycle": "5"}));
    space.opts = json!({"Webhook": {
        "path": "/api/energy",
        "alarmPath": "/api/ alarm",
        "auth": "匿名",
        "tls": "HTTP（不加密）"
    }});
    let errs_space = validate_north_targets(&[space]);
    assert!(
        errs_space
            .iter()
            .any(|e| e.contains("报警回调路径不能包含空白")),
        "{errs_space:?}"
    );

    // 仅填证书缺私钥 → 拒绝
    let mut half = webhook_target(true, json!({"ptCycle": "5"}));
    half.opts = json!({"Webhook": {
        "path": "/api/energy",
        "auth": "匿名",
        "tls": "HTTPS · 双向认证",
        "clientCert": "/c.pem",
        "clientKey": ""
    }});
    let errs_half = validate_north_targets(&[half]);
    assert!(
        errs_half.iter().any(|e| e.contains("双向认证")),
        "{errs_half:?}"
    );

    // GatewayConfig 语义校验：证书/私钥不配对
    let cfg = GatewayConfig {
        webhook: Some(crate::config::WebhookConfig {
            enabled: true,
            url: "https://hooks.example.com/api".into(),
            client_cert_path: Some("/c.pem".into()),
            ..Default::default()
        }),
        ..Default::default()
    };
    let sem = cfg.validate_all().err().unwrap_or_default();
    assert!(
        sem.iter().any(|m| m.contains("client_cert_path")),
        "{sem:?}"
    );

    // GatewayConfig 语义校验：alarm_url 非法 scheme
    let cfg2 = GatewayConfig {
        webhook: Some(crate::config::WebhookConfig {
            enabled: true,
            url: "https://hooks.example.com/api".into(),
            alarm_url: Some("ftp://hooks.example.com/alarm".into()),
            ..Default::default()
        }),
        ..Default::default()
    };
    let sem2 = cfg2.validate_all().err().unwrap_or_default();
    assert!(sem2.iter().any(|m| m.contains("alarm_url")), "{sem2:?}");
}

/// MQTT 5.0 会话过期时间与 QoS 确认超时：映射、默认值与校验。
#[test]
fn mqtt_v5_session_expiry_and_ack_timeout_map_and_validate() {
    // 5.0 + sessionExpiry=3600 + ackTimeout=30
    let mut t = mqtt_target(true, json!({"ptCycle": "5"}));
    t.opts = json!({"MQTT": {
        "topic": "factory/data",
        "auth": "匿名",
        "tls": "不加密",
        "mqttVer": "5.0",
        "cleanSession": "停用",
        "sessionExpiry": "3600",
        "ackTimeout": "30"
    }});
    assert!(validate_north_targets(std::slice::from_ref(&t)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![t],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.session_expiry_secs, Some(3600));
    assert_eq!(cfg.mqtt.ack_timeout_secs, Some(30));
    assert!(cfg.validate_all().is_ok(), "{:?}", cfg.validate_all().err());

    // 3.1.1 下 sessionExpiry 不映射（清空），ackTimeout 留空回落后端默认 None
    let mut t3 = mqtt_target(true, json!({"ptCycle": "5"}));
    t3.opts = json!({"MQTT": {
        "topic": "factory/data",
        "auth": "匿名",
        "tls": "不加密",
        "mqttVer": "3.1.1",
        "sessionExpiry": "3600",
        "ackTimeout": ""
    }});
    assert!(validate_north_targets(std::slice::from_ref(&t3)).is_empty());
    let mut cfg3 = GatewayConfig {
        north_targets: vec![t3],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg3);
    assert_eq!(cfg3.mqtt.session_expiry_secs, None);
    assert_eq!(cfg3.mqtt.ack_timeout_secs, None);

    // 非法值：会话过期超 u32 上限 / 非数字；QoS 确认超时超范围 / 0
    let mut bad1 = mqtt_target(true, json!({"ptCycle": "5"}));
    bad1.opts = json!({"MQTT": {
        "topic": "factory/data",
        "auth": "匿名",
        "tls": "不加密",
        "mqttVer": "5.0",
        "sessionExpiry": "4294967296",
        "ackTimeout": "301"
    }});
    let errs = validate_north_targets(&[bad1]);
    assert!(errs.iter().any(|e| e.contains("会话过期时间")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("QoS 确认超时")), "{errs:?}");

    let mut bad2 = mqtt_target(true, json!({"ptCycle": "5"}));
    bad2.opts = json!({"MQTT": {
        "topic": "factory/data",
        "auth": "匿名",
        "tls": "不加密",
        "mqttVer": "5.0",
        "sessionExpiry": "abc",
        "ackTimeout": "0"
    }});
    let errs2 = validate_north_targets(&[bad2]);
    assert!(
        errs2.iter().any(|e| e.contains("会话过期时间")),
        "{errs2:?}"
    );
    assert!(
        errs2.iter().any(|e| e.contains("QoS 确认超时")),
        "{errs2:?}"
    );

    // GatewayConfig 语义校验：session_expiry_secs 超出 u32 上限
    let mut cfg_bad = GatewayConfig::default();
    cfg_bad.mqtt.session_expiry_secs = Some(u32::MAX as u64 + 1);
    let sem = cfg_bad.validate_all().err().unwrap_or_default();
    assert!(
        sem.iter().any(|m| m.contains("session_expiry_secs")),
        "{sem:?}"
    );
}

/// Webhook：已选择认证方式（Token/Basic）时禁止自定义请求头重复配置 Authorization，
/// 避免「填了自定义头却被认证方式覆盖」的歧义；匿名认证下允许自定义 Authorization。
#[test]
fn webhook_rejects_duplicate_authorization_header_with_auth() {
    let mut bad = webhook_target(true, json!({"ptCycle": "5"}));
    bad.opts = json!({"Webhook": {
        "path": "/api/energy",
        "auth": "Token",
        "token": "t",
        "header": "Authorization: Bearer x",
        "tls": "HTTP（不加密）"
    }});
    let errs = validate_north_targets(&[bad]);
    assert!(errs.iter().any(|e| e.contains("Authorization")), "{errs:?}");

    let mut ok = webhook_target(true, json!({"ptCycle": "5"}));
    ok.opts = json!({"Webhook": {
        "path": "/api/energy",
        "auth": "匿名",
        "header": "authorization: Bearer x",
        "tls": "HTTP（不加密）"
    }});
    assert!(validate_north_targets(&[ok]).is_empty());
}

#[test]
fn webhook_new_fields_are_validated() {
    let mut bad = webhook_target(true, json!({"ptCycle": "5"}));
    bad.opts = json!({"Webhook": {
        "path": "/api/energy", "auth": "匿名", "tls": "HTTPS · 自定义 CA",
        "caCert": "", "method": "DELETE", "okBody": "bad-expr"
    }});
    let errs = validate_north_targets(&[bad]);
    assert!(errs.iter().any(|e| e.contains("CA 证书路径")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("请求方法")), "{errs:?}");
    assert!(
        errs.iter().any(|e| e.contains("成功响应体判定")),
        "{errs:?}"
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
    mqtt.opts = json!({"MQTT": {"topic": "factory/data", "auth": "匿名", "tls": "TLS 跳过校验"}});
    let errs = validate_north_targets(&[mqtt]);
    assert!(
        errs.iter().any(|e| e.contains("tls")),
        "MQTT 非法 TLS 标签必须拒绝: {errs:?}"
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
