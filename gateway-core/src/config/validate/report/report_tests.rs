use crate::config::{BusConfig, DeviceConfig, GatewayConfig, PointConfig};

fn bus(port: &str, proto: &str) -> BusConfig {
    serde_json::from_value(serde_json::json!({
        "port_name": port,
        "protocol": proto,
    }))
    .expect("bus json")
}

fn point(id: &str, bus: &str, addr: &str) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        bus: bus.to_string(),
        protocol: "modbus".to_string(),
        address: addr.to_string(),
        address_num: Some(1),
        slave_id: Some(1),
        interval: 10,
        ..Default::default()
    }
}

/// 协议取默认 all-protocols 构建中合法且稳定的 `modbus`。点位协议会被
/// `validate_protocol` 校验；报告规则（重复地址 / 悬空引用 / 重复端口）本身与协议无关。
fn device(id: &str, name: &str, bus: &str) -> DeviceConfig {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "name": name,
        "template": "t1",
        "bus": bus,
        "protocol": "modbus",
        "address": "1",
    }))
    .expect("device json")
}

/// 干净配置：一条总线 + 一台挂在其上的设备 + 一个挂在该设备上的点位。
/// 只配总线不配设备会命中「总线无设备 / 缺少设备」规则，无法代表「无问题」。
fn base() -> GatewayConfig {
    let mut p = point("p1", "/dev/ttyS1", "40001");
    p.device_id = Some("d1".to_string());
    GatewayConfig {
        buses: vec![bus("/dev/ttyS1", "modbus")],
        devices: Some(vec![device("d1", "设备A", "/dev/ttyS1")]),
        points: vec![p],
        ..Default::default()
    }
}

#[test]
fn clean_config_has_no_issues() {
    assert!(base().validate_report().is_empty());
}

#[test]
fn duplicate_bus_port_is_error() {
    let mut cfg = base();
    cfg.buses.push(bus("/dev/ttyS1", "modbus"));
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.level == "error" && i.field == "buses[1].port_name"),
        "report: {:?}",
        report
    );
}

#[test]
fn duplicate_point_address_is_error() {
    let mut cfg = base();
    // 重复地址的 key 含 device_id：p2 必须挂同一台设备才会被判为重复
    let mut p2 = point("p2", "/dev/ttyS1", "40001");
    p2.device_id = Some("d1".to_string());
    cfg.points.push(p2);
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.level == "error" && i.field == "points[p2].address_num"),
        "report: {:?}",
        report
    );
}

/// Modbus 实际寻址是 address_num + function_code：历史点位 `address` 字段写的是
/// 从站地址（同一从站下所有点位都相同），不能据此误报重复。
#[test]
fn modbus_points_with_same_slave_address_string_but_different_register_are_not_duplicates() {
    let mut cfg = base();
    let mut p2 = point("p2", "/dev/ttyS1", "1");
    p2.device_id = Some("d1".to_string());
    p2.address_num = Some(2);
    cfg.points[0].address = "1".to_string();
    cfg.points.push(p2);
    let report = cfg.validate_report();
    assert!(
        !report.iter().any(|i| i.code == "point_addr_dup"),
        "不同寄存器地址不应按 address 字符串误报重复: {:?}",
        report
    );
}

/// 同一 address_num/function_code 即使展示串不同，也指向同一寄存器，必须报重复。
#[test]
fn modbus_points_with_same_register_but_different_display_address_are_duplicates() {
    let mut cfg = base();
    let mut p2 = point("p2", "/dev/ttyS1", "40001");
    p2.device_id = Some("d1".to_string());
    p2.address_num = Some(1);
    p2.function_code = Some(3);
    cfg.points[0].function_code = Some(3);
    cfg.points.push(p2);
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.code == "point_addr_dup" && i.level == "error"),
        "同一寄存器应报重复: {:?}",
        report
    );
}

