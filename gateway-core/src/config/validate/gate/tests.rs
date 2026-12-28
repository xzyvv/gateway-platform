use crate::config::mqtt::MqttTlsConfig;
use crate::config::GatewayConfig;

fn cfg_with_mqtt(broker: &str, tls: Option<MqttTlsConfig>) -> GatewayConfig {
    let mut cfg = GatewayConfig::default();
    cfg.mqtt.enabled = true;
    cfg.mqtt.broker = broker.to_string();
    cfg.mqtt.tls = tls;
    cfg
}

/// P1 配置化：队列行数上限的范围校验。默认值必须与配置化前一致（100 万），
/// 越界值必须在配置期被拒（运行期淘汰线与水位判定都依赖它）。
#[test]
fn queue_max_rows_range_is_validated() {
    let cfg = GatewayConfig::default();
    assert_eq!(cfg.queue.max_rows, 1_000_000, "默认值必须保持不变");
    cfg.validate_all().expect("默认配置必须合法");

    for bad in [0, 199_999, 50_000_001] {
        let mut cfg = GatewayConfig::default();
        cfg.queue.max_rows = bad;
        let errs = cfg.validate_all().expect_err("越界上限必须被拒");
        assert!(
            errs.iter().any(|e| e.contains("queue.max_rows")),
            "错误信息应指明具体字段: {:?}",
            errs
        );
    }
}

/// P1 配置化：WS 并发连接上限的范围校验。默认值必须保持 64。
#[test]
fn realtime_max_subscribers_range_is_validated() {
    let mut cfg = GatewayConfig::default();
    let mut web: crate::config::WebConfig =
        serde_json::from_str("{}").expect("WebConfig 全字段都有 serde 默认");
    assert_eq!(web.realtime_max_subscribers, 64);

    web.realtime_max_subscribers = 0;
    cfg.web = Some(web);
    let errs = cfg.validate_all().expect_err("0 个连接必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("realtime_max_subscribers")),
        "错误信息应指明具体字段: {:?}",
        errs
    );

    let mut web: crate::config::WebConfig = serde_json::from_str("{}").unwrap();
    web.realtime_max_subscribers = crate::config::REALTIME_MAX_SUBSCRIBERS_MAX + 1;
    cfg.web = Some(web);
    assert!(cfg.validate_all().is_err(), "超过上限必须被拒");
}

/// `insecure_skip_verify` 未实现，必须在配置期拒绝，而不是只打一行日志。
#[test]
fn mqtt_insecure_skip_verify_is_rejected_at_config_time() {
    let cfg = cfg_with_mqtt(
        "mqtts://broker.example:8883",
        Some(MqttTlsConfig {
            ca_cert_path: None,
            insecure_skip_verify: true,
            client_cert_path: None,
            client_key_path: None,
        }),
    );
    let errs = cfg.validate_all().expect_err("应拒绝未实现的开关");
    assert!(
        errs.iter().any(|e| e.contains("insecure_skip_verify")),
        "错误信息应指明具体字段: {:?}",
        errs
    );
}

/// 明文链路下配置 TLS 证书材料会被静默忽略，同样属于撒谎，必须拒绝。
#[test]
fn mqtt_tls_material_on_plaintext_scheme_is_rejected() {
    let cfg = cfg_with_mqtt(
        "mqtt://broker.example:1883",
        Some(MqttTlsConfig {
            ca_cert_path: Some("/etc/gateway/ca.pem".to_string()),
            insecure_skip_verify: false,
            client_cert_path: None,
            client_key_path: None,
        }),
    );
    let errs = cfg.validate_all().expect_err("明文链路配置 TLS 材料应拒绝");
    assert!(
        errs.iter().any(|e| e.contains("不会生效")),
        "应说明该配置不生效: {:?}",
        errs
    );
}

/// 正例：wss + 自定义 CA 是合法组合（此前该组合被静默丢弃）。
#[test]
fn mqtt_wss_with_custom_ca_is_accepted() {
    let cfg = cfg_with_mqtt(
        "wss://broker.example:8084/mqtt",
        Some(MqttTlsConfig {
            ca_cert_path: Some("/etc/gateway/ca.pem".to_string()),
            insecure_skip_verify: false,
            client_cert_path: None,
            client_key_path: None,
        }),
    );
    cfg.validate_all().expect("wss + 自定义 CA 应通过校验");
}

/// broker scheme 白名单必须与运行时 ``parse_broker`` 支持的一致。
#[test]
fn mqtt_broker_scheme_matches_runtime_parser() {
    for broker in [
        "tcp://localhost:1883", // 出厂 config.json / dummy 配置使用的写法
        "tls://broker:8883",    // MQTT over TLS
        "mqtt://broker:1883",
        "mqtts://broker:8883",
        "ws://broker:9001/mqtt",
        "wss://broker:8084/mqtt",
        "localhost:1883", // 裸 host:port，parse_broker 按 tcp://1883 处理
    ] {
        let cfg = cfg_with_mqtt(broker, None);
        cfg.validate_all()
            .unwrap_or_else(|e| panic!("{broker} 应通过配置校验: {e:?}"));
    }

    // 不支持的 scheme 仍要拒绝：否则 parse_broker 会把 "http://x" 当主机名
    for broker in ["http://broker:1883", ""] {
        let cfg = cfg_with_mqtt(broker, None);
        let errs = cfg.validate_all().expect_err("非法 broker 应被拒绝");
        assert!(
            errs.iter().any(|e| e.contains("mqtt.broker")),
            "{broker:?}: {errs:?}"
        );
    }
}

/// 点位 id 是队列去重索引 `(point_id, timestamp)` 与采集 HashMap 的键，必须全局唯一。
/// 整份写入 / 手工编辑 config 两条路径此前都能写入重复 id 并静默丢数。
#[test]
fn duplicate_point_ids_are_rejected_by_gate() {
    let mut cfg = GatewayConfig::default();
    let mut first = point_with("modbus");
    first.id = "dup".to_string();
    let mut second = point_with("modbus");
    second.id = "dup".to_string();
    cfg.points.push(first);
    cfg.points.push(second);

    let errs = cfg.validate_all().expect_err("重复点位 id 必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("id") && e.contains("重复")),
        "错误应指明重复点位: {errs:?}"
    );
}

