use super::*;
use tempfile::tempdir;

/// 存量 TLS 标签迁移：MQTT TLS 双向与 Webhook 自定义 CA/双向认证均已接入，
/// 加载时保留原值；仅不安全的「HTTPS · 跳过校验」归一为系统证书校验。
#[test]
fn legacy_webhook_tls_labels_only_normalize_skip_verify() {
    let mut cfg = GatewayConfig {
        north_targets: vec![
            crate::config::NorthTargetConfig {
                name: "mtls".into(),
                proto: "Webhook".into(),
                opts: serde_json::json!({"Webhook": {"tls": "HTTPS · 双向认证"}}),
                ..Default::default()
            },
            crate::config::NorthTargetConfig {
                name: "ca".into(),
                proto: "Webhook".into(),
                opts: serde_json::json!({"Webhook": {"tls": "HTTPS · 自定义 CA"}}),
                ..Default::default()
            },
            crate::config::NorthTargetConfig {
                name: "skip".into(),
                proto: "Webhook".into(),
                opts: serde_json::json!({"Webhook": {"tls": "HTTPS · 跳过校验"}}),
                ..Default::default()
            },
            crate::config::NorthTargetConfig {
                name: "mqtt".into(),
                proto: "MQTT".into(),
                opts: serde_json::json!({"MQTT": {"tls": "TLS 双向"}}),
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    super::sanitize_legacy_north_tls_labels(&mut cfg);
    assert_eq!(
        cfg.north_targets[0].opts["Webhook"]["tls"],
        "HTTPS · 双向认证"
    );
    assert_eq!(
        cfg.north_targets[1].opts["Webhook"]["tls"],
        "HTTPS · 自定义 CA"
    );
    assert_eq!(
        cfg.north_targets[2].opts["Webhook"]["tls"],
        "HTTPS · 校验证书"
    );
    assert_eq!(cfg.north_targets[3].opts["MQTT"]["tls"], "TLS 双向");
}

/// 旧别名 `TLS` / `HTTPS` 必须按语义归一为加密标签，不能被重置成明文导致降级；
/// 预设里的旧标签同样归一。
#[test]
fn legacy_tls_aliases_normalize_without_downgrade() {
    let mut cfg = GatewayConfig {
        north_targets: vec![
            crate::config::NorthTargetConfig {
                name: "mqtt".into(),
                proto: "MQTT".into(),
                on: true,
                host: "127.0.0.1".into(),
                port: "8883".into(),
                opts: serde_json::json!({"MQTT": {"topic": "t/1", "tls": "TLS"}}),
                ..Default::default()
            },
            crate::config::NorthTargetConfig {
                name: "hook".into(),
                proto: "Webhook".into(),
                on: true,
                host: "127.0.0.1".into(),
                port: "443".into(),
                opts: serde_json::json!({"Webhook": {"path": "/api/energy", "tls": "HTTPS", "auth": "不认证"}}),
                ..Default::default()
            },
        ],
        north_presets: vec![crate::config::NorthPresetConfig {
            id: "p1".into(),
            name: "p1".into(),
            proto: "MQTT".into(),
            opts: serde_json::json!({"MQTT": {"tls": "", "auth": "不认证"}}),
            ..Default::default()
        }],
        ..Default::default()
    };
    super::sanitize_legacy_north_tls_labels(&mut cfg);
    assert_eq!(cfg.north_targets[0].opts["MQTT"]["tls"], "TLS 单向");
    assert_eq!(
        cfg.north_targets[1].opts["Webhook"]["tls"],
        "HTTPS · 校验证书"
    );
    assert_eq!(cfg.north_targets[1].opts["Webhook"]["auth"], "匿名");
    assert_eq!(cfg.north_presets[0].opts["MQTT"]["tls"], "不加密");
    assert_eq!(cfg.north_presets[0].opts["MQTT"]["auth"], "匿名");
    crate::config::apply_effective_north_targets(&mut cfg);
    assert!(
        cfg.mqtt.broker.starts_with("mqtts://"),
        "旧 TLS 标签归一后仍须保持加密连接: {}",
        cfg.mqtt.broker
    );
    assert_eq!(
        cfg.webhook.as_ref().expect("webhook").url,
        "https://127.0.0.1:443/api/energy"
    );
}

/// 旧 MQTT 认证标签「证书」加载时迁移为「TLS 双向 + 匿名」，
/// 与前端 normFwProtoOpts 口径一致；迁移后应能通过目标校验并映射为 mTLS 连接。
#[test]
fn legacy_mqtt_cert_auth_migrates_to_mtls_anonymous() {
    let mut cfg = GatewayConfig {
        north_targets: vec![crate::config::NorthTargetConfig {
            name: "mqtt-cert".into(),
            proto: "MQTT".into(),
            on: true,
            host: "127.0.0.1".into(),
            port: "8883".into(),
            opts: serde_json::json!({"MQTT": {
                "topic": "t/1",
                "auth": "证书",
                "tls": "不加密",
                "clientCert": "/etc/gateway/client.pem",
                "clientKey": "/etc/gateway/client.key"
            }}),
            ..Default::default()
        }],
        north_presets: vec![crate::config::NorthPresetConfig {
            id: "p1".into(),
            name: "p1".into(),
            proto: "MQTT".into(),
            opts: serde_json::json!({"MQTT": {"auth": "证书"}}),
            ..Default::default()
        }],
        ..Default::default()
    };
    super::sanitize_legacy_north_tls_labels(&mut cfg);
    assert_eq!(cfg.north_targets[0].opts["MQTT"]["auth"], "匿名");
    assert_eq!(cfg.north_targets[0].opts["MQTT"]["tls"], "TLS 双向");
    assert_eq!(cfg.north_presets[0].opts["MQTT"]["auth"], "匿名");
    assert_eq!(cfg.north_presets[0].opts["MQTT"]["tls"], "TLS 双向");
    assert!(
        crate::config::north_targets::validate_north_targets(&cfg.north_targets).is_empty(),
        "迁移后目标应通过校验: {:?}",
        crate::config::north_targets::validate_north_targets(&cfg.north_targets)
    );
    crate::config::apply_effective_north_targets(&mut cfg);
    assert!(
        cfg.mqtt.broker.starts_with("mqtts://"),
        "迁移后应保持加密连接: {}",
        cfg.mqtt.broker
    );
    let tls = cfg.mqtt.tls.as_ref().expect("tls config");
    assert_eq!(
        tls.client_cert_path.as_deref(),
        Some("/etc/gateway/client.pem")
    );
    assert_eq!(
        tls.client_key_path.as_deref(),
        Some("/etc/gateway/client.key")
    );
}

/// N29：存量仅启用 Webhook 目标且 clientId 留空时，加载迁移应把旧 mqtt.gateway_id
/// 回填到目标 clientId，避免升级后 gwId 从旧值静默变成 gateway；显式填写或存在
/// 启用 MQTT 目标时不得覆盖。
#[test]
fn legacy_webhook_only_gateway_id_backfilled_without_silent_change() {
    let mut cfg = GatewayConfig {
        mqtt: crate::config::MqttConfig {
            gateway_id: "gw1".into(),
            ..Default::default()
        },
        north_targets: vec![crate::config::NorthTargetConfig {
            name: "hook".into(),
            proto: "Webhook".into(),
            on: true,
            host: "127.0.0.1".into(),
            port: "8080".into(),
            opts: serde_json::json!({
                "Webhook": {"path": "/api/energy", "tls": "HTTP（不加密）", "auth": "匿名"}
            }),
            ..Default::default()
        }],
        ..Default::default()
    };
    super::sanitize_legacy_north_gateway_id(&mut cfg);
    assert_eq!(cfg.north_targets[0].opts["Webhook"]["clientId"], "gw1");
    crate::config::apply_effective_north_targets(&mut cfg);
    assert_eq!(
        cfg.webhook.as_ref().expect("webhook").gateway_id,
        "gw1",
        "升级后应沿用旧 mqtt.gateway_id，避免 gwId 静默变化"
    );
    assert!(cfg.mqtt.gateway_id.is_empty(), "MQTT 停用后旧值不再保留");

    // 目标显式填写 clientId：不覆盖
    let mut explicit = cfg.clone();
    explicit.north_targets[0].opts["Webhook"]["clientId"] =
        serde_json::Value::String("hook-explicit".into());
    super::sanitize_legacy_north_gateway_id(&mut explicit);
    assert_eq!(
        explicit.north_targets[0].opts["Webhook"]["clientId"],
        "hook-explicit"
    );

    // 存在启用 MQTT 目标：Webhook 继续继承 MQTT 目标的 clientId，不回填旧值
    let mut with_mqtt = cfg.clone();
    with_mqtt.north_targets.insert(
        0,
        crate::config::NorthTargetConfig {
            name: "mqtt".into(),
            proto: "MQTT".into(),
            on: true,
            host: "127.0.0.1".into(),
            port: "1883".into(),
            opts: serde_json::json!({
                "MQTT": {
                    "topic": "t/1", "tls": "不加密", "auth": "匿名", "clientId": "gw-new"
                }
            }),
            ..Default::default()
        },
    );
    with_mqtt.north_targets[1].opts["Webhook"]
        .as_object_mut()
        .expect("webhook opts")
        .remove("clientId");
    super::sanitize_legacy_north_gateway_id(&mut with_mqtt);
    assert!(
        with_mqtt.north_targets[1].opts["Webhook"]
            .get("clientId")
            .is_none(),
        "存在启用 MQTT 目标时不应回填旧 mqtt.gateway_id"
    );
    crate::config::apply_effective_north_targets(&mut with_mqtt);
    assert_eq!(
        with_mqtt.webhook.as_ref().expect("webhook").gateway_id,
        "gw-new"
    );
}

/// 旧界面保存的目标 `send.ptCycle` 从未生效，加载时若与点位采集周期冲突，
/// 必须回退到原 `mqtt.publish_interval`，不能因为新映射让网关起不来。
#[test]
fn legacy_north_cycle_conflict_falls_back_to_previous_interval() {
    let mut cfg = GatewayConfig {
        mqtt: crate::config::MqttConfig {
            enabled: true,
            publish_interval: 5,
            ..Default::default()
        },
        points: vec![crate::config::PointConfig {
            id: "p1".to_string(),
            interval: 10,
            enabled: true,
            ..Default::default()
        }],
        ..Default::default()
    };
    super::sanitize_legacy_north_cycle(&mut cfg, 15);
    assert_eq!(
        cfg.mqtt.publish_interval, 15,
        "映射后的 ptCycle 与点位周期冲突时应保留原 publish_interval"
    );

    // 无冲突时保留新映射值
    cfg.points[0].interval = 1;
    cfg.mqtt.publish_interval = 5;
    super::sanitize_legacy_north_cycle(&mut cfg, 15);
    assert_eq!(cfg.mqtt.publish_interval, 5);
}

/// 存量配置的 ct_ratio=0 / 负数必须降级为 None，否则校验会阻断启动。
#[test]
fn legacy_non_positive_ratio_is_sanitized() {
    let mut cfg = GatewayConfig::default();
    let p = crate::config::PointConfig {
        id: "p1".to_string(),
        ct_ratio: Some(0.0),
        pt_ratio: Some(-1.0),
        ..Default::default()
    };
    cfg.points = vec![p];

    sanitize_legacy_ratios(&mut cfg);
    assert_eq!(cfg.points[0].ct_ratio, None, "0 应降级为未配置");
    assert_eq!(cfg.points[0].pt_ratio, None, "负数应降级为未配置");

    // 合法变比保持不变
    cfg.points[0].ct_ratio = Some(30.0);
    cfg.points[0].pt_ratio = Some(100.0);
    sanitize_legacy_ratios(&mut cfg);
    assert_eq!(cfg.points[0].ct_ratio, Some(30.0));
    assert_eq!(cfg.points[0].pt_ratio, Some(100.0));
}

/// 旧上报字段（deadband/on_change/aggregation/report_mode）加载迁移：
/// - on_change=true → coalesced + 旧 deadband；
/// - aggregation → window_aggregate（聚合优先，同时 on_change 时告警）；
/// - mqtt.report_mode=snapshot → 全局默认 latest_snapshot（未显式覆盖点位继承）；
/// - 旧字段从配置中移除，不再落盘/校验。
#[test]
fn legacy_reporting_fields_are_migrated_on_load() {
    use crate::config::{ReportPolicy, ReportStrategy};
    use crate::engine::model::AggFn;

    let dir = tempdir().expect("tempdir");
    let path = dir.path().join("config.json");
    let legacy = serde_json::json!({
        "schema_version": 1,
        "buses": [],
        "mqtt": {
            "enabled": true,
            "broker": "mqtt://127.0.0.1:1883",
            "topic": "factory/line1",
            "publish_interval": 10,
            "report_mode": "snapshot"
        },
        "points": [
            {
                "id": "p_on_change", "bus": "b1", "protocol": "modbus",
                "address": "1", "address_num": 0, "function_code": 3,
                "interval": 1, "deadband": 0.5, "on_change": true
            },
            {
                "id": "p_agg", "bus": "b1", "protocol": "modbus",
                "address": "1", "address_num": 1, "function_code": 3,
                "interval": 1, "deadband": 0.1, "on_change": true,
                "aggregation": {"window": 30, "function": "avg"}
            },
            {
                "id": "p_plain", "bus": "b1", "protocol": "modbus",
                "address": "1", "address_num": 2, "function_code": 3,
                "interval": 1
            }
        ]
    });
    std::fs::write(&path, serde_json::to_vec_pretty(&legacy).unwrap()).unwrap();

    let loader = ConfigLoader::new(&path);
    let cfg = loader.load().expect("legacy config should load");
    assert_eq!(
        cfg.reporting.default_policy.strategy,
        ReportStrategy::LatestSnapshot,
        "旧 report_mode=snapshot 应迁移为全局默认 latest_snapshot"
    );

    let on_change = cfg.points[0].report_policy.clone().expect("迁移出策略");
    assert_eq!(on_change.strategy, ReportStrategy::Coalesced);
    assert_eq!(on_change.deadband, 0.5);

    let agg = cfg.points[1].report_policy.clone().expect("聚合策略");
    assert_eq!(agg.strategy, ReportStrategy::WindowAggregate);
    assert_eq!(agg.window_secs, Some(30));
    assert_eq!(agg.function, Some(AggFn::Avg));

    assert!(
        cfg.points[2].report_policy.is_none(),
        "无旧覆盖点位应继承全局默认策略"
    );

    // 落盘后再加载：旧字段已清理，report_policy 保留
    loader.save(&cfg).expect("save migrated config");
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("\"on_change\""));
    assert!(!raw.contains("\"aggregation\""));
    assert!(!raw.contains("\"report_mode\""));
    let reloaded = loader.load().expect("reload migrated config");
    assert_eq!(reloaded.points[0].report_policy, Some(on_change));
    assert_eq!(
        reloaded.reporting.default_policy.strategy,
        ReportStrategy::LatestSnapshot
    );
    let _ = ReportPolicy::default();
}

#[test]
fn save_creates_new_file() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);
    let cfg = GatewayConfig::default();

    loader.save(&cfg).expect("save should succeed");

    assert!(path.exists(), "config file should be created");
    let content = fs::read_to_string(&path).expect("should succeed");
    assert!(content.contains("schema_version"));
}