fn meter_config(protocol: &str, data_ids: &[&str]) -> GatewayConfig {
    let mut cfg = base();
    cfg.buses[0].protocol = protocol.to_string();
    cfg.devices.as_mut().expect("devices")[0].protocol = protocol.to_string();
    cfg.points = data_ids
        .iter()
        .enumerate()
        .map(|(i, data_id)| {
            let mut p = point(&format!("m{i}"), "/dev/ttyS1", "123456789012");
            p.device_id = Some("d1".to_string());
            p.protocol = protocol.to_string();
            p.data_id = if data_id.is_empty() {
                None
            } else {
                Some((*data_id).to_string())
            };
            p
        })
        .collect();
    cfg
}

fn address_duplicate_codes(cfg: &GatewayConfig) -> Vec<&str> {
    cfg.validate_report()
        .into_iter()
        .filter(|issue| issue.code == "point_addr_dup" || issue.code == "point_data_id_dup")
        .map(|issue| issue.code)
        .collect()
}

#[test]
fn meter_points_with_same_device_address_but_different_di_are_not_duplicates() {
    let cfg = meter_config("dlt645", &["00010000", "00020000"]);
    assert!(address_duplicate_codes(&cfg).is_empty());

    let cfg = meter_config("cjt188", &["901F", "9020"]);
    assert!(address_duplicate_codes(&cfg).is_empty());
}

#[test]
fn meter_duplicate_di_is_reported_on_data_id_with_normalized_comparison() {
    let cfg = meter_config("dlt645", &["0x00 01 ab cd", "0001ABCD"]);
    let report = cfg.validate_report();
    let issue = report
        .iter()
        .find(|issue| issue.code == "point_data_id_dup")
        .expect("应报告 DI 重复");
    assert_eq!(issue.field, "points[m1].data_id");
    assert!(issue.message.contains("m0"), "message: {}", issue.message);
    assert!(
        !report.iter().any(|issue| issue.code == "point_addr_dup"),
        "表计通信地址相同不应再报 address 重复"
    );
}

#[test]
fn meter_same_di_on_different_device_or_protocol_is_not_duplicate() {
    let mut cfg = meter_config("dlt645", &["00010000", "00010000"]);
    cfg.points[1].device_id = Some("d2".to_string());
    assert!(address_duplicate_codes(&cfg).is_empty());

    let mut cfg = meter_config("dlt645", &["00010000", "00010000"]);
    cfg.points[1].protocol = "cjt188".to_string();
    assert!(address_duplicate_codes(&cfg).is_empty());

    // 未绑定 device_id 的历史点位按通信地址识别物理表计。
    let mut cfg = meter_config("dlt645", &["00010000", "00010000"]);
    cfg.points.iter_mut().for_each(|p| p.device_id = None);
    cfg.points[1].address = "987654321098".to_string();
    assert!(address_duplicate_codes(&cfg).is_empty());

    cfg.points[1].address = cfg.points[0].address.clone();
    assert_eq!(address_duplicate_codes(&cfg), vec!["point_data_id_dup"]);
}

#[test]
fn meter_missing_data_id_does_not_fallback_to_device_address_duplicate() {
    let cfg = meter_config("dlt645", &["", " "]);
    assert!(address_duplicate_codes(&cfg).is_empty());
}

#[test]
fn dangling_bus_reference_is_error() {
    let mut cfg = base();
    cfg.points[0].bus = "/dev/ttyS9".to_string();
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.level == "error" && i.field == "points[p1].bus"),
        "report: {:?}",
        report
    );
}

#[test]
fn telemetry_ratio_out_of_range_is_warning() {
    let mut cfg = base();
    cfg.telemetry = Some(
        serde_json::from_value(serde_json::json!({
            "enabled": true,
            "sample_ratio": 1.5,
        }))
        .expect("telemetry json"),
    );
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.level == "warning" && i.field == "telemetry.sample_ratio"),
        "report: {:?}",
        report
    );
}