#[test]
fn distinct_point_ids_pass_gate() {
    let mut cfg = GatewayConfig::default();
    let mut first = point_with("modbus");
    first.id = "p1".to_string();
    first.address_num = Some(1);
    let mut second = point_with("modbus");
    second.id = "p2".to_string();
    second.address_num = Some(2);
    cfg.points.push(first);
    cfg.points.push(second);

    cfg.validate_all().expect("不同 id 的点位应通过校验");
}

// ===== 配置负例：未知协议 / 非法枚举 / 缺失必填，必须在门禁期 fail-fast =====

fn point_with(protocol: &str) -> crate::config::PointConfig {
    crate::config::PointConfig {
        id: "p1".to_string(),
        bus: "bus1".to_string(),
        protocol: protocol.to_string(),
        address: "1".to_string(),
        interval: 10,
        ..Default::default()
    }
}

/// 拼写错误的协议名不能等到运行期建 Collector 时才暴露。
#[test]
fn unknown_point_protocol_is_rejected_by_gate() {
    let mut cfg = GatewayConfig::default();
    cfg.points.push(point_with("modbu"));
    let errs = cfg.validate_all().expect_err("未知协议名应被拒绝");
    assert!(
        errs.iter()
            .any(|e| e.contains("points[0].protocol") && e.contains("modbu")),
        "错误应定位到 points[0].protocol 并回显非法值: {:?}",
        errs
    );
}

/// Modbus 点位起始地址 + 寄存器宽度不得越过 65535（16 位地址空间边界）。
#[test]
fn modbus_point_span_overflow_rejected_by_gate() {
    let mut cfg = GatewayConfig::default();
    let mut ok = point_with("modbus");
    ok.address_num = Some(65534);
    ok.data_type = Some("u32".into());
    cfg.points.push(ok);
    assert!(
        cfg.validate_all().is_ok(),
        "65534 + 2 寄存器 = 65536 应合法: {:?}",
        cfg.validate_all().err()
    );

    let mut bad = point_with("modbus");
    bad.id = "p_overflow".into();
    bad.address_num = Some(65535);
    bad.data_type = Some("f32".into());
    cfg.points.push(bad);
    let errs = cfg.validate_all().expect_err("65535 + 2 寄存器应被拒绝");
    assert!(
        errs.iter()
            .any(|e| e.contains("地址区间越界") && e.contains("p_overflow")),
        "应指出 Modbus 地址区间越界: {:?}",
        errs
    );
}

/// 功能码必须按协议分流校验。
///
/// 旧实现用 Modbus 白名单（1~6/15/16）校验所有协议，导致 DLT645 的
/// 写通信地址(0x0C=12)/写密码(0x0F=15) 与 CJT188 的写通信地址(0x15=21)
/// 存不进配置；同时 Modbus 点位配上 DLT645 控制码又会被静默写错。
#[test]
fn function_code_is_validated_per_protocol() {
    // DLT645：0x0C 写通信地址必须能存进去
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("dlt645");
    p.function_code = Some(0x0C);
    cfg.points.push(p);
    assert!(
        cfg.validate_all().is_ok(),
        "DLT645 写通信地址(0x0C) 应通过校验: {:?}",
        cfg.validate_all().err()
    );

    // DLT645：0x0F 写密码同样合法
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("dlt645");
    p.function_code = Some(0x0F);
    cfg.points.push(p);
    assert!(cfg.validate_all().is_ok(), "DLT645 写密码(0x0F) 应通过校验");

    // CJT188：0x15 写通信地址
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("cjt188");
    p.function_code = Some(0x15);
    cfg.points.push(p);
    assert!(
        cfg.validate_all().is_ok(),
        "CJT188 写通信地址(0x15) 应通过校验"
    );

    // Modbus：常规功能码必须照旧合法
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("modbus");
    p.address_num = Some(0);
    p.function_code = Some(3);
    cfg.points.push(p);
    assert!(cfg.validate_all().is_ok(), "Modbus FC03 应通过校验");

    // Modbus：DLT645 控制码必须被拒（否则会静默写错设备）
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("modbus");
    p.address_num = Some(0);
    p.function_code = Some(0x0C);
    cfg.points.push(p);
    let errs = cfg
        .validate_all()
        .expect_err("Modbus 配 DLT645 控制码应被拒绝");
    assert!(
        errs.iter()
            .any(|e| e.contains("function_code") && e.contains("12")),
        "错误应指出 function_code 非法: {:?}",
        errs
    );

    // DLT645：不认识的控制码不阻断加载（存量配置可能带 Modbus 遗留值），
    // 运行期会落到「写数据」分支，属于无害降级而非静默写错寄存器。
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("dlt645");
    p.function_code = Some(3);
    p.data_id = Some("00010000".into());
    cfg.points.push(p);
    assert!(
        cfg.validate_all().is_ok(),
        "DLT645 未知控制码不应阻断配置加载: {:?}",
        cfg.validate_all().err()
    );
}

/// 手工表计点位必须配置合法 DI 与纯数字 BCD 通信地址。
#[test]
fn meter_point_addressing_is_validated_for_manual_points() {
    // 缺 data_id 的读点必须被拒
    let mut cfg = GatewayConfig::default();
    let p = point_with("dlt645");
    cfg.points.push(p);
    let errs = cfg.validate_all().expect_err("DLT645 缺 data_id 必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("data_id")),
        "错误应指明 data_id: {errs:?}"
    );

    // 非法 DI 格式（非 hex / 位数不符）必须被拒
    for bad_di in ["ZZZZZZZZ", "0001", "0x0001000000"] {
        let mut cfg = GatewayConfig::default();
        let mut p = point_with("dlt645");
        p.data_id = Some(bad_di.into());
        cfg.points.push(p);
        assert!(
            cfg.validate_all()
                .err()
                .is_some_and(|errs| errs.iter().any(|e| e.contains("data_id"))),
            "DLT645 非法 DI {bad_di:?} 应被拒"
        );
    }

    // 非法通信地址（非数字 / 超长）必须被拒
    for bad_addr in ["", "12A", "1234567890123"] {
        let mut cfg = GatewayConfig::default();
        let mut p = point_with("dlt645");
        p.data_id = Some("00010000".into());
        p.address = bad_addr.into();
        cfg.points.push(p);
        assert!(
            cfg.validate_all()
                .err()
                .is_some_and(|errs| errs.iter().any(|e| e.contains("address"))),
            "DLT645 非法地址 {bad_addr:?} 应被拒"
        );
    }

    // 合法 DLT645 点位通过
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("dlt645");
    p.data_id = Some("0x00010000".into());
    p.address = "1234567890".into();
    cfg.points.push(p);
    cfg.validate_all().expect("合法 DLT645 点位应通过");

    // CJT188 方言决定 DI 位数：默认 14 位，2004 总线 4 位
    let mut cfg = GatewayConfig::default();
    cfg.buses.push(crate::config::BusConfig {
        port_name: "bus1".to_string(),
        protocol: "cjt188".to_string(),
        variant: Some("2004".to_string()),
        ..Default::default()
    });
    let mut p = point_with("cjt188");
    p.address = "12345678901234".into();
    p.data_id = Some("901F".into());
    cfg.points.push(p);
    cfg.validate_all().expect("2004 方言 4 位 DI 应通过");

    cfg.points[0].data_id = Some("901F0012345678".into());
    let errs = cfg.validate_all().expect_err("2004 方言不接受 14 位 DI");
    assert!(errs.iter().any(|e| e.contains("data_id")), "{errs:?}");
}

