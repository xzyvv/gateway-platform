//! north_targets 单元测试（从 north_targets.rs 拆出）。

use super::*;
use crate::config::GatewayConfig;

fn target(name: &str, proto: &str, on: bool) -> NorthTargetConfig {
    let opts = if proto == "MQTT" {
        serde_json::json!({"MQTT": {"topic": "factory/data", "auth": "用户名 / 密码", "user": "u", "pass": "p", "qos": "1", "tls": "不加密", "keep": "30"}})
    } else {
        serde_json::json!({"Webhook": {"path": "/hook", "auth": "Token", "token": "tok", "header": "X-Src: gw\nY: z"}})
    };
    NorthTargetConfig {
        name: name.into(),
        proto: proto.into(),
        host: "10.0.0.5".into(),
        port: if proto == "MQTT" { "1883" } else { "8080" }.into(),
        on,
        opts,
        send: serde_json::json!({"timeout": "5000", "retry": "2"}),
        ..Default::default()
    }
}

#[test]
fn validation_rejects_enabled_target_without_host_or_topic() {
    let mut t = target("t1", "MQTT", true);
    t.host = String::new();
    assert!(!validate_north_targets(&[t]).is_empty());

    let mut t = target("t2", "MQTT", true);
    t.opts = serde_json::json!({"MQTT": {"topic": ""}});
    assert!(!validate_north_targets(&[t]).is_empty());

    let mut t = target("t3", "Webhook", true);
    t.port = "abc".into();
    assert!(!validate_north_targets(&[t]).is_empty());

    assert!(validate_north_targets(&[target("ok", "MQTT", true)]).is_empty());
}

/// 主主题必须复用 mqtt.topic 的同一规则（空格/控制字符/$ 前缀），
/// 附加主题同样拒绝 `$` 前缀，避免体检放行、保存映射后才报 mqtt.topic 错误。
#[test]
fn validation_rejects_mqtt_topic_that_mqtt_section_would_reject() {
    for bad in ["factory data", "factory\n/data", "$SYS/factory"] {
        let mut t = target("mqtt", "MQTT", true);
        t.opts = serde_json::json!({"MQTT": {
            "topic": bad,
            "auth": "不认证",
            "tls": "不加密"
        }});
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.iter().any(|e| e.contains("发布主题")),
            "topic={bad:?} 应被拒: {errs:?}"
        );
    }

    let mut t = target("mqtt", "MQTT", true);
    t.opts = serde_json::json!({"MQTT": {
        "topic": "factory/data",
        "auth": "不认证",
        "tls": "不加密",
        "extraTopics": "$SYS/factory"
    }});
    let errs = validate_north_targets(&[t]);
    assert!(
        errs.iter().any(|e| e.contains("$")),
        "附加主题 $ 前缀应被拒: {errs:?}"
    );
}

#[test]
fn validation_rejects_out_of_range_keep_and_basic_token_without_colon() {
    // MQTT keep 映射到 mqtt.keep_alive，必须在目标侧同范围校验
    for bad in ["4", "3601", "abc", "0"] {
        let mut t = target("mqtt", "MQTT", true);
        t.opts = serde_json::json!({"MQTT": {
            "topic": "factory/data",
            "auth": "用户名 / 密码",
            "user": "u",
            "pass": "p",
            "tls": "不加密",
            "keep": bad
        }});
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.iter().any(|e| e.contains("keep")),
            "keep={bad} 应被拒: {errs:?}"
        );
    }
    for ok in ["5", "30", "3600"] {
        let mut t = target("mqtt", "MQTT", true);
        t.opts = serde_json::json!({"MQTT": {
            "topic": "factory/data",
            "auth": "不认证",
            "tls": "不加密",
            "keep": ok
        }});
        assert!(validate_north_targets(&[t]).is_empty(), "keep={ok} 应放行");
    }

    // Webhook Basic 令牌缺冒号：apply 会静默不加 Authorization，必须拒绝
    let mut t = target("hook", "Webhook", true);
    t.opts =
        serde_json::json!({"Webhook": {"path": "/hook", "auth": "Basic", "token": "no-colon"}});
    let errs = validate_north_targets(&[t]);
    assert!(
        errs.iter().any(|e| e.contains("Basic")),
        "Basic 缺冒号应被拒: {errs:?}"
    );

    let mut ok = target("hook-ok", "Webhook", true);
    ok.opts =
        serde_json::json!({"Webhook": {"path": "/hook", "auth": "Basic", "token": "user:pass"}});
    assert!(validate_north_targets(&[ok]).is_empty());
}