#[test]
fn save_overwrites_existing_file() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);

    loader.save(&GatewayConfig::default()).expect("first save");
    let first_len = fs::metadata(&path).expect("should succeed").len();
    assert!(first_len > 0);

    loader.save(&GatewayConfig::default()).expect("second save");
    let second_len = fs::metadata(&path).expect("should succeed").len();
    assert!(second_len > 0);
    assert!(
        (first_len as i64 - second_len as i64).abs() < 50,
        "两次写入相同默认配置长度差异应很小"
    );
}

#[test]
fn save_creates_parent_dirs() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("nested/sub/dir/config.json");
    let loader = ConfigLoader::new(&path);

    loader
        .save(&GatewayConfig::default())
        .expect("save with nested parent should succeed");

    assert!(path.exists());
}

#[test]
fn load_after_save_returns_same_data() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);

    let original = GatewayConfig::default();
    loader.save(&original).expect("save");
    let loaded = loader.load().expect("load");

    assert_eq!(loaded.schema_version, original.schema_version);
    assert_eq!(loaded.buses.len(), original.buses.len());
    assert_eq!(loaded.points.len(), original.points.len());
}

#[test]
fn no_tmp_file_left_on_success() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);

    loader.save(&GatewayConfig::default()).expect("save");

    let tmp_files: Vec<_> = fs::read_dir(dir.path())
        .expect("should succeed")
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
        .collect();
    assert!(
        tmp_files.is_empty(),
        "成功保存后不应残留 tmp 文件，但发现: {:?}",
        tmp_files.iter().map(|e| e.path()).collect::<Vec<_>>()
    );
}