#[test]
fn unknown_bus_protocol_is_rejected_by_gate() {
    let mut cfg = GatewayConfig::default();
    cfg.buses.push(crate::config::BusConfig {
        port_name: "bus1".to_string(),
        protocol: "not-a-protocol".to_string(),
        ..Default::default()
    });
    let errs = cfg.validate_all().expect_err("未知总线协议应被拒绝");
    assert!(
        errs.iter()
            .any(|e| e.contains("buses[0].protocol") && e.contains("not-a-protocol")),
        "错误应定位到 buses[0].protocol: {:?}",
        errs
    );
}

/// 非法枚举字符串必须报错，而不是静默回退到默认值（ABCD / None）。
#[test]
fn illegal_enum_strings_are_rejected_not_silently_defaulted() {
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("modbus");
    p.address_num = Some(0);
    p.data_type = Some("float128".to_string());
    p.byte_order = Some("ABCDE".to_string());
    cfg.points.push(p);

    let errs = cfg.validate_all().expect_err("非法枚举值应被拒绝");
    assert!(
        errs.iter().any(|e| e.contains("data_type")),
        "应指出非法 data_type: {:?}",
        errs
    );
    assert!(
        errs.iter().any(|e| e.contains("byte_order")),
        "应指出非法 byte_order: {:?}",
        errs
    );
}

/// `Option<SelfHealConfig>` 上的 `#[validate(nested)]` 必须真正生效。
///
/// 本文件上方对 `devices` / `points[].aggregation` / `buses[].opcua` 都做了
/// 手动展开，理由是「validator 未给 `Option<T>` 实现 `Validate`」。但实测
/// validator 0.21 + validator_derive 0.20 的 derive 对 `#[validate(nested)]`
/// 额外做了 Option 包裹（`if let Some(ref field) = ...`），嵌套校验照样跑。
/// 本用例把这一事实钉死：若将来升级 validator 导致 nested 失效，
/// `self_heal` 的 range 约束（周期/去抖/窗口等必须 >= 1）会静默失效，
/// 现场表现为自愈执行器按 0 周期疯狂重试。
#[test]
fn self_heal_option_nested_validation_is_enforced() {
    let cfg = GatewayConfig {
        self_heal: Some(crate::config::SelfHealConfig {
            enabled: true,
            check_interval_secs: 0, // 违反 range(min = 1)
            ..Default::default()
        }),
        ..Default::default()
    };
    let errs = cfg
        .validate_all()
        .expect_err("self_heal 嵌套校验必须生效，0 周期应被拒绝");
    assert!(
        errs.iter()
            .any(|e| e.contains("self_heal") && e.contains("check_interval_secs")),
        "错误应定位到 self_heal.check_interval_secs: {:?}",
        errs
    );
}

/// 缺失必填字段（周期为 0 / Modbus 缺寻址字段 / 总线协议为空）一次性全部报出。
#[test]
fn missing_required_fields_are_rejected_by_gate() {
    let mut cfg = GatewayConfig::default();
    cfg.buses.push(crate::config::BusConfig {
        port_name: "bus1".to_string(),
        protocol: String::new(), // 必填但为空
        ..Default::default()
    });
    let mut p = point_with("modbus");
    p.interval = 0; // 必填，且 0 会让采集永不触发
    p.address_num = None; // Modbus 寻址只认该字段
    cfg.points.push(p);

    let errs = cfg.validate_all().expect_err("缺失必填字段应被拒绝");
    assert!(
        errs.iter().any(|e| e.contains("buses[0].protocol")),
        "应指出空协议总线: {:?}",
        errs
    );
    assert!(
        errs.iter().any(|e| e.contains("interval")),
        "应指出 interval 非法: {:?}",
        errs
    );
    assert!(
        errs.iter().any(|e| e.contains("address_num")),
        "应指出 Modbus 缺 address_num: {:?}",
        errs
    );
}

/// 周期冲突校验：上报周期是周期上报/周期合并的统一节拍，采集周期必须严格小于它。
#[test]
fn cycle_conflict_requires_interval_strictly_less_than_publish_interval() {
    let mut cfg = GatewayConfig::default();
    cfg.mqtt.enabled = true;
    cfg.mqtt.publish_interval = 5;
    cfg.points = vec![serde_json::from_str(
        r#"{"id":"p1","name":"p1","device_id":"d1","bus":"","protocol":"modbus","address":"1","data_type":"u16","interval":5}"#,
    )
    .expect("minimal point config")];

    assert!(
        cfg.validate_cycle_conflict().is_err(),
        "必须拒绝 interval == publish_interval"
    );

    cfg.points[0].interval = 4;
    cfg.validate_cycle_conflict()
        .expect("4s 采样 / 5s 上报应通过");
}

/// N19：仅启用 Webhook 时 ptCycle 同样写入 publish_interval 驱动策略节拍，
/// 周期冲突校验不能因 mqtt.enabled=false 而跳过。
#[test]
fn cycle_conflict_applies_to_webhook_only_mode() {
    let mut cfg = GatewayConfig::default();
    cfg.mqtt.enabled = false;
    cfg.mqtt.publish_interval = 5;
    cfg.webhook = Some(crate::config::WebhookConfig {
        enabled: true,
        url: "http://127.0.0.1:8080/api/energy".into(),
        ..Default::default()
    });
    cfg.points = vec![serde_json::from_str(
        r#"{"id":"p1","name":"p1","device_id":"d1","bus":"","protocol":"modbus","address":"1","data_type":"u16","interval":5}"#,
    )
    .expect("minimal point config")];

    assert!(
        cfg.validate_cycle_conflict().is_err(),
        "Webhook-only 也必须拒绝 interval == publish_interval"
    );
    cfg.points[0].interval = 4;
    cfg.validate_cycle_conflict()
        .expect("Webhook-only 4s 采样 / 5s 上报应通过");

    cfg.webhook = None;
    cfg.points[0].interval = 5;
    cfg.validate_cycle_conflict()
        .expect("两条北向通道都停用时不做周期冲突校验");
}