/// 变比与单位不匹配只给 warning（不阻断保存）；匹配时不提示。
#[test]
fn ratio_not_applicable_is_warning() {
    let mut cfg = base();
    cfg.points[0].unit = Some("V".to_string());
    cfg.points[0].ct_ratio = Some(30.0);
    let report = cfg.validate_report();
    assert!(
        report.iter().any(|i| i.code == "ratio_not_applicable"
            && i.level == "warning"
            && i.field == "points[p1].ct_ratio"),
        "report: {:?}",
        report
    );
    assert!(report.iter().all(|i| i.level != "error"), "不应阻断");

    // 电压点位配 PT 才是有效用法
    cfg.points[0].ct_ratio = None;
    cfg.points[0].pt_ratio = Some(100.0);
    assert!(!cfg
        .validate_report()
        .iter()
        .any(|i| i.code == "ratio_not_applicable"));

    // 功率因数额位两种变比都不生效
    cfg.points[0].unit = Some("PF".to_string());
    cfg.points[0].ct_ratio = Some(30.0);
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.code == "ratio_not_applicable" && i.field == "points[p1].ct_ratio"),
        "report: {:?}",
        report
    );
    assert!(
        report
            .iter()
            .any(|i| i.code == "ratio_not_applicable" && i.field == "points[p1].pt_ratio"),
        "report: {:?}",
        report
    );
}

/// 模板存在性只在调用方给出模板清单时检查（清单为空代表模板库不可用）。
#[test]
fn missing_template_is_error_when_names_provided() {
    let mut cfg = base();
    cfg.devices.as_mut().unwrap()[0].template = "tpl-x".to_string();
    let names = vec!["tpl-a".to_string()];
    let report = cfg.validate_report_with(&names);
    assert!(
        report
            .iter()
            .any(|i| i.level == "error" && i.code == "tpl_missing"),
        "report: {:?}",
        report
    );
    // 不传模板清单时退化为跳过模板检查
    assert!(!cfg
        .validate_report()
        .iter()
        .any(|i| i.code == "tpl_missing"));

    // 直配点位（空模板）与历史空模板名称不依赖模板库，不得误报 tpl_missing
    cfg.devices.as_mut().unwrap()[0].template.clear();
    assert!(!cfg
        .validate_report_with(&names)
        .iter()
        .any(|i| i.code == "tpl_missing"));
    cfg.devices.as_mut().unwrap()[0].template = "空模板_Modbus".into();
    assert!(!cfg
        .validate_report_with(&names)
        .iter()
        .any(|i| i.code == "tpl_missing"));
}

/// 超时越界与完整性都属于非阻断项：warning / info，不影响 valid。
#[test]
fn timeout_and_integrity_are_non_blocking() {
    let mut cfg = base();
    cfg.buses[0].timeout_ms = 5000;
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.level == "warning" && i.code == "bus_timeout"),
        "report: {:?}",
        report
    );

    let empty = GatewayConfig::default().validate_report();
    assert!(empty
        .iter()
        .any(|i| i.level == "info" && i.code == "cfg_no_bus"));
    assert!(empty
        .iter()
        .any(|i| i.level == "info" && i.code == "cfg_no_device"));
    assert!(empty.iter().all(|i| i.level != "error"));
}

/// 「总线直挂点位」是历史兼容形态：运行时可正常采集，但 Web 点位管理按设备分组、
/// 不会展示这些点位。这里要求给 warning（不阻断保存），并在文案里点明管理页不可见，
/// 避免运维看到总览有点位、管理页却是 0 时误判为丢点。
#[test]
fn point_without_device_is_warning() {
    let mut cfg = base();
    cfg.points[0].device_id = None;
    let report = cfg.validate_report();
    let issue = report
        .iter()
        .find(|i| i.code == "point_no_device")
        .unwrap_or_else(|| panic!("report: {report:?}"));
    assert_eq!(issue.level, "warning", "不应阻断保存: {report:?}");
    assert_eq!(issue.field, "points", "report: {report:?}");
    assert!(issue.message.contains("未绑定设备"), "{:?}", issue.message);
    assert!(issue.message.contains("点位管理"), "{:?}", issue.message);
    assert!(
        report.iter().all(|i| i.level != "error"),
        "report: {report:?}"
    );
}

/// 全部点位都绑定设备时不得出现该 warning（正常配置不加噪音）。
#[test]
fn bound_points_have_no_device_warning() {
    let report = base().validate_report();
    assert!(
        report.iter().all(|i| i.code != "point_no_device"),
        "report: {report:?}"
    );
}