#[test]
fn save_failure_does_not_corrupt_target() {
    let dir = tempdir().expect("should succeed");
    let real_path = dir.path().join("config.json");
    let loader_real = ConfigLoader::new(&real_path);
    loader_real
        .save(&GatewayConfig::default())
        .expect("initial save");
    let original_content = fs::read_to_string(&real_path).expect("read original");

    // 让 save 失败：把 target 的父目录建成一个普通文件，
    // 这样 create_dir_all 会报错（EEXIST 且不是目录）
    let blocking_file = dir.path().join("block");
    fs::write(&blocking_file, "not a directory").expect("should succeed");
    let blocked_path = blocking_file.join("config.json");
    let loader_bad = ConfigLoader::new(&blocked_path);

    let result = loader_bad.save(&GatewayConfig::default());
    assert!(result.is_err(), "写入被文件占用的路径应失败");

    // 原始文件完好
    assert!(real_path.exists());
    let current_content = fs::read_to_string(&real_path).expect("should succeed");
    assert_eq!(current_content, original_content, "原文件不应被损坏");
}

#[test]
fn concurrent_save_does_not_corrupt_target() {
    use std::sync::Arc;
    use std::thread;

    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = Arc::new(ConfigLoader::new(&path));

    let mut handles = Vec::new();
    for _ in 0..10 {
        let l = loader.clone();
        handles.push(thread::spawn(move || {
            l.save(&GatewayConfig::default()).expect("concurrent save");
        }));
    }
    for h in handles {
        h.join().expect("thread should not panic");
    }

    let loaded = loader
        .load()
        .expect("load after concurrent saves should parse");
    assert_eq!(
        loaded.schema_version,
        GatewayConfig::default().schema_version
    );

    let tmp_files: Vec<_> = fs::read_dir(dir.path())
        .expect("should succeed")
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
        .collect();
    assert!(
        tmp_files.is_empty(),
        "并发保存完成后不应残留 tmp 文件: {:?}",
        tmp_files.iter().map(|e| e.path()).collect::<Vec<_>>()
    );
}