/// 上报策略语义校验：window_aggregate 必须带合法窗口，死区必须有限且 >= 0。
#[test]
fn report_policy_semantic_validation() {
    use crate::config::{ReportPolicy, ReportStrategy};
    use crate::engine::model::AggFn;

    let mut cfg = GatewayConfig {
        points: vec![serde_json::from_str(
            r#"{"id":"p1","name":"p1","device_id":"d1","bus":"","protocol":"modbus","address":"1","slave_id":1,"address_num":0,"function_code":3,"data_type":"u16","interval":1}"#,
        )
        .expect("minimal point config")],
        ..Default::default()
    };

    cfg.points[0].report_policy = Some(ReportPolicy {
        strategy: ReportStrategy::WindowAggregate,
        window_secs: None,
        function: Some(AggFn::Avg),
        deadband: 0.0,
        heartbeat_secs: 0,
    });
    let errs = cfg.validate_all().expect_err("缺窗口必须被拒");
    assert!(errs.iter().any(|e| e.contains("window_secs")), "{errs:?}");

    cfg.points[0].report_policy = Some(ReportPolicy::window_aggregate(0, AggFn::Avg, 0.0, 0));
    assert!(cfg.validate_all().is_err(), "window=0 必须被拒");

    cfg.points[0].report_policy = Some(ReportPolicy::window_aggregate(5, AggFn::Avg, 0.0, 0));
    cfg.validate_all().expect("合法 window_aggregate 应通过");

    cfg.points[0].report_policy = Some(ReportPolicy::immediate(-1.0, 0));
    let errs = cfg.validate_all().expect_err("负死区必须被拒");
    assert!(errs.iter().any(|e| e.contains("deadband")), "{errs:?}");

    // 全局默认策略同样校验
    let mut cfg2 = GatewayConfig::default();
    cfg2.reporting.default_policy = ReportPolicy::immediate(f64::NAN, 0);
    let errs = cfg2.validate_all().expect_err("全局默认策略非法必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("reporting.default_policy")),
        "{errs:?}"
    );
}

// ===== 展开后点位（模板点位）校验：validate_all 看不到模板库 =====

fn tpl_point(id: &str, interval: u64) -> crate::config::PointConfig {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "bus": "b1",
        "protocol": "modbus",
        "address": "40001",
        "address_num": 0,
        "slave_id": 1,
        "interval": interval,
        "scale": 1.0,
    }))
    .expect("PointConfig 必填字段齐全")
}

/// 跨源撞名（手工点位 ↔ 模板展开点位）必须被拦下：
/// 队列键 `(point_id, timestamp)` 不含 device_id，同 id 会在同批次互相覆盖。
#[test]
fn expanded_points_reject_cross_source_duplicate_ids() {
    let pts = vec![tpl_point("dup", 5), tpl_point("dup", 5)];
    let mqtt = GatewayConfig::default().mqtt;
    let errs = crate::config::validate_expanded_points(&pts, 1, &mqtt, &[]);
    assert!(
        errs.iter().any(|e| e.contains("重复") && e.contains("dup")),
        "必须报告跨源重复 id: {errs:?}"
    );
}

/// 模板点位不经过 validate_all：周期 >= 北向周期、非法上报策略都必须在展开后补拦。
#[test]
fn expanded_points_check_template_cycle_and_report_policy() {
    let mut mqtt = GatewayConfig::default().mqtt;
    mqtt.enabled = true;
    mqtt.publish_interval = 10;

    let mut p = tpl_point("tpl", 10);
    p.report_policy = Some(crate::config::ReportPolicy {
        strategy: crate::config::ReportStrategy::WindowAggregate,
        window_secs: None,
        function: None,
        deadband: 0.0,
        heartbeat_secs: 0,
    });
    let errs = crate::config::validate_expanded_points(&[p], 0, &mqtt, &[]);
    assert!(
        errs.iter().any(|e| e.contains("采集周期")),
        "模板点位周期 >= 北向周期必须报错: {errs:?}"
    );
    assert!(
        errs.iter().any(|e| e.contains("window_secs")),
        "模板点位非法上报策略必须报错: {errs:?}"
    );
}

/// 手工点位部分已由 validate_all 校验，validate_expanded_points 不得重复报错。
#[test]
fn expanded_points_skip_already_validated_manual_range() {
    let mut mqtt = GatewayConfig::default().mqtt;
    mqtt.enabled = true;
    mqtt.publish_interval = 10;
    let pts = vec![tpl_point("manual-ok", 5)];
    let errs = crate::config::validate_expanded_points(&pts, 1, &mqtt, &[]);
    assert!(errs.is_empty(), "手工点位不应被重复校验: {errs:?}");
}

/// 停用点位不参与采集：周期冲突不得阻断保存（第 5 项）。
#[test]
fn disabled_points_skip_cycle_conflicts() {
    let mut mqtt = GatewayConfig::default().mqtt;
    mqtt.enabled = true;
    mqtt.publish_interval = 10;
    let mut p = tpl_point("off", 30);
    p.enabled = false;
    let cfg = GatewayConfig {
        mqtt,
        points: vec![p],
        ..GatewayConfig::default()
    };
    cfg.validate_all().expect("停用点位不应因周期规则被拒");
}

/// webhook 分节此前完全无校验：坏值必须在保存/启动前给出可读错误（第 6 项）。
#[test]
fn webhook_semantic_errors_reject_broken_config() {
    let cfg = GatewayConfig {
        webhook: Some(crate::config::WebhookConfig {
            enabled: true,
            url: "ftp://example.com/hook".into(),
            timeout_secs: 0,
            batch_size: 0,
            interval_ms: 0,
            max_retries: 1000,
            ..Default::default()
        }),
        ..GatewayConfig::default()
    };
    let errs = cfg.validate_all().expect_err("坏 webhook 必须被拒");
    for field in [
        "webhook.url",
        "webhook.timeout_secs",
        "webhook.batch_size",
        "webhook.interval_ms",
        "webhook.max_retries",
    ] {
        assert!(
            errs.iter().any(|e| e.contains(field)),
            "应报告 {field}: {errs:?}"
        );
    }
}