/// 体检报告必须与保存路径同口径：展开点位的跨源撞名 / 模板周期 / snapshot
/// 聚合窗口要进报告，否则会出现「体检满分、保存被拒」（第 7 项）。
#[test]
fn report_with_expanded_points_flags_template_issues() {
    let mut cfg = base();
    cfg.mqtt.enabled = true;
    cfg.mqtt.publish_interval = 20;

    // 与手工点位 p1 同 id 的展开点位 + 采集周期 >= 北向周期的展开点位
    let mut dup = point("p1", "/dev/ttyS1", "40001");
    dup.interval = 10;
    let mut slow = point("tpl_p_slow", "/dev/ttyS1", "40002");
    slow.interval = 30;
    let expanded = vec![dup, slow];

    assert!(
        cfg.validate_report_with_expanded(&[], &[])
            .iter()
            .all(|i| i.code != "expanded_point_invalid"),
        "无展开点位时不应出现展开类错误"
    );

    let issues = cfg.validate_report_with_expanded(&[], &expanded);
    assert!(
        issues
            .iter()
            .any(|i| i.level == "error" && i.message.contains("重复")),
        "报告应包含跨源 id 冲突: {issues:?}"
    );
    assert!(
        issues
            .iter()
            .any(|i| i.level == "error" && i.message.contains("采集周期")),
        "报告应包含模板点位周期冲突: {issues:?}"
    );
}

/// 模板设备的点位来自模板展开、不在 `points` 中，不得误报 device_empty。
#[test]
fn template_device_is_not_reported_as_empty() {
    let mut d = device("d1", "设备A", "/dev/ttyS1");
    d.template = "tpl".into();
    let cfg = GatewayConfig {
        buses: vec![bus("/dev/ttyS1", "modbus")],
        devices: Some(vec![d]),
        points: vec![],
        ..Default::default()
    };
    let report = cfg.validate_report_with(&["tpl".to_string()]);
    assert!(
        !report.iter().any(|i| i.code == "device_empty"),
        "模板设备不应被误报为空设备: {report:?}"
    );

    // 既无模板也无显式点位的设备仍应提示
    let mut cfg2 = base();
    cfg2.points.clear();
    cfg2.devices.as_mut().unwrap()[0].template.clear();
    let report2 = cfg2.validate_report();
    assert!(
        report2.iter().any(|i| i.code == "device_empty"),
        "无模板且无点位的设备应提示: {report2:?}"
    );
}

/// 历史「总线直挂点位」配置不是空总线。
#[test]
fn bus_with_direct_points_is_not_reported_as_empty() {
    let mut p = point("p1", "/dev/ttyS1", "40001");
    p.device_id = None;
    let cfg = GatewayConfig {
        buses: vec![bus("/dev/ttyS1", "modbus")],
        devices: None,
        points: vec![p],
        ..Default::default()
    };
    let report = cfg.validate_report();
    assert!(
        !report.iter().any(|i| i.code == "bus_empty"),
        "直挂点位的总线不应误报空总线: {report:?}"
    );
}

/// 设备类问题的 field 统一使用数组下标（与 devices[i].name 等规则一致），
/// 前端「定位」才能解析到具体页签条目。
#[test]
fn device_issue_fields_use_array_index() {
    let mut cfg = base();
    cfg.devices
        .as_mut()
        .unwrap()
        .push(device("d2", "设备B", "/dev/missing"));
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.code == "device_bus_missing" && i.field == "devices[1].bus"),
        "field 应为 devices[1].bus: {report:?}"
    );

    let mut cfg = base();
    cfg.devices
        .as_mut()
        .unwrap()
        .push(device("d2", "设备B", "/dev/ttyS1"));
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.code == "device_addr_dup" && i.field == "devices[1].address"),
        "field 应为 devices[1].address: {report:?}"
    );
}