#[test]
fn atomic_write_basic() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("foo.txt");
    atomic_write(&path, b"hello world").expect("atomic_write should succeed");
    let content = fs::read_to_string(&path).expect("should succeed");
    assert_eq!(content, "hello world");
}

/// reload() 文件不存在时应返回 Err（不静默回退到默认配置）
#[test]
fn reload_returns_err_when_file_missing() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("never_saved.json");
    let loader = ConfigLoader::new(&path);
    let err = loader.reload().expect_err("reload 不存在的文件应返回 Err");
    assert!(
        err.to_string().contains("not found"),
        "应提示文件不存在，实际: {err}"
    );
}

/// reload() 解析失败时应返回 Err（不静默回退）
#[test]
fn reload_returns_err_on_parse_failure() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("bad.json");
    fs::write(&path, "{not valid json}").expect("should succeed");
    let loader = ConfigLoader::new(&path);
    let err = loader.reload().expect_err("reload 坏 JSON 应返回 Err");
    assert!(
        err.to_string().contains("parse"),
        "应提示解析失败，实际: {err}"
    );
}

/// atomic_write 父目录不存在时应返回 Err 且不残留 tmp 文件
#[test]
fn atomic_write_fails_when_parent_dir_missing() {
    let dir = tempdir().expect("should succeed");
    let missing_parent = dir.path().join("no_such_dir").join("file.txt");
    let err = atomic_write(&missing_parent, b"data").expect_err("父目录缺失应返回 Err");
    assert!(
        err.to_string().contains("write config tmp"),
        "应提示 tmp 写入失败，实际: {err}"
    );
    // 写入失败后不应在已存在的上级目录残留 tmp
    let tmp_left = std::fs::read_dir(dir.path())
        .expect("should succeed")
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
        .count();
    assert_eq!(tmp_left, 0, "写入失败后不应残留 tmp 文件");
}

// ===== C-3 修复配套：解密失败时 load() 必须阻断启动 =====
//
// 旧实现 `decrypt_config_secrets` 失败仅 warn 保留 `enc:xxx` 字面串，
// 下游模块拿到后用字面串当凭据，导致"启动看似正常但链路失败"。
// 新实现必须让 ConfigLoader::load() 返回 Err，把 fail-fast 一路传到顶层。

/// load() 在 config.json 含有非法 enc: 密文时必须返回 Err（C-3 fail-fast）
#[test]
fn load_returns_err_when_enc_ciphertext_invalid() {
    use crate::config::WebConfig;
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);

    // 写一个含坏 enc: 密文的 config.json
    let mut cfg = GatewayConfig::default();
    let web = WebConfig {
        api_token: "enc:!@#not-valid-base64$%^".to_string(),
        ..Default::default()
    };
    cfg.web = Some(web);
    loader.save(&cfg).expect("save should succeed");

    let err = loader.load().expect_err("load 坏 enc 密文应返回 Err");
    let msg = err.to_string();
    assert!(
        msg.contains("decrypt config secrets failed"),
        "应提示解密失败，实际: {msg}"
    );
    assert!(msg.contains("web.api_token"), "应指明失败字段，实际: {msg}");
}

/// reload() 在 config.json 含有非法 enc: 密文时必须返回 Err（同 load）
#[test]
fn reload_returns_err_when_enc_ciphertext_invalid() {
    use crate::config::WebConfig;
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);

    let mut cfg = GatewayConfig::default();
    let web = WebConfig {
        api_token: "enc:!@#not-valid-base64$%^".to_string(),
        ..Default::default()
    };
    cfg.web = Some(web);
    loader.save(&cfg).expect("save should succeed");

    let err = loader.reload().expect_err("reload 坏 enc 密文应返回 Err");
    let msg = err.to_string();
    assert!(
        msg.contains("reload decrypt config secrets failed"),
        "应提示 reload 解密失败，实际: {msg}"
    );
}

// ===== 坏配置矩阵（决策清单 P1-5）=====
//
// 现场手改配置是「装机当天起不来」的主要来源。这里表驱动地跑一遍典型坏配置，
// 逐条断言：加载必须失败，且错误里点名了字段 / 给出了可读原因（而非笼统失败）。
//
// 加载顺序（loader.rs:86-105）：expand includes → JSON Schema → 反序列化 →
// migrate → 解密 → validate_all。不同坏配置会被不同层拦下，故每条用例断言各自的关键词。

/// 从默认配置派生 JSON 后写入临时目录，返回 loader 与路径。
fn loader_with_json(
    dir: &tempfile::TempDir,
    mutate: impl FnOnce(&mut serde_json::Value),
) -> ConfigLoader {
    let mut value = serde_json::to_value(GatewayConfig::default()).expect("默认配置应可序列化");
    mutate(&mut value);
    let path = dir.path().join("config.json");
    fs::write(
        &path,
        serde_json::to_string_pretty(&value).expect("JSON 应可序列化"),
    )
    .expect("写入坏配置失败");
    ConfigLoader::new(path)
}

/// 断言 load() 失败，且错误消息包含 `needle`（用于确认报错点名了具体字段/原因）。
fn assert_load_error(loader: &ConfigLoader, case: &str, needle: &str) {
    let err = loader
        .load()
        .expect_err(&format!("坏配置 {case} 必须被拒绝加载"));
    let msg = err.to_string();
    assert!(
        msg.contains(needle),
        "坏配置 {case} 的报错应包含 {needle:?}，实际: {msg}"
    );
}