/// 附加发布主题的元素不参与 validator 嵌套校验，必须逐个字面校验（第 7 项）。
#[test]
fn mqtt_extra_topics_are_validated_element_wise() {
    let mut mqtt = GatewayConfig::default().mqtt;
    mqtt.extra_topics = vec!["ok/topic".into(), "bad/#".into()];
    let cfg = GatewayConfig {
        mqtt,
        ..GatewayConfig::default()
    };
    let errs = cfg.validate_all().expect_err("通配符主题必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("extra_topics[1]")),
        "错误应定位到具体主题: {errs:?}"
    );
}

/// byte_order 只对数值解码族校验：非数值协议的历史遗留值不得阻断加载（第 9 项）。
#[test]
fn byte_order_only_validated_for_numeric_protocols() {
    let mut p = tpl_point("p1", 5);
    p.protocol = "iec104".into();
    p.byte_order = Some("ABCD".into());
    let cfg = GatewayConfig {
        points: vec![p],
        ..GatewayConfig::default()
    };
    let errs = cfg.validate_all().err().unwrap_or_default();
    assert!(
        !errs.iter().any(|e| e.contains("byte_order")),
        "非数值协议不应校验 byte_order: {errs:?}"
    );

    let mut bad = tpl_point("p2", 5);
    bad.byte_order = Some("ZZZZ".into());
    let cfg = GatewayConfig {
        points: vec![bad],
        ..GatewayConfig::default()
    };
    let errs = cfg
        .validate_all()
        .expect_err("数值协议的非法 byte_order 仍须拒绝");
    assert!(
        errs.iter().any(|e| e.contains("byte_order")),
        "应报告 byte_order: {errs:?}"
    );
}

/// 设备级 byte_order 同样按协议门控（第 9 项）。
#[test]
fn device_byte_order_is_protocol_gated() {
    let dev: crate::config::DeviceConfig = serde_json::from_value(serde_json::json!({
        "id": "d1",
        "name": "dev1",
        "template": "t1",
        "bus": "b1",
        "protocol": "iec104",
        "address": "1",
        "byte_order": "ABCD",
    }))
    .expect("DeviceConfig 必填字段齐全");
    let cfg = GatewayConfig {
        devices: Some(vec![dev]),
        ..GatewayConfig::default()
    };
    let errs = cfg.validate_all().err().unwrap_or_default();
    assert!(
        !errs.iter().any(|e| e.contains("byte_order")),
        "非数值协议设备不应校验 byte_order: {errs:?}"
    );
}

/// ack_timeout_secs=0 会让 QoS1 每条消息立即超时，keep_alive 越界只靠运行期兜底：
/// 两者必须在配置期拦截（第 3 项）。
#[test]
fn mqtt_ack_timeout_and_keep_alive_are_validated() {
    let base_mqtt = GatewayConfig::default().mqtt;

    for (ack, should_err) in [(Some(0u64), true), (Some(3601), true), (Some(10), false)] {
        let mut mqtt = base_mqtt.clone();
        mqtt.enabled = true;
        mqtt.ack_timeout_secs = ack;
        let cfg = GatewayConfig {
            mqtt,
            ..GatewayConfig::default()
        };
        let errs = cfg.validate_all().err().unwrap_or_default();
        assert_eq!(
            errs.iter().any(|e| e.contains("ack_timeout_secs")),
            should_err,
            "ack_timeout_secs={ack:?} errs={errs:?}"
        );
    }

    for (keep, should_err) in [(Some(1u64), true), (Some(30), false)] {
        let mut mqtt = base_mqtt.clone();
        mqtt.enabled = true;
        mqtt.keep_alive = keep;
        let cfg = GatewayConfig {
            mqtt,
            ..GatewayConfig::default()
        };
        let errs = cfg.validate_all().err().unwrap_or_default();
        assert_eq!(
            errs.iter().any(|e| e.contains("keep_alive")),
            should_err,
            "keep_alive={keep:?} errs={errs:?}"
        );
    }
}

/// 模板展开点位必须执行与手工点位同口径的寻址/解码/公式语义校验。
#[test]
fn expanded_points_validate_addressing_decode_and_formula_semantics() {
    let mqtt = GatewayConfig::default().mqtt;

    let mut missing_addr = tpl_point("p-addr", 5);
    missing_addr.address_num = None;
    let errs = crate::config::validate_expanded_points(&[missing_addr], 0, &mqtt, &[]);
    assert!(
        errs.iter().any(|e| e.contains("address_num")),
        "Modbus 展开点位缺 address_num 必须报错: {errs:?}"
    );

    let mut bad_type = tpl_point("p-dt", 5);
    bad_type.data_type = Some("bogus".into());
    let errs = crate::config::validate_expanded_points(&[bad_type], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("data_type")), "{errs:?}");

    let mut bad_order = tpl_point("p-bo", 5);
    bad_order.byte_order = Some("WXYZ".into());
    let errs = crate::config::validate_expanded_points(&[bad_order], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("byte_order")), "{errs:?}");

    let mut bad_fc = tpl_point("p-fc", 5);
    bad_fc.function_code = Some(99);
    let errs = crate::config::validate_expanded_points(&[bad_fc], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("function_code")), "{errs:?}");

    let mut bad_formula = tpl_point("p-f", 5);
    bad_formula.formula = Some("raw*".into());
    let errs = crate::config::validate_expanded_points(&[bad_formula], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("formula")), "{errs:?}");

    let mut meter = tpl_point("p-di", 5);
    meter.protocol = "dlt645".into();
    meter.data_id = Some("   ".into());
    let errs = crate::config::validate_expanded_points(&[meter], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("data_id")), "{errs:?}");

    // 合法的模板展开点位不应有误报
    let ok = tpl_point("p-ok", 5);
    assert!(crate::config::validate_expanded_points(&[ok], 0, &mqtt, &[]).is_empty());
}