#[test]
fn first_enabled_mqtt_and_webhook_are_mapped_to_runtime() {
    let mut cfg = GatewayConfig {
        north_targets: vec![
            target("off-mqtt", "MQTT", false),
            target("on-mqtt", "MQTT", true),
            target("on-hook", "Webhook", true),
        ],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert!(cfg.mqtt.enabled);
    assert_eq!(cfg.mqtt.broker, "tcp://10.0.0.5:1883");
    assert_eq!(cfg.mqtt.topic, "factory/data");
    assert_eq!(cfg.mqtt.qos, 1);
    assert_eq!(cfg.mqtt.username.as_deref(), Some("u"));
    let wh = cfg.webhook.as_ref().expect("webhook mapped");
    assert!(wh.enabled);
    assert_eq!(wh.url, "http://10.0.0.5:8080/hook");
    assert_eq!(wh.headers.get("X-Src").map(String::as_str), Some("gw"));
    assert_eq!(
        wh.headers.get("Authorization").map(String::as_str),
        Some("Bearer tok")
    );
    assert_eq!(wh.timeout_secs, 5);
    assert_eq!(wh.max_retries, 2);
    // 未配置 optFields 时默认全开（保持全量字段）
    assert_eq!(
        cfg.mqtt.opt_fields,
        crate::config::PayloadOptFields::default()
    );
    assert_eq!(wh.opt_fields, crate::config::PayloadOptFields::default());
}

#[test]
fn opt_fields_and_client_id_are_mapped_from_targets() {
    let mut mqtt = target("mqtt", "MQTT", true);
    mqtt.opts["MQTT"]["clientId"] = serde_json::json!("gw_line1");
    mqtt.opts["MQTT"]["optFields"] = serde_json::json!({
        "devName": false,
        "latest": false,
        "sendTs": false,
        "pointName": false,
        "unit": false,
        "sampleTs": false,
        "quality": false
    });
    let mut hook = target("hook", "Webhook", true);
    hook.opts["Webhook"]["optFields"] = serde_json::json!({"unit": false, "quality": false});
    let mut cfg = GatewayConfig {
        north_targets: vec![mqtt, hook],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.gateway_id, "gw_line1");
    assert_eq!(
        cfg.mqtt.opt_fields,
        crate::config::PayloadOptFields {
            dev_name: false,
            latest: false,
            send_ts: false,
            point_name: false,
            unit: false,
            sample_ts: false,
            quality: false,
        }
    );
    let wh = cfg.webhook.as_ref().expect("webhook mapped");
    // Webhook 网关标识沿用 MQTT 目标客户端 ID
    assert_eq!(wh.gateway_id, "gw_line1");
    // Webhook 勾选独立生效，未选中的项保持默认 true
    assert!(!wh.opt_fields.unit);
    assert!(!wh.opt_fields.quality);
    assert!(wh.opt_fields.dev_name && wh.opt_fields.point_name);
}

#[test]
fn mqtt_qos_is_mapped_from_target_and_validated() {
    // 字符串形态 0 / 1 / 2 原样映射
    for (raw, expect) in [("0", 0u8), ("1", 1), ("2", 2)] {
        let mut t = target("mqtt", "MQTT", true);
        t.opts["MQTT"]["qos"] = serde_json::json!(raw);
        let mut cfg = GatewayConfig {
            north_targets: vec![t],
            ..Default::default()
        };
        apply_effective_north_targets(&mut cfg);
        assert_eq!(cfg.mqtt.qos, expect, "qos={raw} 应映射为 {expect}");
    }
    // 数字形态同样支持
    let mut numeric = target("mqtt", "MQTT", true);
    numeric.opts["MQTT"]["qos"] = serde_json::json!(2);
    let mut cfg = GatewayConfig {
        north_targets: vec![numeric],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.qos, 2);

    // 缺省按 1 兜底
    let mut missing = target("mqtt", "MQTT", true);
    missing
        .opts
        .get_mut("MQTT")
        .and_then(|o| o.as_object_mut())
        .expect("MQTT opts object")
        .remove("qos");
    let mut cfg = GatewayConfig {
        north_targets: vec![missing],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.qos, 1);

    // 非法取值必须在校验阶段拦截（避免静默按 1 发送）
    let mut bad = target("mqtt", "MQTT", true);
    bad.opts["MQTT"]["qos"] = serde_json::json!("3");
    let errs = validate_north_targets(&[bad]);
    assert!(
        errs.iter().any(|e| e.contains("qos")),
        "qos=3 应被拒: {errs:?}"
    );
}

#[test]
fn no_enabled_target_disables_runtime_channels() {
    let mut cfg = GatewayConfig::default();
    cfg.mqtt.enabled = true;
    cfg.webhook = Some(crate::config::WebhookConfig {
        enabled: true,
        url: "http://x".into(),
        ..Default::default()
    });
    cfg.north_targets = vec![target("off", "MQTT", false)];
    apply_effective_north_targets(&mut cfg);
    assert!(!cfg.mqtt.enabled);
    assert!(!cfg.webhook.as_ref().unwrap().enabled);
}
#[test]
fn extra_topics_are_validated_and_mapped_to_runtime() {
    let mut t = target("fanout", "MQTT", true);
    t.opts = serde_json::json!({"MQTT": {
        "topic": "factory/data",
        "extraTopics": ["factory/data", "backup/data", "backup/data", "warehouse/data", ""]
    }});
    // 主主题重复 / 列表内重复必须被校验拦截
    let errs = validate_north_targets(std::slice::from_ref(&t));
    assert!(!errs.is_empty(), "重复的附加主题应被拒绝: {errs:?}");

    // 合法配置映射到运行时 MqttConfig（允许旧字符串格式并按换行拆分）
    let mut ok = target("fanout-ok", "MQTT", true);
    ok.opts = serde_json::json!({"MQTT": {
        "topic": "factory/data",
        "extraTopics": ["backup/data", "warehouse/data", "backup/data"]
    }});
    // 上面带一个重复项，校验仍应失败；改成无重复后再验证通过并映射
    assert!(!validate_north_targets(std::slice::from_ref(&ok)).is_empty());
    ok.opts = serde_json::json!({"MQTT": {
        "topic": "factory/data",
        "extraTopics": [" main", "backup/data", "warehouse/data"]
    }});
    ok.opts["MQTT"]["extraTopics"] = serde_json::json!(["backup/data", "warehouse/data"]);
    assert!(validate_north_targets(std::slice::from_ref(&ok)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![ok],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.mqtt.extra_topics,
        vec!["backup/data".to_string(), "warehouse/data".to_string()]
    );

    // 通配符 / 中文 / 超过上限应被拒绝
    let mut bad = target("bad", "MQTT", true);
    bad.opts = serde_json::json!({"MQTT": {"topic": "t/1", "extraTopics": ["t/#"]}});
    assert!(!validate_north_targets(&[bad]).is_empty());
    let mut ctl = target("ctl", "MQTT", true);
    ctl.opts = serde_json::json!({"MQTT": {"topic": "t/1", "extraTopics": ["t/\u{1}x"]}});
    let errs = validate_north_targets(&[ctl]);
    assert!(errs.iter().any(|e| e.contains("控制字符")), "{errs:?}");
    let mut legacy_str = target("str", "MQTT", true);
    legacy_str.opts = serde_json::json!({"MQTT": {"topic": "t/1", "extraTopics": "t/2
t/3"}});
    assert!(validate_north_targets(&[legacy_str.clone()]).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![legacy_str],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.mqtt.extra_topics,
        vec!["t/2".to_string(), "t/3".to_string()]
    );
}

/// send.timeout / send.retry 必须按映射后的 webhook 范围校验（第 6 项）：
/// 此前不校验，保存时会在 `validate_all` 的 webhook.* 规则处报出与用户编辑
/// 位置无关的错误，或超大数值被 `as u32` 截断。
#[test]
fn webhook_target_send_timeout_and_retry_are_validated() {
    for (timeout, retry, should_err) in [
        (serde_json::json!("0"), serde_json::json!("2"), true),
        (serde_json::json!("301000"), serde_json::json!("2"), true),
        (serde_json::json!(5000), serde_json::json!("101"), true),
        (serde_json::json!("abc"), serde_json::json!("2"), true),
        (serde_json::json!(5000), serde_json::json!("2"), false),
    ] {
        let mut t = target("wh", "Webhook", true);
        t.send = serde_json::json!({ "timeout": timeout, "retry": retry });
        let errs = validate_north_targets(std::slice::from_ref(&t));
        assert_eq!(
            !errs.is_empty(),
            should_err,
            "timeout={timeout} retry={retry} errs={errs:?}"
        );
        if should_err {
            assert!(
                errs.iter()
                    .any(|e| e.contains("send.timeout") || e.contains("send.retry")),
                "错误应指向 send.* 字段而非 webhook.*: {errs:?}"
            );
        }
    }

    // 合法值映射到 webhook 运行配置后必须能通过 validate_all（口径一致）
    let mut ok = target("wh-ok", "Webhook", true);
    ok.send = serde_json::json!({"timeout": 300000, "retry": "100"});
    let mut cfg = GatewayConfig {
        north_targets: vec![ok],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    let errs = cfg.validate_all().err().unwrap_or_default();
    assert!(
        !errs.iter().any(|e| e.contains("webhook.")),
        "边界值经映射后不应被 webhook 规则拒绝: {errs:?}"
    );
}

/// tls/auth 必须是已知枚举标签、host 不能含空白/URL 分隔符/裸端口，否则映射阶段会
/// 静默降级为明文/不认证，属于 fail-open 安全缺口。
#[test]
fn north_target_tls_auth_and_host_are_fail_closed() {
    // 大小写变体或未知 tls/auth 必须被拒
    let mut bad_tls = target("m1", "MQTT", true);
    bad_tls.opts = serde_json::json!({"MQTT": {"topic": "t/1", "auth": "不认证", "tls": "tls"}});
    assert!(
        validate_north_targets(&[bad_tls])
            .iter()
            .any(|e| e.contains("tls")),
        "小写 tls 标签应被拒（映射 contains(\"TLS\") 会静默走明文）"
    );

    let mut bad_auth = target("m2", "MQTT", true);
    bad_auth.opts =
        serde_json::json!({"MQTT": {"topic": "t/1", "auth": "用户名/密码", "tls": "不加密"}});
    assert!(
        validate_north_targets(&[bad_auth])
            .iter()
            .any(|e| e.contains("auth")),
        "未知 auth 应被拒"
    );

    let mut bad_wh_tls = target("w1", "Webhook", true);
    bad_wh_tls.opts =
        serde_json::json!({"Webhook": {"path": "/h", "auth": "匿名", "tls": "https"}});
    assert!(
        validate_north_targets(&[bad_wh_tls])
            .iter()
            .any(|e| e.contains("tls")),
        "Webhook 小写 https 应被拒"
    );

    let mut bad_wh_auth = target("w2", "Webhook", true);
    bad_wh_auth.opts =
        serde_json::json!({"Webhook": {"path": "/h", "auth": "basic", "tls": "HTTP（不加密）"}});
    assert!(
        validate_north_targets(&[bad_wh_auth])
            .iter()
            .any(|e| e.contains("auth")),
        "Webhook 小写 basic 应被拒"
    );

    for bad_host in ["bad host", "tcp://10.0.0.1", "10.0.0.1:1883", "a/b"] {
        let mut t = target("mh", "MQTT", true);
        t.host = bad_host.into();
        assert!(
            validate_north_targets(&[t])
                .iter()
                .any(|e| e.contains("host")),
            "host={bad_host:?} 应被拒"
        );
    }
    // 合法 IPv6 字面量允许
    let mut v6 = target("v6", "MQTT", true);
    v6.host = "[::1]".into();
    assert!(validate_north_targets(&[v6]).is_empty());

    // 合法枚举标签均可通过
    let mut ok_wh = target("wok", "Webhook", true);
    ok_wh.opts = serde_json::json!({"Webhook": {"path": "/h", "auth": "匿名", "tls": "HTTP（不加密）", "header": "X-A: 1"}});
    assert!(validate_north_targets(&[ok_wh]).is_empty());
}

/// keep 的 JSON 数字形态必须同样映射；header 里的分号头值不能被截断，非法行需校验报错。
#[test]
fn numeric_keep_is_mapped_and_header_semicolons_are_preserved() {
    let mut t = target("m", "MQTT", true);
    t.opts = serde_json::json!({"MQTT": {
        "topic": "t/1",
        "auth": "不认证",
        "tls": "不加密",
        "keep": 45
    }});
    assert!(validate_north_targets(std::slice::from_ref(&t)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![t],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(cfg.mqtt.keep_alive, Some(45), "数字型 keep 不能静默丢弃");

    let mut wh = target("w", "Webhook", true);
    wh.opts = serde_json::json!({"Webhook": {
        "path": "/h",
        "auth": "匿名",
        "tls": "HTTPS",
        "header": "Cookie: a=1; b=2\nAccept: text/html;q=0.9\nX-A: 1; X-B: 2"
    }});
    assert!(
        validate_north_targets(std::slice::from_ref(&wh)).is_empty(),
        "合法 header 行应通过校验"
    );
    let mut cfg = GatewayConfig {
        north_targets: vec![wh],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    let headers = &cfg.webhook.as_ref().expect("webhook mapped").headers;
    assert_eq!(
        headers.get("Cookie").map(String::as_str),
        Some("a=1; b=2"),
        "Cookie 值中的分号不能被截断"
    );
    assert_eq!(
        headers.get("Accept").map(String::as_str),
        Some("text/html;q=0.9"),
        "Accept 参数中的分号不能被截断"
    );
    assert_eq!(headers.get("X-A").map(String::as_str), Some("1"));
    assert_eq!(headers.get("X-B").map(String::as_str), Some("2"));

    // 缺少冒号的非法 header 行必须被校验拒绝
    let mut bad = target("wbad", "Webhook", true);
    bad.opts = serde_json::json!({"Webhook": {
        "path": "/h",
        "auth": "匿名",
        "tls": "HTTP（不加密）",
        "header": "NoColonLine"
    }});
    assert!(
        validate_north_targets(&[bad])
            .iter()
            .any(|e| e.contains("header")),
        "非法 header 行必须校验报错"
    );
}

/// 枚举标签带首尾空白：校验必须拒绝；即使绕过校验直接映射，映射侧也按 trim 处理，
/// 不能把 HTTPS 降级成 HTTP 或把用户名认证降级成匿名。
#[test]
fn padded_enum_labels_are_rejected_and_mapping_never_downgrades() {
    let mut m = target("padded-mqtt", "MQTT", true);
    m.opts = serde_json::json!({"MQTT": {
        "topic": "factory/data",
        "auth": "用户名 / 密码 ",
        "user": "u",
        "pass": "p",
        "tls": "不加密"
    }});
    let errs = validate_north_targets(&[m.clone()]);
    assert!(
        errs.iter()
            .any(|e| e.contains("首尾空白") && e.contains("auth")),
        "带空白的 MQTT auth 必须被拒: {errs:?}"
    );

    let mut w = target("padded-wh", "Webhook", true);
    w.opts = serde_json::json!({"Webhook": {
        "path": "/hook",
        "auth": "Token",
        "token": "tok",
        "tls": " HTTPS "
    }});
    let errs = validate_north_targets(&[w.clone()]);
    assert!(
        errs.iter()
            .any(|e| e.contains("首尾空白") && e.contains("tls")),
        "带空白的 Webhook tls 必须被拒: {errs:?}"
    );

    // 绕过校验直接映射时（防御层），带空白的标签仍正确识别 TLS/认证
    m.opts["MQTT"]["tls"] = serde_json::json!(" TLS ");
    let mut cfg = GatewayConfig {
        north_targets: vec![m, w],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert!(
        cfg.mqtt.broker.starts_with("mqtts://"),
        "{}",
        cfg.mqtt.broker
    );
    assert_eq!(cfg.mqtt.username.as_deref(), Some("u"));
    assert_eq!(cfg.mqtt.password.as_deref(), Some("p"));
    let webhook = cfg.webhook.as_ref().expect("webhook mapped");
    assert!(webhook.url.starts_with("https://"), "{}", webhook.url);
    assert_eq!(
        webhook.headers.get("Authorization").map(String::as_str),
        Some("Bearer tok")
    );
}

/// 选择认证方式但凭据为空/不全时必须配置期拒绝，不能静默匿名连接或裸奔。
#[test]
fn auth_modes_require_nonempty_credentials() {
    let mut mqtt = target("m", "MQTT", true);
    mqtt.opts = serde_json::json!({"MQTT": {
        "topic": "factory/data",
        "auth": "用户名 / 密码",
        "user": "u",
        "pass": "",
        "tls": "不加密"
    }});
    let errs = validate_north_targets(&[mqtt]);
    assert!(
        errs.iter().any(|e| e.contains("user 与 pass")),
        "MQTT 用户名认证缺密码必须被拒: {errs:?}"
    );

    let mut token = target("w1", "Webhook", true);
    token.opts = serde_json::json!({"Webhook": {
        "path": "/hook",
        "auth": "Token",
        "token": "   ",
        "tls": "HTTP（不加密）"
    }});
    let errs = validate_north_targets(&[token]);
    assert!(
        errs.iter().any(|e| e.contains("Token")),
        "Webhook Token 认证空令牌必须被拒: {errs:?}"
    );

    let mut basic = target("w2", "Webhook", true);
    basic.opts = serde_json::json!({"Webhook": {
        "path": "/hook",
        "auth": "Basic",
        "token": ":",
        "tls": "HTTP（不加密）"
    }});
    let errs = validate_north_targets(&[basic]);
    assert!(
        errs.iter().any(|e| e.contains("Basic")),
        "Webhook Basic 空用户名/密码必须被拒: {errs:?}"
    );
}

/// 绕过配置校验直接映射时，越界的 keep / timeout / retry 不得进入运行时，
/// 必须与校验侧共用同一范围与默认值（finding-7 回归）。
#[test]
fn out_of_range_fields_are_not_applied_by_bypass_mapping() {
    let mut m = target("m-bypass", "MQTT", true);
    m.opts["MQTT"]["keep"] = serde_json::json!(999_999);
    let mut w = target("w-bypass", "Webhook", true);
    w.send = serde_json::json!({ "timeout": 999_999_999u64, "retry": 999u64 });
    let mut cfg = GatewayConfig {
        north_targets: vec![m, w],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.mqtt.keep_alive, None,
        "越界 keep 必须忽略，不能原样进入运行时"
    );
    let wh = cfg.webhook.as_ref().expect("webhook mapped");
    assert_eq!(wh.timeout_secs, 10, "越界 timeout 回落共用默认值");
    assert_eq!(wh.max_retries, 8, "越界 retry 回落共用默认值");
}

/// Basic 认证 Authorization 必须复用共享 Base64 编码器得到标准结果。
#[test]
fn webhook_basic_authorization_uses_shared_base64() {
    let mut w = target("w-basic", "Webhook", true);
    w.opts = serde_json::json!({
        "Webhook": { "path": "/hook", "auth": "Basic", "token": "user:pass" }
    });
    let mut cfg = GatewayConfig {
        north_targets: vec![w],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    let wh = cfg.webhook.as_ref().expect("webhook mapped");
    assert_eq!(
        wh.headers.get("Authorization").map(String::as_str),
        Some("Basic dXNlcjpwYXNz")
    );
}

/// N18：Webhook 数据/报警回调路径必须在目标校验阶段拦截空白、控制字符与超长，
/// 不能放行到 validate_all 再以内部字段 `webhook.url` 报错。
#[test]
fn webhook_callback_paths_are_validated_at_target_level() {
    let mut space = target("wh-space", "Webhook", true);
    space.opts = serde_json::json!({
        "Webhook": {"path": "/api/a b", "auth": "匿名", "tls": "HTTP（不加密）"}
    });
    let errs = validate_north_targets(std::slice::from_ref(&space));
    assert!(
        errs.iter()
            .any(|e| e.contains("回调路径") && e.contains("空白")),
        "含空白回调路径应被拒: {errs:?}"
    );

    let mut long = target("wh-long", "Webhook", true);
    long.opts = serde_json::json!({
        "Webhook": {"path": format!("/{}", "a".repeat(2048)), "auth": "匿名", "tls": "HTTP（不加密）"}
    });
    let errs = validate_north_targets(std::slice::from_ref(&long));
    assert!(
        errs.iter()
            .any(|e| e.contains("回调路径") && e.contains("2048")),
        "超长回调路径应被拒: {errs:?}"
    );

    // host + 路径拼接后超过 2048 也要在目标校验阶段拦截
    let mut combined = target("wh-combined", "Webhook", true);
    combined.host = "a".repeat(100);
    combined.opts = serde_json::json!({
        "Webhook": {"path": format!("/{}", "b".repeat(1950)), "auth": "匿名", "tls": "HTTP（不加密）"}
    });
    let errs = validate_north_targets(std::slice::from_ref(&combined));
    assert!(
        errs.iter()
            .any(|e| e.contains("回调地址总长度") && e.contains("2048")),
        "拼接后超长地址应被拒: {errs:?}"
    );

    let mut alarm = target("wh-alarm", "Webhook", true);
    alarm.opts = serde_json::json!({
        "Webhook": {"path": "/hook", "alarmPath": format!("/{}", "c".repeat(2048)), "auth": "匿名", "tls": "HTTP（不加密）"}
    });
    let errs = validate_north_targets(std::slice::from_ref(&alarm));
    assert!(
        errs.iter()
            .any(|e| e.contains("报警回调路径") && e.contains("2048")),
        "超长报警回调路径应被拒: {errs:?}"
    );

    let mut ok = target("wh-ok-path", "Webhook", true);
    ok.opts = serde_json::json!({
        "Webhook": {"path": "/api/energy", "alarmPath": "/api/alarm", "auth": "匿名", "tls": "HTTP（不加密）"}
    });
    assert!(
        validate_north_targets(&[ok]).is_empty(),
        "合法回调路径应放行"
    );
}

/// N20：Webhook 留空网关标识只沿用“启用中的 MQTT 目标”的客户端 ID；
/// 没有启用 MQTT 目标时必须回落默认值（空串），不能沿用旧 mqtt.gateway_id。
#[test]
fn webhook_gateway_id_fallback_only_uses_enabled_mqtt_target() {
    let mut cfg = GatewayConfig::default();
    cfg.mqtt.gateway_id = "stale-gw".into();
    let mut w = target("w-only", "Webhook", true);
    w.opts = serde_json::json!({
        "Webhook": {"path": "/hook", "auth": "匿名", "tls": "HTTP（不加密）"}
    });
    cfg.north_targets = vec![w];
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.mqtt.gateway_id, "",
        "无启用 MQTT 目标时必须清空旧 mqtt.gateway_id"
    );
    assert_eq!(
        cfg.webhook.as_ref().expect("webhook").gateway_id,
        "",
        "Webhook 留空且无启用 MQTT 目标时应回落默认值"
    );

    let mut m = target("m", "MQTT", true);
    m.opts = serde_json::json!({
        "MQTT": {"topic": "t/1", "auth": "匿名", "tls": "不加密", "clientId": "gw_new"}
    });
    let mut w2 = target("w", "Webhook", true);
    w2.opts = serde_json::json!({
        "Webhook": {"path": "/hook", "auth": "匿名", "tls": "HTTP（不加密）"}
    });
    cfg.north_targets = vec![m, w2];
    apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.webhook.as_ref().expect("webhook").gateway_id,
        "gw_new",
        "启用 MQTT 目标存在时 Webhook 留空应沿用其客户端 ID"
    );
}

/// N24/N25：未知 TLS/auth 枚举标签必须被后端拒绝（前端不再静默降级），
/// MQTT 网关标识（gwId）与 QoS 也按统一口径校验。
#[test]
fn unknown_enum_labels_rejected_and_mqtt_gateway_id_limited() {
    let mut bad_mqtt = target("mqtt-bad", "MQTT", true);
    bad_mqtt.opts = serde_json::json!({
        "MQTT": {"topic": "t/1", "tls": "TLS 双向认证", "auth": "Bearer"}
    });
    let errs = validate_north_targets(&[bad_mqtt]);
    assert!(
        errs.iter().any(|e| e.contains("tls 取值非法")),
        "未知 MQTT TLS 标签应被拒: {errs:?}"
    );
    assert!(
        errs.iter().any(|e| e.contains("auth 取值非法")),
        "未知 MQTT 认证标签应被拒: {errs:?}"
    );

    let mut bad_hook = target("hook-bad", "Webhook", true);
    bad_hook.opts = serde_json::json!({
        "Webhook": {"path": "/hook", "tls": "HTTPS 跳过校验", "auth": "Bearer"}
    });
    let errs = validate_north_targets(&[bad_hook]);
    assert!(
        errs.iter().any(|e| e.contains("tls 取值非法")),
        "未知 Webhook TLS 标签应被拒: {errs:?}"
    );
    assert!(
        errs.iter().any(|e| e.contains("auth 取值非法")),
        "未知 Webhook 认证标签应被拒: {errs:?}"
    );

    let mut bad_qos = target("mqtt-bad-qos", "MQTT", true);
    bad_qos.opts = serde_json::json!({
        "MQTT": {"topic": "t/1", "tls": "不加密", "auth": "匿名", "qos": "3"}
    });
    let errs = validate_north_targets(&[bad_qos]);
    assert!(
        errs.iter()
            .any(|e| e.contains("qos") && e.contains("仅支持 0 / 1 / 2")),
        "非法 QoS 应被拒: {errs:?}"
    );

    let mut long_gw = target("mqtt-long-gw", "MQTT", true);
    long_gw.opts = serde_json::json!({
        "MQTT": {"topic": "t/1", "tls": "不加密", "auth": "匿名", "clientId": "g".repeat(129)}
    });
    let errs = validate_north_targets(&[long_gw]);
    assert!(
        errs.iter()
            .any(|e| e.contains("MQTT 网关标识长度不能超过 128")),
        "超长 MQTT 网关标识应被拒: {errs:?}"
    );

    let mut ctrl_gw = target("mqtt-ctrl-gw", "MQTT", true);
    ctrl_gw.opts = serde_json::json!({
        "MQTT": {"topic": "t/1", "tls": "不加密", "auth": "匿名", "clientId": "gw\n1"}
    });
    let errs = validate_north_targets(&[ctrl_gw]);
    assert!(
        errs.iter().any(|e| e.contains("MQTT 网关标识")),
        "含控制字符的 MQTT 网关标识应被拒: {errs:?}"
    );

    let mut ok = target("mqtt-ok-gw", "MQTT", true);
    ok.opts = serde_json::json!({
        "MQTT": {"topic": "t/1", "tls": "不加密", "auth": "匿名", "qos": "1", "clientId": "g".repeat(128)}
    });
    assert!(
        validate_north_targets(&[ok]).is_empty(),
        "128 字符合法网关标识与 QoS 1 应放行"
    );
}

/// N30：长度限制按 UTF-8 字节计数，前端与后端同口径；长中文值即使 JS length 未超限，
/// 后端也必须拒绝，且错误文案明确为字节（UTF-8）。
#[test]
fn byte_length_limits_reject_long_non_ascii_values() {
    let mut long_gw = target("mqtt-cn-gw", "MQTT", true);
    long_gw.opts = serde_json::json!({
        "MQTT": {
            "topic": "t/1", "tls": "不加密", "auth": "匿名",
            "clientId": "测".repeat(43)
        }
    });
    let errs = validate_north_targets(&[long_gw]);
    assert!(
        errs.iter()
            .any(|e| e.contains("MQTT 网关标识长度不能超过 128 字节（UTF-8）")),
        "43 个中文=129 字节应被拒: {errs:?}"
    );

    let mut long_path = target("hook-cn-path", "Webhook", true);
    long_path.opts = serde_json::json!({
        "Webhook": {
            "path": format!("/{}", "测".repeat(683)),
            "tls": "HTTP（不加密）", "auth": "匿名"
        }
    });
    let errs = validate_north_targets(&[long_path]);
    assert!(
        errs.iter()
            .any(|e| e.contains("Webhook 回调路径长度不能超过 2048 字节（UTF-8）")),
        "683 个中文路径=2050 字节应被拒: {errs:?}"
    );

    let mut ok = target("hook-cn-ok", "Webhook", true);
    ok.opts = serde_json::json!({
        "Webhook": {
            "path": format!("/{}", "测".repeat(100)),
            "tls": "HTTP（不加密）", "auth": "匿名"
        }
    });
    assert!(
        validate_north_targets(&[ok]).is_empty(),
        "100 个中文路径=301 字节且总长未超限应放行"
    );
}

/// 反向控制：目标 opts 映射到 mqtt.command，并校验主题分离/冲突/范围/白名单。
#[test]
fn mqtt_command_opts_map_and_validate() {
    let mut t = target("mqtt-cmd", "MQTT", true);
    t.opts = serde_json::json!({"MQTT": {
        "topic": "factory/data",
        "auth": "匿名",
        "tls": "不加密",
        "clientId": "gw-01",
        "cmdEnabled": "启用",
        "cmdTopic": "gateway/gw-01/cmd/write",
        "cmdRespTopic": "gateway/gw-01/cmd/response",
        "cmdQos": "1",
        "cmdTtlMs": "5000",
        "cmdMaxWrites": "8",
        "cmdOperators": "alice, bob\ncarol"
    }});
    assert!(
        validate_north_targets(std::slice::from_ref(&t)).is_empty(),
        "合法反向控制配置应通过目标校验"
    );
    let mut cfg = GatewayConfig {
        north_targets: vec![t.clone()],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    let cmd = &cfg.mqtt.command;
    assert!(cmd.enabled);
    assert_eq!(cmd.topic, "gateway/gw-01/cmd/write");
    assert_eq!(cmd.response_topic, "gateway/gw-01/cmd/response");
    assert_eq!(cmd.qos, 1);
    assert_eq!(cmd.default_ttl_ms, 5000);
    assert_eq!(cmd.max_writes, 8);
    assert_eq!(cmd.allowed_operators, vec!["alice", "bob", "carol"]);
    assert!(
        cfg.mqtt.command_errors().is_empty(),
        "{:?}",
        cfg.mqtt.command_errors()
    );

    // 指令主题与数据主题冲突、响应主题与指令主题相同、QoS/TTL/点位数越界
    let mut bad = t.clone();
    bad.opts["MQTT"]["cmdTopic"] = serde_json::json!("factory/data");
    assert!(validate_north_targets(&[bad])
        .iter()
        .any(|e| e.contains("冲突")));

    let mut bad = t.clone();
    bad.opts["MQTT"]["cmdRespTopic"] = serde_json::json!("gateway/gw-01/cmd/write");
    assert!(validate_north_targets(&[bad])
        .iter()
        .any(|e| e.contains("不能相同")));

    let mut bad = t.clone();
    bad.opts["MQTT"]["cmdQos"] = serde_json::json!("3");
    bad.opts["MQTT"]["cmdTtlMs"] = serde_json::json!("10");
    bad.opts["MQTT"]["cmdMaxWrites"] = serde_json::json!("0");
    let errs = validate_north_targets(&[bad]);
    assert!(errs.iter().any(|e| e.contains("QoS")));
    assert!(errs.iter().any(|e| e.contains("TTL")));
    assert!(errs.iter().any(|e| e.contains("最大点位数")));

    // 自定义报警/遗嘱主题后，派生的 <topic>/alarm、<topic>/status 不再是保留主题
    let mut custom = t.clone();
    custom.opts["MQTT"]["alarmTopic"] = serde_json::json!("factory/alarm");
    custom.opts["MQTT"]["will"] = serde_json::json!("factory/status");
    custom.opts["MQTT"]["cmdTopic"] = serde_json::json!("factory/data/alarm");
    custom.opts["MQTT"]["cmdRespTopic"] = serde_json::json!("factory/data/status");
    assert!(
        validate_north_targets(std::slice::from_ref(&custom)).is_empty(),
        "自定义报警/遗嘱主题后派生主题不应再被判冲突"
    );
    let mut cfg = GatewayConfig {
        north_targets: vec![custom],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert!(
        cfg.mqtt.command_errors().is_empty(),
        "{:?}",
        cfg.mqtt.command_errors()
    );

    // 未启用时不产生反向控制校验错误，映射后 command.enabled=false
    let mut off = t;
    off.opts["MQTT"]["cmdEnabled"] = serde_json::json!("停用");
    assert!(validate_north_targets(std::slice::from_ref(&off)).is_empty());
    let mut cfg = GatewayConfig {
        north_targets: vec![off],
        ..Default::default()
    };
    apply_effective_north_targets(&mut cfg);
    assert!(!cfg.mqtt.command.enabled);
}