#[test]
fn bad_config_matrix_is_rejected_with_readable_error() {
    // 坏配置用例的变形闭包。
    type Mutator = Box<dyn Fn(&mut serde_json::Value)>;
    // 一条坏配置用例：(场景说明, 配置变形, 报错应包含的关键词)。
    type BadCase<'a> = (&'a str, Mutator, &'a str);

    // 用 fn 而非闭包：闭包会被下面的用例捕获，导致 `BadCase` 无法满足 'static。
    fn addr_bus(bus: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "port_name": "COM3",
            "protocol": "modbus",
            "tcp_addr": bus,
        })
    }

    let cases: Vec<BadCase> = vec![
        (
            "缺必填字段 port_name",
            Box::new(|v: &mut serde_json::Value| {
                v["buses"] = serde_json::json!([{"protocol": "modbus"}]);
            }),
            "port_name",
        ),
        (
            "类型错 baud_rate=字符串",
            Box::new(|v: &mut serde_json::Value| {
                v["buses"] = serde_json::json!([{
                    "port_name": "COM3",
                    "protocol": "modbus",
                    "baud_rate": "fast"
                }]);
            }),
            "baud_rate",
        ),
        (
            "非法波特率 12345",
            Box::new(|v: &mut serde_json::Value| {
                v["buses"] = serde_json::json!([{
                    "port_name": "COM3",
                    "protocol": "modbus",
                    "baud_rate": 12345
                }]);
            }),
            "invalid_baud_rate",
        ),
        (
            "非法校验位 mark",
            Box::new(|v: &mut serde_json::Value| {
                v["buses"] = serde_json::json!([{
                    "port_name": "COM3",
                    "protocol": "modbus",
                    "parity": "mark"
                }]);
            }),
            "invalid_parity",
        ),
        (
            "非法 tcp_addr（缺端口）",
            Box::new(|v: &mut serde_json::Value| {
                v["buses"] = serde_json::json!([addr_bus(serde_json::json!("127.0.0.1"))]);
            }),
            "缺少端口",
        ),
        (
            "schema_version 超前",
            Box::new(|v: &mut serde_json::Value| {
                v["schema_version"] = serde_json::json!(99);
            }),
            "高于当前支持",
        ),
    ];

    for (case, mutate, needle) in cases {
        let dir = tempdir().expect("should succeed");
        let loader = loader_with_json(&dir, mutate);
        assert_load_error(&loader, case, needle);
    }
}

/// 版本落后（v0，无 schema_version 的历史配置）必须能迁移加载，而不是被拒绝。
///
/// 这是「旧配置升级后无法加载」风险的反向用例：migrate 只拒绝超前版本，
/// 落后版本应原地迁移到 CURRENT。
#[test]
fn legacy_schema_version_is_migrated_not_rejected() {
    let dir = tempdir().expect("should succeed");
    let loader = loader_with_json(&dir, |v| {
        v["schema_version"] = serde_json::json!(0);
    });
    let cfg = loader.load().expect("v0 历史配置应可迁移加载");
    assert_eq!(
        cfg.schema_version,
        crate::config::CURRENT_SCHEMA_VERSION,
        "v0 配置加载后应升到当前版本"
    );
}

// ===== A3：加载失败现场取证 / 默认配置落盘 / 热重载正常路径 =====
//
// 这三条覆盖的是「配置加载器的边界行为」，此前只有失败路径有测试覆盖：
// 1. load() 遇到坏配置要留下现场（config.json.bak），且**不能覆盖历史现场**；
// 2. load() 遇到文件缺失要生成默认配置并落盘（下次启动不再走 fallback），
//    落盘失败必须返回 Err 而不是静默成功；
// 3. reload() 对有效文件的热重载正常路径必须返回最新内容。

/// load() 遇到坏配置时应留备份现场；连续失败**不得覆盖**首次现场的备份。
///
/// Bug 115 修复：`bak` 只在不存在时复制。覆盖会让连续失败时只能看到最后一次
/// 状态，现场无法回溯「第一次坏在哪」。
#[test]
fn load_failure_creates_backup_once_and_preserves_first_failure() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = loader_with_json(&dir, |v| {
        // 缺必填字段 port_name：schema 校验阶段就会失败
        v["buses"] = serde_json::json!([{"protocol": "modbus"}]);
    });
    let first_bad = fs::read_to_string(&path).expect("读原始坏配置");

    let err = loader.load().expect_err("坏配置必须加载失败");
    assert!(
        err.to_string().contains("port_name"),
        "报错应点名缺失字段，实际: {err}"
    );

    // 备份现场必须生成
    let bak = path.with_extension("json.bak");
    assert!(bak.exists(), "加载失败应生成备份现场 {}", bak.display());
    let first_bak = fs::read_to_string(&bak).expect("读备份现场");
    assert_eq!(first_bak, first_bad, "备份现场应与首次失败时的原始配置一致");

    // 第二次失败：配置内容变了，备份现场**不得**被覆盖
    let mut value = serde_json::to_value(GatewayConfig::default()).expect("默认配置应可序列化");
    value["buses"] = serde_json::json!([{"protocol": "modbus", "port_name": "COM9"}]);
    value["points"] = serde_json::json!([{"id": "p1"}]);
    fs::write(
        &path,
        serde_json::to_string_pretty(&value).expect("JSON 应可序列化"),
    )
    .expect("写入第二份坏配置");
    let second_bad = fs::read_to_string(&path).expect("读第二份坏配置");

    let err = loader.load().expect_err("第二份坏配置同样必须加载失败");
    assert!(
        err.to_string().contains("points"),
        "第二份坏配置应报点位缺失字段，实际: {err}"
    );

    let second_bak = fs::read_to_string(&bak).expect("读备份现场");
    assert_eq!(
        second_bak, first_bad,
        "连续失败时备份现场不得被覆盖（应保留第一次的现场）"
    );
    assert_ne!(
        second_bak, second_bad,
        "备份现场不应变成第二次失败时的配置内容"
    );

    // 失败路径不得篡改原始配置文件——现场取证的前提是原文件还在
    let current = fs::read_to_string(&path).expect("读当前配置");
    assert_eq!(current, second_bad, "加载失败时原始配置文件不得被改写");
}

