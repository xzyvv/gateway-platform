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
        protocol: "gpio".to_string(),
        address: addr.to_string(),
        slave_id: Some(1),
        interval: 10,
        ..Default::default()
    }
}

/// 协议取 `gpio`：它在任何协议裁剪构建里都合法（见 `domain::VALID_PROTOCOLS`），
/// 而 `modbus` 只在 `--features modbus` 时存在。点位协议会被 `validate_protocol`
/// 校验，报告规则（重复地址 / 悬空引用 / 重复端口）本身与协议无关，
/// 不应因裁剪构建而失去回归。
fn device(id: &str, name: &str, bus: &str) -> DeviceConfig {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "name": name,
        "template": "",
        "bus": bus,
        "protocol": "gpio",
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
        buses: vec![bus("/dev/ttyS1", "gpio")],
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
    cfg.buses.push(bus("/dev/ttyS1", "gpio"));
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
            .any(|i| i.level == "error" && i.field == "points[p2].address"),
        "report: {:?}",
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

/// 启用 OPC UA 写回时，总线超时告警要说明「写回调持锁等待」的影响与建议；
/// 未启用写回时保持原提示，不引入无关信息。
#[test]
fn bus_timeout_warns_about_opcua_write_lock() {
    let mut cfg = base();
    cfg.buses[0].timeout_ms = 1500;
    cfg.opcua = Some(crate::config::OpcuaConfig {
        enabled: true,
        write_enabled: true,
        allow_anonymous: true,
        ..Default::default()
    });
    let report = cfg.validate_report();
    let msg = report
        .iter()
        .find(|i| i.code == "bus_timeout")
        .map(|i| i.message.clone())
        .unwrap_or_default();
    assert!(msg.contains("OPC UA 写回"), "report: {report:?}");
    assert!(msg.contains("串行写"), "report: {report:?}");

    let mut no_write = base();
    no_write.buses[0].timeout_ms = 1500;
    let msg = no_write
        .validate_report()
        .iter()
        .find(|i| i.code == "bus_timeout")
        .map(|i| i.message.clone())
        .unwrap_or_default();
    assert!(!msg.contains("OPC UA"), "report: {msg:?}");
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