/// 单一来源回归：展开点位与手工点位共用 `point_semantic_errors`，
/// 原先仅在手工门禁/模板校验覆盖的字段规则（scale / 写入范围 / 单位）同样生效。
#[test]
fn expanded_points_use_shared_point_rules_for_field_validators() {
    let mqtt = GatewayConfig::default().mqtt;

    let mut bad_scale = tpl_point("p-scale", 5);
    bad_scale.scale = 0.0;
    let errs = crate::config::validate_expanded_points(&[bad_scale], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("scale")), "{errs:?}");

    let mut bad_range = tpl_point("p-range", 5);
    bad_range.write_min = Some(10.0);
    bad_range.write_max = Some(1.0);
    let errs = crate::config::validate_expanded_points(&[bad_range], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("write_min")), "{errs:?}");

    let mut bad_unit = tpl_point("p-unit", 5);
    bad_unit.unit = Some(" V ".into());
    let errs = crate::config::validate_expanded_points(&[bad_unit], 0, &mqtt, &[]);
    assert!(errs.iter().any(|e| e.contains("unit")), "{errs:?}");
}

/// 手工点位 formula 语法非法必须在保存/启动校验期拒绝。
#[test]
fn point_formula_syntax_is_validated() {
    let mut cfg = GatewayConfig {
        points: vec![tpl_point("p1", 5)],
        ..GatewayConfig::default()
    };
    cfg.points[0].formula = Some("raw*0.1+".into());
    let errs = cfg.validate_all().expect_err("非法公式必须被拒");
    assert!(errs.iter().any(|e| e.contains("formula")), "{errs:?}");

    cfg.points[0].formula = Some("raw*0.1-50".into());
    cfg.validate_all().expect("合法公式应通过");
}

/// 退避档位上限：u64::MAX 秒会让 Duration::from_secs_f64 溢出 panic，必须配置期拒绝。
#[test]
fn backoff_seconds_upper_bound_is_validated() {
    let cfg = GatewayConfig {
        mqtt: crate::config::MqttConfig {
            reconnect_backoff: crate::config::ReconnectBackoffConfig {
                seconds: vec![u64::MAX],
                jitter_ratio: 0.2,
            },
            ..Default::default()
        },
        ..GatewayConfig::default()
    };
    let errs = cfg.validate_all().expect_err("退避档位超上限必须被拒");
    assert!(errs.iter().any(|e| e.contains("3600")), "{errs:?}");

    let ok = GatewayConfig {
        mqtt: crate::config::MqttConfig {
            reconnect_backoff: crate::config::ReconnectBackoffConfig {
                seconds: vec![1, 30, 3600],
                jitter_ratio: 0.2,
            },
            ..Default::default()
        },
        ..GatewayConfig::default()
    };
    ok.validate_all().expect("1..=3600 应放行");
}

/// 自愈时间字段必须有上限，避免超大 u64 传入定时器/Instant 运算溢出。
#[test]
fn self_heal_time_fields_have_upper_bounds() {
    let cfg = GatewayConfig {
        self_heal: Some(crate::config::SelfHealConfig {
            check_interval_secs: u64::MAX,
            ..Default::default()
        }),
        ..GatewayConfig::default()
    };
    let errs = cfg.validate_all().expect_err("自愈周期超上限必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("check_interval_secs")),
        "{errs:?}"
    );
}

/// 报警规则 hold 上限：防止运行期 hold*1000 溢出。
#[test]
fn alarm_rule_hold_has_upper_bound() {
    let base = crate::config::AlarmRuleConfig {
        id: "r1".into(),
        name: "超温".into(),
        dev: "d1".into(),
        pt: "温度".into(),
        cond: "gt".into(),
        hi: "10".into(),
        ..Default::default()
    };

    let mut huge = base.clone();
    huge.hold = u64::MAX.to_string();
    let errs = crate::config::validate_alarm_rules(std::slice::from_ref(&huge));
    assert!(!errs.is_empty(), "超过 30 天上限必须被拒");

    let mut overflow = base.clone();
    overflow.hold = "99999999999999999999".into();
    assert!(
        !crate::config::validate_alarm_rules(&[overflow]).is_empty(),
        "超出 u64 范围必须被拒"
    );

    let mut ok = base;
    ok.hold = "60".into();
    assert!(crate::config::validate_alarm_rules(&[ok]).is_empty());
}

/// 总线 variant 白名单必须覆盖协议规格声明的全部变体，否则前端下拉选中的
/// 合法值会在保存时被配置门禁拒掉；无变体协议的任意非空 variant 必须被拒。
#[test]
fn variant_validation_accepts_spec_variants_and_rejects_no_variant_protocols() {
    for spec in [
        ("modbus", crate::domain::MODBUS_VARIANTS),
        ("dlt645", crate::domain::DLT645_VARIANTS),
        ("cjt188", crate::domain::CJT188_VARIANTS),
        ("mc", crate::domain::MC_VARIANTS),
    ] {
        for (variant, _) in spec.1 {
            let mut cfg = GatewayConfig::default();
            cfg.buses.push(crate::config::BusConfig {
                port_name: "bus1".to_string(),
                protocol: spec.0.to_string(),
                variant: Some((*variant).to_string()),
                ..Default::default()
            });
            cfg.validate_all()
                .unwrap_or_else(|e| panic!("协议 {} variant {variant} 应被接受: {e:?}", spec.0));
        }
    }

    let mut cfg = GatewayConfig::default();
    cfg.buses.push(crate::config::BusConfig {
        port_name: "bus1".to_string(),
        protocol: "dlt645".to_string(),
        variant: Some("1997-addr-xx".to_string()),
        ..Default::default()
    });
    assert!(cfg.validate_all().is_err(), "未注册的子变体仍应被拒绝");

    for protocol in ["opcua", "iec104", "iec101", "bacnet", "s7comm"] {
        let mut cfg = GatewayConfig::default();
        cfg.buses.push(crate::config::BusConfig {
            port_name: "bus1".to_string(),
            protocol: protocol.to_string(),
            variant: Some("bogus".to_string()),
            ..Default::default()
        });
        let errs = cfg
            .validate_all()
            .expect_err("无变体协议配置非空 variant 必须被拒");
        assert!(
            errs.iter().any(|e| e.contains("无变体概念")),
            "{protocol} 应命中无变体 variant 拒绝分支，实际: {errs:?}"
        );
    }
}