/// load() 遇到配置文件缺失时应生成默认配置并**落盘**，下次启动不再走 fallback。
#[test]
fn load_missing_file_generates_and_persists_default_config() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    assert!(!path.exists(), "前置条件：配置文件不存在");
    let loader = ConfigLoader::new(&path);

    let cfg = loader
        .load()
        .expect("配置文件缺失时应生成默认配置而不是报错");
    assert_eq!(
        cfg.schema_version,
        crate::config::CURRENT_SCHEMA_VERSION,
        "生成的默认配置版本应为当前版本"
    );

    // 默认配置必须真的写到磁盘（否则下次启动仍走 fallback，故障现场反复出现）
    assert!(path.exists(), "默认配置应落盘到 {}", path.display());
    let content = fs::read_to_string(&path).expect("读落盘的默认配置");
    assert!(
        content.contains("schema_version"),
        "落盘的默认配置应包含 schema_version"
    );

    // 落盘后再次 load 走正常路径（try_load 成功），不再走 fallback 分支
    let again = loader.load().expect("已落盘的默认配置应可正常加载");
    assert_eq!(
        again.schema_version,
        crate::config::CURRENT_SCHEMA_VERSION,
        "二次加载应同样得到当前版本配置"
    );
}

/// load() 遇到配置文件缺失且默认配置**无法落盘**时必须返回 Err（不得静默成功）。
///
/// Bug 66 修复：原实现 `let _ = self.save(&cfg)` 静默吞掉保存错误，
/// 磁盘满 / 权限不足时运维完全无感，直到现场设备根本没配置却以为已配置。
#[test]
fn load_missing_file_returns_err_when_default_cannot_be_persisted() {
    let dir = tempdir().expect("should succeed");
    // 用普通文件占住父目录，使 create_dir_all 失败
    let blocking_file = dir.path().join("block");
    fs::write(&blocking_file, "not a directory").expect("should succeed");
    let path = blocking_file.join("config.json");
    assert!(!path.exists(), "前置条件：配置文件不存在");
    let loader = ConfigLoader::new(&path);

    let err = loader
        .load()
        .expect_err("默认配置无法落盘时必须返回 Err，不能静默成功");
    let msg = err.to_string();
    assert!(
        msg.contains("create config parent dir") || msg.contains("failed"),
        "报错应说明落盘失败原因，实际: {msg}"
    );
    assert!(!path.exists(), "落盘失败后不应留下半成品配置文件");
}

/// 出厂配置模板必须真的能被网关加载（P3-1b）。
///
/// 缺 `buses`/`points`/`mqtt` 等必填段的配置片段直接当配置用会加载失败。
/// 交付现场需要的是一份**完整可加载**的初值，
/// 所以随包提供 `deploy/config.factory.json`，并由本用例把它钉死在 CI 里：
/// 模板一旦改坏（漏字段、JSON 语法错、配额档位丢失），这里立刻失败，
/// 而不是等交付方在设备上复制过去才发现起不来。
#[test]
fn factory_template_in_package_is_loadable() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("deploy")
        .join("config.factory.json");
    assert!(
        path.exists(),
        "出厂配置模板必须随包存在：{}",
        path.display()
    );

    // reload() 走完整严格链路：schema 校验 + serde 反序列化 + 迁移 + 业务校验，
    // 任何一环不过都会 Err —— 这正是「交付方复制过去就能起来」的判据。
    let cfg = ConfigLoader::new(&path)
        .reload()
        .expect("出厂配置模板必须通过 schema + serde + validate_all");

    assert!(
        !cfg.buses.is_empty(),
        "出厂模板必须带至少一条示例总线，否则设备首启无采集"
    );
    assert!(
        !cfg.points.is_empty(),
        "出厂模板必须带至少一个示例点位，否则开箱无法验证采集链路"
    );

    // web 段：模板必须给出听的地址，否则交付方还要自己猜
    let web = cfg.web.as_ref().expect("出厂模板必须包含 web 段");
    assert!(
        !web.listen_addr.is_empty(),
        "出厂模板的 web.listen_addr 不能为空"
    );

    // ★ 模板必须**能启动**，而不只是能被加载。
    //
    // 历史事故：出厂模板写死 `listen_addr=0.0.0.0:8080` + 空 `password_hash`，
    // 而 bootstrap 的 fail-closed 判定是「绑定所有网卡 + 默认凭据 = 硬性违规 →
    // 拒绝启动」。两者叠加的结果是：走 install.sh 兜底路径装机的网关**开箱起不来**，
    // 而模板注释还写着「启动会告警」。本用例只测「能加载」，完全测不到这一点；
    // CI 的 deploy-smoke 又自带一份 127.0.0.1 配置，绕开了出厂模板，CI 全绿也发现不了。
    //
    // 这里直接用生产代码的同一判定函数（WebConfig::security_violations），
    // 把「模板组合不得触发启动期拒绝」钉死在 CI 里。
    let violations = web.security_violations();
    assert!(
        violations.is_empty(),
        "出厂模板的 web 组合会触发启动期 fail-closed（网关直接拒绝启动）：{}",
        violations.join("; ")
    );
    // 兜底：模板必须显式允许默认凭据，否则 assemble 的另一条 bail
    // （password_hash 为空 && allow_default_token=false）同样会让网关起不来。
    assert!(
        web.allow_default_token,
        "出厂模板必须保留 allow_default_token=true：模板的 password_hash 留空，\
         若同时禁掉默认凭据，bootstrap 会因「无密码可用」拒绝启动"
    );

    // ★ 模板的「照注释操作」路径也必须合法：模板注释让用户接好 broker 后把
    // `mqtt.enabled` 改 true，而 `validate_cycle_conflict` 要求点位采集周期
    // **严格小于** `publish_interval`。两者相等（历史模板 5s / 5s）时，用户照做
    // 会立刻保存 400、重启也起不来。这里把「开启 MQTT 后模板仍合法」钉死。
    let mut mqtt_on = cfg.clone();
    mqtt_on.mqtt.enabled = true;
    mqtt_on.validate_all().expect(
        "出厂模板开启 mqtt.enabled 后必须仍通过校验：示例点位采集周期必须 < publish_interval",
    );

    // queue.max_rows 必须显式写进出厂模板。漏写时会静默退回代码默认的 100 万行，
    // 而 100 万行只够「500 点位 / 10 秒」撑约 5.6 小时（容量规划 §3.3）；现场断网超过
    // 这个时长就开始 FIFO 丢历史，且现场只表现为「数据少了」，不会报任何错。
    assert_eq!(
        cfg.queue.max_rows, 4_400_000,
        "出厂模板的 queue.max_rows 必须按「500 点位 / 10 秒 / 断网缓冲 24 小时」\
         显式给出：漏写会退回代码默认的 100 万行，断网数小时后即开始 FIFO 丢历史"
    );
}