/// 报警规则引用的设备/测点不存在（改名/删点后）必须告警，否则规则静默永不触发。
#[test]
fn alarm_rules_with_missing_references_warn() {
    let mut cfg = base();
    cfg.points[0].name = Some("温度".into());
    let mut expanded = point("tpl_p", "/dev/ttyS1", "40002");
    expanded.name = Some("压力".into());
    expanded.device_id = Some("d1".into());

    let rule = |id: &str, dev: &str, pt: &str, cond: &str| crate::config::AlarmRuleConfig {
        id: id.into(),
        name: id.into(),
        dev: dev.into(),
        pt: pt.into(),
        cond: cond.into(),
        hi: "10".into(),
        ..Default::default()
    };
    cfg.alarm_rules = vec![
        rule("r-ok", "设备A", "温度", "gt"),
        rule("r-tpl", "设备A", "压力", "gt"),
        rule("r-bad-pt", "设备A", "不存在的点", "gt"),
        rule("r-bad-dev", "ghost-dev", "", "offline"),
    ];

    let issues = cfg.validate_report_with_expanded(&[], &[expanded]);
    assert!(
        !issues
            .iter()
            .any(|i| i.code == "alarm_ref_missing" && i.field == "alarm_rules[0].pt"),
        "有效规则不应告警: {issues:?}"
    );
    assert!(
        !issues
            .iter()
            .any(|i| i.code == "alarm_ref_missing" && i.field == "alarm_rules[1].pt"),
        "模板展开点位匹配的规则不应告警: {issues:?}"
    );
    assert!(
        issues
            .iter()
            .any(|i| i.code == "alarm_ref_missing" && i.field == "alarm_rules[2].pt"),
        "不存在的测点应告警: {issues:?}"
    );
    assert!(
        issues
            .iter()
            .any(|i| i.code == "alarm_rule_device_missing" && i.field == "alarm_rules[3].dev"),
        "不存在的设备应告警: {issues:?}"
    );
}

/// Modbus 判重必须按运行期等效口径：slave_id 缺省按 1、功能码按读功能码归一化。
#[test]
fn modbus_duplicate_uses_effective_slave_and_read_function_code() {
    // slave_id=None 与 Some(1) 运行期都是从站 1
    let mut cfg = base();
    let mut p2 = point("p2", "/dev/ttyS1", "1");
    p2.device_id = Some("d1".to_string());
    p2.slave_id = None;
    p2.function_code = Some(6); // 读路径归一化为 FC03，与 p1(None→3) 相同
    cfg.points.push(p2);
    assert!(
        cfg.validate_report()
            .iter()
            .any(|i| i.code == "point_addr_dup" && i.field == "points[p2].address_num"),
        "slave 缺省=1 且 FC06→03 应判为同一寄存器: {:?}",
        cfg.validate_report()
    );

    // 设备层：Modbus 按 slave_id 判重，而非展示用 address
    let mut cfg = base();
    let mut d2 = device("d2", "设备B", "/dev/ttyS1");
    d2.address = "01".to_string(); // 展示串不同
    d2.slave_id = None; // 与设备A(None→1) 等效从站相同
    cfg.devices.as_mut().unwrap().push(d2);
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.code == "device_addr_dup" && i.field == "devices[1].address"),
        "同总线同从站设备应判重: {report:?}"
    );
}

/// 体检报告必须覆盖模板展开点位的重复寻址（与保存路径同口径）。
#[test]
fn report_detects_duplicate_addressing_on_expanded_points() {
    let mut cfg = base();
    cfg.points[0].function_code = Some(3);
    let mut expanded = point("dev_pt", "/dev/ttyS1", "40001");
    expanded.device_id = Some("d1".to_string());
    expanded.function_code = Some(3);
    let issues = cfg.validate_report_with_expanded(&[], &[expanded]);
    assert!(
        issues
            .iter()
            .any(|i| i.code == "point_addr_dup" && i.field == "points[dev_pt].address_num"),
        "展开点位与手工点位同寄存器应报重复: {issues:?}"
    );
}

/// 停用点位不参与采集：其与启用点的寻址重复不应在体检报告里报 error。
#[test]
fn report_ignores_duplicate_addressing_of_disabled_points() {
    let mut cfg = base();
    let mut disabled = point("p2", "/dev/ttyS1", "1");
    disabled.device_id = Some("d1".to_string());
    disabled.enabled = false;
    cfg.points.push(disabled);
    let report = cfg.validate_report();
    assert!(
        !report.iter().any(|i| i.code == "point_addr_dup"),
        "停用点位不应触发寻址重复错误: {report:?}"
    );
}