/// 聚合窗口必须有上限：运行期按 window*1000 换算毫秒，超大值会溢出。
#[test]
fn aggregation_window_has_upper_bound() {
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("modbus");
    p.address_num = Some(0);
    p.report_policy = Some(crate::config::ReportPolicy::window_aggregate(
        u64::MAX,
        crate::engine::model::AggFn::Avg,
        0.0,
        0,
    ));
    cfg.points.push(p);
    let errs = cfg.validate_all().expect_err("超大聚合窗口必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("window_secs")),
        "错误应指明聚合窗口范围: {errs:?}"
    );

    // 模板展开点位也不能绕过上限
    let mut expanded = crate::config::PointConfig {
        id: "dev_pt".to_string(),
        bus: "bus1".to_string(),
        protocol: "modbus".to_string(),
        address_num: Some(1),
        interval: 10,
        report_policy: Some(crate::config::ReportPolicy::window_aggregate(
            u64::MAX,
            crate::engine::model::AggFn::Avg,
            0.0,
            0,
        )),
        ..Default::default()
    };
    expanded.enabled = true;
    let errs = crate::config::validate_expanded_points(&[expanded], 0, &Default::default(), &[]);
    assert!(
        errs.iter().any(|e| e.contains("window_secs")),
        "展开点位超大聚合窗口必须被拒: {errs:?}"
    );
}

fn vp(id: &str, formula: &str) -> crate::config::VirtualPoint {
    crate::config::VirtualPoint {
        id: id.to_string(),
        name: format!("vp-{id}"),
        device_id: None,
        formula: formula.to_string(),
        unit: String::new(),
        decimals: 2,
        enabled: true,
        created_at: 0,
    }
}

/// 虚拟点位在磁盘加载/整份配置保存路径也必须校验（此前仅 API 写路径 compile）。
#[test]
fn virtual_points_are_validated_by_gate() {
    // 1. 非法公式
    let cfg = GatewayConfig {
        virtual_points: Some(vec![vp("vp1", "a + * b")]),
        ..Default::default()
    };
    let errs = cfg.validate_all().expect_err("非法虚拟点位公式必须被拒");
    assert!(
        errs.iter()
            .any(|e| e.contains("virtual_points[0]") && e.contains("formula")),
        "{errs:?}"
    );

    // 2. id 重复 / 与手工点位撞名
    let mut cfg = GatewayConfig::default();
    let mut p = point_with("modbus");
    p.id = "same".to_string();
    p.address_num = Some(0);
    cfg.points.push(p);
    cfg.virtual_points = Some(vec![vp("vp1", "1"), vp("vp1", "2"), vp("same", "3")]);
    let errs = cfg.validate_all().expect_err("虚拟点位 id 冲突必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("虚拟点位 id 必须唯一")),
        "{errs:?}"
    );
    assert!(
        errs.iter().any(|e| e.contains("与物理点位 id 重复")),
        "{errs:?}"
    );

    // 3. 空 name / 非法 unit / decimals 超限
    let mut bad = vp("vp-ok", "1");
    bad.name = "  ".into();
    bad.unit = " V ".into();
    bad.decimals = 99;
    let cfg = GatewayConfig {
        virtual_points: Some(vec![bad]),
        ..Default::default()
    };
    let errs = cfg
        .validate_all()
        .expect_err("name/unit/decimals 非法必须被拒");
    assert!(errs.iter().any(|e| e.contains("name 不能为空")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("unit")), "{errs:?}");
    assert!(errs.iter().any(|e| e.contains("decimals")), "{errs:?}");

    // 4. 正例
    let cfg = GatewayConfig {
        virtual_points: Some(vec![vp("vp1", "{p1} * 2")]),
        ..Default::default()
    };
    cfg.validate_all().expect("合法虚拟点位应通过");
}

/// 虚拟点位与模板展开点位撞名需在展开后补查（validate_all 看不到模板库）。
#[test]
fn virtual_point_id_collision_with_expanded_point_is_detected() {
    let mut expanded = point_with("modbus");
    expanded.id = "dev_vp".to_string();
    expanded.address_num = Some(0);
    let errs =
        crate::config::validate_virtual_point_id_collisions(&[vp("dev_vp", "1")], &[expanded]);
    assert_eq!(errs.len(), 1);
    assert!(errs[0].contains("虚拟点位") && errs[0].contains("重复"));
}

/// MQTT compression 白名单与 broker 空白/控制字符校验。
#[test]
fn mqtt_compression_and_broker_chars_are_validated() {
    for ok in [None, Some(""), Some("不压缩"), Some("gzip")] {
        let mut cfg = cfg_with_mqtt("tcp://10.0.0.1:1883", None);
        cfg.mqtt.compression = ok.map(str::to_string);
        cfg.validate_all()
            .unwrap_or_else(|e| panic!("compression={ok:?} 应通过: {e:?}"));
    }
    let mut cfg = cfg_with_mqtt("tcp://10.0.0.1:1883", None);
    cfg.mqtt.compression = Some("lz4".into());
    let errs = cfg.validate_all().expect_err("未知压缩算法必须被拒");
    assert!(errs.iter().any(|e| e.contains("compression")), "{errs:?}");

    let cfg = cfg_with_mqtt("tcp://bad host:1883", None);
    let errs = cfg.validate_all().expect_err("broker 含空白必须被拒");
    assert!(errs.iter().any(|e| e.contains("broker")), "{errs:?}");
}

/// 设备必填字段（name/bus 非空、表计设备 address 合法 BCD）必须在门禁期拦截；
/// template 允许为空（直配点位模式）。
#[test]
fn device_required_fields_are_validated() {
    let dev = |name: &str, template: &str, bus: &str, protocol: &str, address: &str| {
        crate::config::DeviceConfig {
            id: "d1".into(),
            name: name.into(),
            template: template.into(),
            bus: bus.into(),
            protocol: protocol.into(),
            address: address.into(),
            slave_id: Some(1),
            address_map: None,
            interval: Some(5),
            byte_order: None,
            meter_type: None,
            pt_ratio: None,
            ct_ratio: None,
        }
    };
    for (name, tpl, bus, proto, addr, needle) in [
        (" ", "t1", "b1", "modbus", "1", "name"),
        ("dev", "t1", " ", "modbus", "1", "bus"),
        ("dev", "t1", "b1", "dlt645", "", "address"),
        ("dev", "t1", "b1", "dlt645", "12A", "address"),
    ] {
        let cfg = GatewayConfig {
            devices: Some(vec![dev(name, tpl, bus, proto, addr)]),
            ..Default::default()
        };
        let errs = cfg
            .validate_all()
            .err()
            .unwrap_or_else(|| panic!("{needle} 为空/非法必须被拒"));
        assert!(
            errs.iter().any(|e| e.contains(needle)),
            "期望包含 {needle}: {errs:?}"
        );
    }
    let ok = GatewayConfig {
        devices: Some(vec![dev("dev", "t1", "b1", "dlt645", "123456789012")]),
        ..Default::default()
    };
    ok.validate_all().expect("合法表计设备应通过");

    // 直配点位模式：template 为空必须通过门禁
    let direct = GatewayConfig {
        devices: Some(vec![dev("dev", "", "b1", "modbus", "1")]),
        ..Default::default()
    };
    direct
        .validate_all()
        .expect("空模板（直配点位）设备应通过门禁");
}