/// reload() 对有效文件的热重载正常路径必须返回磁盘上的最新内容。
///
/// 此前 reload 只有失败路径测试，「改文件 → reload 拿到新内容」这条主路径
/// 从未被断言过——热重载若恒返回旧内容/默认值，现场改配置后不生效且无告警。
#[test]
fn reload_returns_updated_content_for_valid_file() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");

    let mut value = serde_json::to_value(GatewayConfig::default()).expect("默认配置应可序列化");
    value["mqtt"]["broker"] = serde_json::json!("tcp://broker-a:1883");
    fs::write(
        &path,
        serde_json::to_string_pretty(&value).expect("JSON 应可序列化"),
    )
    .expect("写入初始配置");

    let loader = ConfigLoader::new(&path);
    let first = loader.reload().expect("有效配置应可 reload");
    assert_eq!(
        first.mqtt.broker, "tcp://broker-a:1883",
        "reload 应读到磁盘上的 broker"
    );

    // 现场改配置（模拟运维热更新），reload 必须反映最新内容
    let mut value = serde_json::to_value(GatewayConfig::default()).expect("默认配置应可序列化");
    value["mqtt"]["broker"] = serde_json::json!("tcp://broker-b:1883");
    value["mqtt"]["publish_interval"] = serde_json::json!(30);
    fs::write(
        &path,
        serde_json::to_string_pretty(&value).expect("JSON 应可序列化"),
    )
    .expect("写入更新后的配置");

    let second = loader.reload().expect("更新后的配置应可 reload");
    assert_eq!(
        second.mqtt.broker, "tcp://broker-b:1883",
        "reload 必须返回改后的 broker（热重载生效）"
    );
    assert_eq!(
        second.mqtt.publish_interval, 30,
        "reload 必须返回改后的 publish_interval"
    );
}

/// 启动加载要清扫上次异常退出留下的 tmp，且不得误删同目录其它文件。
#[test]
fn load_cleans_stale_tmp_files_only() {
    let dir = tempdir().expect("should succeed");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);
    loader
        .save(&GatewayConfig::default())
        .expect("save should succeed");

    let stale = dir.path().join("config.json.tmp.999.1.1");
    std::fs::write(&stale, b"{}").expect("write stale tmp");
    let unrelated = dir.path().join("notes.txt");
    std::fs::write(&unrelated, b"keep").expect("write unrelated");

    loader.load().expect("load should succeed");

    assert!(!stale.exists(), "残留临时配置必须被清理");
    assert!(unrelated.exists(), "不得误删同目录其它文件");
}

/// 设备级变比同样走 validate_ratio：只兜底 points 会让存量设备 0 变比阻断加载（第 4 项）。
#[test]
fn legacy_device_ratio_is_sanitized() {
    let dev: crate::config::DeviceConfig = serde_json::from_value(serde_json::json!({
        "id": "d1",
        "name": "dev1",
        "template": "tpl",
        "bus": "b1",
        "protocol": "modbus",
        "address": "1",
        "ct_ratio": 0.0,
        "pt_ratio": -1.0,
    }))
    .expect("device json");
    let mut cfg = GatewayConfig {
        devices: Some(vec![dev]),
        ..GatewayConfig::default()
    };

    sanitize_legacy_ratios(&mut cfg);
    let d = &cfg.devices.as_ref().expect("devices")[0];
    assert_eq!(d.ct_ratio, None, "设备级 0 变比应降级为未配置");
    assert_eq!(d.pt_ratio, None, "设备级负变比应降级为未配置");
}

/// 存量点位 scale=0 / 非法公式：加载兜底后可与新校验共存，不阻断升级。
#[test]
fn legacy_zero_scale_and_invalid_formula_are_sanitized() {
    let mut cfg = GatewayConfig {
        points: vec![crate::config::PointConfig {
            id: "p1".to_string(),
            scale: 0.0,
            formula: Some("raw*".to_string()),
            ..Default::default()
        }],
        ..GatewayConfig::default()
    };
    assert!(cfg.validate_all().is_err(), "未兜底前新校验必须拒绝脏点位");

    sanitize_legacy_point_scale_and_formula(&mut cfg);
    assert_eq!(cfg.points[0].scale, 1.0, "scale=0 应归一为 1.0");
    assert_eq!(cfg.points[0].formula, None, "非法公式应清空");
}