/// 手工点位协议与所属总线协议不一致需告警；展开点位的变比/单位告警也要覆盖。
#[test]
fn report_warns_point_protocol_mismatch_and_expanded_ratio_unit() {
    let mut cfg = base();
    cfg.points[0].protocol = "dlt645".to_string();
    cfg.points[0].data_id = Some("00010000".to_string());
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.code == "point_protocol_mismatch" && i.level == "warning"),
        "点位协议与总线协议不一致应告警: {report:?}"
    );

    let mut expanded = point("tpl_p", "/dev/ttyS1", "40002");
    expanded.device_id = Some("d1".to_string());
    expanded.address_num = Some(2);
    expanded.unit = Some("V".to_string());
    expanded.ct_ratio = Some(10.0); // 电压不吃 CT
    expanded.protocol = "modbus".to_string();
    let issues = cfg.validate_report_with_expanded(&[], &[expanded]);
    assert!(
        issues
            .iter()
            .any(|i| i.code == "ratio_not_applicable" && i.field == "points[tpl_p].ct_ratio"),
        "展开点位错配变比应告警: {issues:?}"
    );

    let mut unit_bad = point("tpl_u", "/dev/ttyS1", "40003");
    unit_bad.device_id = Some("d1".to_string());
    unit_bad.address_num = Some(3);
    unit_bad.unit = Some("KWH".to_string());
    let issues = cfg.validate_report_with_expanded(&[], &[unit_bad]);
    assert!(
        issues
            .iter()
            .any(|i| i.code == "unit_not_recommended" && i.field == "points[tpl_u].unit"),
        "展开点位非推荐单位应告警: {issues:?}"
    );
}

/// 报警规则 dev/pt 带首尾空白时应先 trim 再匹配，报告与运行期同口径，不能误报或静默失效。
#[test]
fn alarm_rule_dev_is_trimmed_before_matching() {
    let mut cfg = base();
    cfg.points[0].name = Some("温度".into());
    cfg.alarm_rules = vec![
        crate::config::AlarmRuleConfig {
            id: "r1".into(),
            name: "r1".into(),
            dev: "  设备A  ".into(),
            pt: "".into(),
            cond: "offline".into(),
            ..Default::default()
        },
        crate::config::AlarmRuleConfig {
            id: "r2".into(),
            name: "r2".into(),
            dev: " 设备A ".into(),
            pt: " 温度 ".into(),
            cond: " gt ".into(),
            hi: "10".into(),
            ..Default::default()
        },
    ];
    let issues = cfg.validate_report();
    assert!(
        !issues
            .iter()
            .any(|i| i.code == "alarm_rule_device_missing" || i.code == "alarm_ref_missing"),
        "带空白的 dev/pt 应 trim 后匹配，不应误报: {issues:?}"
    );
}

/// 全局唯一性错误由门禁产出后，体检报告仍须映射为专用 issue code（finding-9 回归）。
#[test]
fn duplicate_global_identities_keep_dedicated_issue_codes() {
    let mut cfg = base();
    cfg.buses.push(bus("/dev/ttyS1", "modbus"));
    cfg.devices = Some(vec![
        device("d1", "设备A", "/dev/ttyS1"),
        device("d1", "设备A", "/dev/ttyS1"),
    ]);
    let report = cfg.validate_report();
    assert!(
        report
            .iter()
            .any(|i| i.code == "bus_port_dup" && i.field == "buses[1].port_name"),
        "重复端口应映射 bus_port_dup: {report:?}"
    );
    assert!(
        report
            .iter()
            .any(|i| i.code == "device_dup_name" && i.field == "devices[1].name"),
        "设备重名应映射 device_dup_name: {report:?}"
    );
    assert!(
        report
            .iter()
            .any(|i| i.code == "device_dup_id" && i.field == "devices[1].id"),
        "设备 ID 重复应映射 device_dup_id: {report:?}"
    );
}