/// 全局标识唯一性进入共享门禁：重复总线端口（运行期 HashMap 覆盖）/设备 id/name。
#[test]
fn gate_rejects_duplicate_bus_ports_and_device_identity() {
    let cfg = GatewayConfig {
        buses: vec![
            crate::config::BusConfig {
                port_name: "b1".into(),
                ..Default::default()
            },
            crate::config::BusConfig {
                port_name: " b1 ".into(),
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let errs = cfg.validate_all().expect_err("重复总线端口必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("buses[1].port_name")),
        "{errs:?}"
    );

    let mk_dev = |id: &str, name: &str| crate::config::DeviceConfig {
        id: id.into(),
        name: name.into(),
        template: "t1".into(),
        bus: "b1".into(),
        protocol: "modbus".into(),
        address: "1".into(),
        slave_id: Some(1),
        address_map: None,
        interval: Some(5),
        byte_order: None,
        meter_type: None,
        pt_ratio: None,
        ct_ratio: None,
    };
    let dup_id = GatewayConfig {
        devices: Some(vec![mk_dev("d1", "a"), mk_dev("d1", "b")]),
        ..Default::default()
    };
    let errs = dup_id.validate_all().expect_err("重复设备 id 必须被拒");
    assert!(errs.iter().any(|e| e.contains("devices[1].id")), "{errs:?}");

    let dup_name = GatewayConfig {
        devices: Some(vec![mk_dev("d1", "a"), mk_dev("d2", " a ")]),
        ..Default::default()
    };
    let errs = dup_name.validate_all().expect_err("重复设备名必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("devices[1].name")),
        "{errs:?}"
    );
}

/// 展开点位重复寻址（含 device.address_map 造成的覆盖）必须被展开校验拦截。
#[test]
fn expanded_points_reject_duplicate_addressing_including_address_map_override() {
    let mut manual = tpl_point("manual", 5);
    manual.address_num = Some(7);
    manual.bus = "b1".into();
    let mut expanded = tpl_point("tpl_p", 5);
    expanded.address_num = Some(7);
    expanded.bus = "b1".into();
    let errs = crate::config::validate_expanded_addressing(&[manual, expanded], 1);
    assert!(
        errs.iter().any(|e| e.contains("重复")),
        "跨源重复 Modbus 地址必须被拦: {errs:?}"
    );

    // 纯手工点位重复仍交给只读体检（历史重复策略不变）
    let mut m1 = tpl_point("m1", 5);
    m1.address_num = Some(9);
    let mut m2 = tpl_point("m2", 5);
    m2.address_num = Some(9);
    assert!(
        crate::config::validate_expanded_addressing(&[m1, m2], 2).is_empty(),
        "纯手工重复不应在展开校验重复上报"
    );
}

/// 展开模板的 CJT188 DI 长度按总线方言校验，不能放行到运行期每轮采集失败。
#[test]
fn expanded_cjt188_di_length_respects_bus_variant() {
    let mut p = tpl_point("cjt", 5);
    p.protocol = "cjt188".into();
    p.data_id = Some("901F".into());
    p.address_num = None;
    p.bus = "b1".into();
    let mqtt = GatewayConfig::default().mqtt;

    let vendor7_bus = vec![crate::config::BusConfig {
        port_name: "b1".into(),
        protocol: "cjt188".into(),
        ..Default::default()
    }];
    let errs =
        crate::config::validate_expanded_points(std::slice::from_ref(&p), 0, &mqtt, &vendor7_bus);
    assert!(
        errs.iter().any(|e| e.contains("data_id")),
        "内建方言(14 位)不接收 4 位 DI: {errs:?}"
    );

    let v2004_bus = vec![crate::config::BusConfig {
        port_name: "b1".into(),
        protocol: "cjt188".into(),
        variant: Some("2004".into()),
        ..Default::default()
    }];
    let errs =
        crate::config::validate_expanded_points(std::slice::from_ref(&p), 0, &mqtt, &v2004_bus);
    assert!(errs.is_empty(), "2004 方言应接受 4 位 DI: {errs:?}");
}

/// CJT188 运行期支持 data_type="datetime" 的 BCD 日期时间解码，配置门禁必须放行；
/// 其它协议（Modbus）不支持 datetime，仍须拒绝。
#[test]
fn cjt188_datetime_data_type_is_accepted_by_gate() {
    let mut cjt = point_with("cjt188");
    cjt.address = "12345678901234".into();
    cjt.data_id = Some("901F0012345678".into());
    cjt.data_type = Some("datetime".into());
    let cfg = GatewayConfig {
        points: vec![cjt],
        ..Default::default()
    };
    cfg.validate_all()
        .expect("CJT188 datetime 数据标识应通过配置门禁");

    let mut modbus = point_with("modbus");
    modbus.address_num = Some(0);
    modbus.data_type = Some("datetime".into());
    let cfg = GatewayConfig {
        points: vec![modbus],
        ..Default::default()
    };
    let errs = cfg
        .validate_all()
        .expect_err("Modbus 不支持 datetime 数据类型");
    assert!(errs.iter().any(|e| e.contains("data_type")), "{errs:?}");
}

/// Telemetry 启用时端点/服务名/导出间隔必须通过语义校验。
#[test]
fn telemetry_is_validated_by_gate() {
    let cfg = GatewayConfig {
        telemetry: Some(crate::config::TelemetryConfig {
            enabled: true,
            otlp_endpoint: "bad-endpoint".into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    let errs = cfg.validate_all().expect_err("非法 telemetry 端点必须被拒");
    assert!(
        errs.iter().any(|e| e.contains("telemetry.otlp_endpoint")),
        "{errs:?}"
    );
}