/// 启动/热重载加载配置时，启用中的 north_targets 必须映射到 mqtt/webhook 运行节；
/// 全为 off 的存量目标列表不得改动既有 mqtt/webhook 配置。
#[test]
fn load_maps_enabled_north_target_but_keeps_manual_channels_when_all_off() {
    let dir = tempdir().expect("temp dir");
    let path = dir.path().join("config.json");
    let loader = ConfigLoader::new(&path);

    let mqtt_target = crate::config::NorthTargetConfig {
        name: "t1".into(),
        proto: "MQTT".into(),
        host: "10.0.0.9".into(),
        port: "1883".into(),
        on: true,
        opts: serde_json::json!({"MQTT": {"topic": "factory/data", "auth": "不认证", "tls": "不加密", "keep": "30"}}),
        send: serde_json::json!({"ptCycle": "60", "reportMode": "snapshot"}),
        ..Default::default()
    };
    let cfg = GatewayConfig {
        north_targets: vec![mqtt_target],
        ..GatewayConfig::default()
    };
    // 模拟旧版本磁盘配置：尚无 `reporting` 分节（新版本 serde 会显式写出默认值，
    // 旧配置则完全没有该键；迁移只在旧配置形态下触发）。
    let mut legacy_value = serde_json::to_value(&cfg).expect("serialize cfg");
    legacy_value
        .as_object_mut()
        .expect("config object")
        .remove("reporting");
    std::fs::write(
        &path,
        serde_json::to_vec_pretty(&legacy_value).expect("encode cfg"),
    )
    .expect("write legacy config");
    assert!(!cfg.mqtt.enabled);
    let loaded = loader.load().expect("load should map enabled target");
    assert!(loaded.mqtt.enabled, "启用中的 MQTT 目标应驱动 mqtt 运行节");
    assert_eq!(loaded.mqtt.broker, "tcp://10.0.0.9:1883");
    assert_eq!(loaded.mqtt.topic, "factory/data");
    assert_eq!(loaded.mqtt.keep_alive, Some(30));
    assert_eq!(
        loaded.mqtt.publish_interval, 60,
        "目标 send.ptCycle 应映射到 mqtt.publish_interval"
    );
    assert_eq!(
        loaded.reporting.default_policy.strategy,
        crate::config::ReportStrategy::LatestSnapshot,
        "旧目标 send.reportMode=snapshot 应迁移为全局默认 latest_snapshot"
    );

    // 全 off 目标 + 手工 mqtt 配置：加载不得把手工通道关掉
    let off_target = crate::config::NorthTargetConfig {
        name: "off".into(),
        proto: "MQTT".into(),
        host: "10.0.0.10".into(),
        port: "1883".into(),
        on: false,
        opts: serde_json::json!({"MQTT": {"topic": "other/data"}}),
        ..Default::default()
    };
    let manual = GatewayConfig {
        mqtt: crate::config::MqttConfig {
            enabled: true,
            broker: "mqtt://127.0.0.1:1883".into(),
            topic: "manual/data".into(),
            ..Default::default()
        },
        north_targets: vec![off_target],
        ..GatewayConfig::default()
    };
    loader.save(&manual).expect("save manual");
    let reloaded = loader.load().expect("load manual");
    assert!(reloaded.mqtt.enabled, "全 off 目标不应禁用既有 mqtt");
    assert_eq!(reloaded.mqtt.broker, "mqtt://127.0.0.1:1883");
    assert_eq!(reloaded.mqtt.topic, "manual/data");
}

/// 存量 strict 字段（data_type/byte_order/function_code/register_count/聚合窗口上限）
/// 必须有加载兜底，否则升级后 validate_all 失败导致网关起不来。
#[test]
fn legacy_strict_fields_are_sanitized_on_load() {
    let dev: crate::config::DeviceConfig = serde_json::from_value(serde_json::json!({
        "id": "d1",
        "name": "设备A",
        "template": "tpl",
        "bus": "/dev/ttyS1",
        "protocol": "modbus",
        "address": "1",
        "byte_order": "BOGUS",
    }))
    .expect("device json");

    let mut cfg = GatewayConfig {
        points: vec![crate::config::PointConfig {
            id: "p1".to_string(),
            protocol: "modbus".to_string(),
            data_type: Some("float128".to_string()),
            byte_order: Some("BOGUS".to_string()),
            function_code: Some(99),
            register_count: Some(999),
            report_policy: Some(crate::config::ReportPolicy::window_aggregate(
                u64::MAX,
                crate::engine::model::AggFn::Avg,
                0.0,
                0,
            )),
            ..Default::default()
        }],
        devices: Some(vec![dev]),
        ..GatewayConfig::default()
    };

    sanitize_legacy_strict_fields(&mut cfg);

    let p = &cfg.points[0];
    assert_eq!(p.data_type, None, "非法 data_type 应清空");
    assert_eq!(p.byte_order, None, "非法 byte_order 应清空");
    assert_eq!(p.function_code, None, "非法 function_code 应清空");
    assert_eq!(p.register_count, None, "越界 register_count 应清空");
    assert_eq!(
        p.report_policy.as_ref().map(|p| p.strategy),
        Some(crate::config::ReportStrategy::FullDetail),
        "非法聚合策略应降级为 full_detail，避免阻断启动"
    );
    assert_eq!(
        cfg.devices.as_ref().unwrap()[0].byte_order,
        None,
        "设备级非法 byte_order 应清空"
    );

    // window=0 同样兜底到 1
    let mut cfg0 = GatewayConfig {
        points: vec![crate::config::PointConfig {
            id: "p0".to_string(),
            protocol: "modbus".to_string(),
            report_policy: Some(crate::config::ReportPolicy::window_aggregate(
                0,
                crate::engine::model::AggFn::Avg,
                0.0,
                0,
            )),
            ..Default::default()
        }],
        ..GatewayConfig::default()
    };
    sanitize_legacy_strict_fields(&mut cfg0);
    assert_eq!(
        cfg0.points[0].report_policy.as_ref().unwrap().strategy,
        crate::config::ReportStrategy::FullDetail
    );
}

/// 存量表计手工点位缺 DI / 地址非法：加载兜底为停用并留痕，不能阻断整机升级启动。
#[test]
fn legacy_meter_points_with_invalid_addressing_are_disabled_on_load() {
    let mut cfg = GatewayConfig {
        points: vec![
            crate::config::PointConfig {
                id: "dlt-bad".to_string(),
                bus: "b1".to_string(),
                protocol: "dlt645".to_string(),
                address: "12A".to_string(),
                interval: 10,
                ..Default::default()
            },
            crate::config::PointConfig {
                id: "cjt-bad-di".to_string(),
                bus: "b1".to_string(),
                protocol: "cjt188".to_string(),
                address: "12345678901234".to_string(),
                data_id: Some("0001".to_string()),
                interval: 10,
                ..Default::default()
            },
            crate::config::PointConfig {
                id: "dlt-ok".to_string(),
                bus: "b1".to_string(),
                protocol: "dlt645".to_string(),
                address: "123456789012".to_string(),
                data_id: Some("00010000".to_string()),
                interval: 10,
                ..Default::default()
            },
        ],
        ..GatewayConfig::default()
    };
    sanitize_legacy_strict_fields(&mut cfg);
    assert!(!cfg.points[0].enabled, "地址非法存量点应降级停用");
    assert!(!cfg.points[1].enabled, "DI 长度不符存量点应降级停用");
    assert!(cfg.points[2].enabled, "合法存量点不得被停用");
    cfg.validate_all()
        .expect("兜底停用后存量配置应能通过 validate_all 启动");
}
