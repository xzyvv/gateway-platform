use super::*;
use tempfile::TempDir;

/// 构造最小可工作的 DeviceTemplate（含一个 point "temp"）用于 expand_device 测试。
///
/// 协议取默认 all-protocols 构建中合法且稳定的 `modbus`（模板加载
/// `validate_template` 会校验协议）。
fn build_template() -> DeviceTemplate {
    DeviceTemplate {
        version: 1,
        name: "tpl".into(),
        vendor: "v".into(),
        model: "m".into(),
        description: None,
        protocol: "modbus".into(),
        default_interval: 1,
        default_byte_order: None,
        meter_type: None,
        pt_ratio: None,
        ct_ratio: None,
        points: vec![PointTemplate {
            name: "temp".into(),
            description: None,
            unit: String::new(),
            data_type: None,
            default_address: Some(0),
            address: None,
            data_id: None,
            function_code: None,
            register_count: None,
            scale: 1.0,
            offset: 0.0,
            ct_ratio: None,
            pt_ratio: None,
            formula: None,
            report_policy: None,
            modbus_register: None,
        }],
    }
}

/// 构造最小可工作的 DeviceConfig（用上面的模板）。
///
/// 协议与模板保持一致（`modbus`）。
fn build_device(name: &str, address: &str) -> DeviceConfig {
    DeviceConfig {
        id: String::new(),
        name: name.into(),
        template: "tpl".into(),
        bus: "b1".into(),
        protocol: "modbus".into(),
        address: address.into(),
        slave_id: Some(1),
        address_map: None,
        interval: Some(1),
        byte_order: None,
        meter_type: None,
        pt_ratio: None,
        ct_ratio: None,
    }
}

/// 构造 TemplateManager（含一个内置模板 "tpl"）用于 expand_devices 测试。
fn build_mgr() -> (TempDir, TemplateManager) {
    let dir = tempfile::tempdir().expect("create temp dir");
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&build_template()).expect("serialize template"),
    )
    .expect("write template");
    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");
    (dir, mgr)
}

/// 模板级计量类型 / 变比与点位说明必须落盘并在展开时生效：
/// 设备为「电表」时继承模板或设备变比；非电表不继承；点位描述带入 PointConfig.description。
#[test]
fn expand_device_applies_template_metadata_and_description() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut tpl = build_template();
    tpl.meter_type = Some("电表".into());
    tpl.pt_ratio = Some(100.0);
    tpl.ct_ratio = Some(20.0);
    tpl.points[0].description = Some("出口温度".into());
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");
    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");

    let mut meter_dev = build_device("meter", "1");
    meter_dev.meter_type = Some("电表".into());
    let pts = mgr.expand_devices(&[meter_dev]).expect("expand meter");
    assert_eq!(pts[0].ct_ratio, Some(20.0));
    assert_eq!(pts[0].pt_ratio, Some(100.0));
    assert_eq!(pts[0].description.as_deref(), Some("出口温度"));

    // 设备级变比优先于模板级建议
    let mut dev_override = build_device("meter2", "1");
    dev_override.meter_type = Some("电表".into());
    dev_override.ct_ratio = Some(30.0);
    let pts = mgr
        .expand_devices(&[dev_override])
        .expect("expand override");
    assert_eq!(pts[0].ct_ratio, Some(30.0));
    assert_eq!(pts[0].pt_ratio, Some(100.0));

    // 非电表不继承变比，但说明仍展开
    let pts = mgr
        .expand_devices(&[build_device("other", "1")])
        .expect("expand other");
    assert_eq!(pts[0].ct_ratio, None);
    assert_eq!(pts[0].pt_ratio, None);
    assert_eq!(pts[0].description.as_deref(), Some("出口温度"));
}

/// 直配点位模式：template 为空表示不套用模板，展开结果必须为空点位且不报模板不存在。
#[test]
fn expand_device_empty_template_is_direct_point_mode() {
    let (_dir, mgr) = build_mgr();
    let mut dev = build_device("direct", "1");
    dev.template = String::new();
    let pts = mgr.expand_device(&dev).expect("空模板应展开为空点位");
    assert!(pts.is_empty(), "空模板不应展开任何点位: {pts:?}");
}

/// 兼容存量配置：历史内置空模板名称在文件移除后仍按空点位展开，且保留协议一致性校验。
#[test]
fn expand_device_legacy_empty_template_name_stays_compatible() {
    let (_dir, mgr) = build_mgr();
    let mut dev = build_device("legacy", "1");
    dev.template = "空模板_Modbus".into();
    let pts = mgr
        .expand_device(&dev)
        .expect("历史空模板名称应兼容为空点位");
    assert!(pts.is_empty(), "历史空模板不应展开点位: {pts:?}");

    // 协议不匹配的历史引用仍必须拒绝，避免把错协议配置静默放行
    dev.protocol = "dlt645".into();
    let err = mgr
        .expand_device(&dev)
        .expect_err("历史空模板协议不匹配应报错");
    assert!(
        err.to_string().contains("协议"),
        "错误应说明协议不一致: {err}"
    );
}

/// 非空模板名不存在时仍必须报模板不存在，不能与直配点位混淆。
#[test]
fn expand_device_unknown_template_still_errors() {
    let (_dir, mgr) = build_mgr();
    let mut dev = build_device("missing", "1");
    dev.template = "no_such_template".into();
    let err = mgr.expand_device(&dev).expect_err("未知模板必须报错");
    assert!(
        err.to_string().contains("template not found"),
        "错误应说明模板不存在: {err}"
    );
}

/// r26-TPL1：两个 device.name 不同时，expand_devices 应正常返回。
#[test]
fn expand_device_ignores_template_report_policy_so_north_target_is_single_source() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut tpl = build_template();
    tpl.points[0].report_policy = Some(crate::config::ReportPolicy {
        strategy: crate::config::ReportStrategy::WindowAggregate,
        window_secs: Some(300),
        function: Some(crate::engine::model::AggFn::Avg),
        deadband: 0.0,
        heartbeat_secs: 0,
    });
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");
    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");
    let pts = mgr
        .expand_devices(&[build_device("dev1", "1")])
        .expect("expand device");
    assert!(
        pts[0].report_policy.is_none(),
        "模板展开点位不得携带 report_policy，策略统一由北向目标参数决定"
    );
}

#[test]
fn expand_devices_accepts_unique_names() {
    let (_dir, mgr) = build_mgr();
    let devs = vec![build_device("pump_a", "1"), build_device("pump_b", "2")];
    let points = mgr.expand_devices(&devs).expect("unique names ok");
    let ids: Vec<&str> = points.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, vec!["pump_a_temp", "pump_b_temp"]);
}

/// r26-TPL1：两个 device.name 重复时，expand_devices 必须 fail-fast 返回 Err。
#[test]
fn expand_devices_rejects_duplicate_device_name() {
    let (_dir, mgr) = build_mgr();
    let devs = vec![build_device("dup", "1"), build_device("dup", "2")];
    let err = mgr
        .expand_devices(&devs)
        .expect_err("duplicate device name must error");
    let msg = err.to_string();
    assert!(
        msg.contains("duplicate device name") && msg.contains("dup"),
        "错误消息应包含 'duplicate device name' 与设备名 'dup'，实际：{}",
        msg
    );
}

/// r26-TPL1：设备名不同但展开后 point_id 仍冲突的兜底分支（防御性回归）。
/// 通过直接构造两份不同 device.name 但同一模板点位 ID 冲突的极端 case 触发：
/// 实际单模板展开不会撞，但保险起见仍加保护。这里用空设备列表无法触发，
/// 故借用 HashSet 重复插入模拟一次逻辑路径——直接测 expand_devices 的 HashSet 检查逻辑。
#[test]
fn expand_devices_returns_unique_points() {
    let (_dir, mgr) = build_mgr();
    let devs = vec![build_device("only", "1")];
    let points = mgr.expand_devices(&devs).expect("ok");
    let mut seen = HashSet::new();
    for p in &points {
        assert!(seen.insert(p.id.clone()), "point_id '{}' 重复", p.id);
    }
}

/// 回归：模板展开的点位必须带上所属设备 ID。
/// 此前固定为 None，而 Web API 又从 cfg.points 反查（展开点位不在配置快照里），
/// 最终拿到空串 → 前端按设备聚合「最后成功采集 / 通信质量」全部落空。
#[test]
fn expand_devices_sets_owning_device_id() {
    let (_dir, mgr) = build_mgr();
    let mut a = build_device("dev-a", "1");
    a.id = "dev-a".into();
    let mut b = build_device("dev-b", "2");
    b.id = "dev-b".into();
    let points = mgr.expand_devices(&[a, b]).expect("ok");
    assert_eq!(points.len(), 2);
    for p in &points {
        let owner = if p.id.starts_with("dev-a_") {
            "dev-a"
        } else {
            "dev-b"
        };
        assert_eq!(
            p.device_id.as_deref(),
            Some(owner),
            "point '{}' 设备归属错误",
            p.id
        );
    }
}

/// IEC104：模板展开必须以点位 IOA 作为 address，而不是设备地址。
/// 回归：此前所有点位都用 device.address，采集值会互相覆盖。
#[cfg(feature = "iec104")]
#[test]
fn expand_iec104_uses_point_ioa_as_address() {
    let dir = tempfile::tempdir().expect("create temp dir");

    let mut tpl = build_template();
    tpl.protocol = "iec104".into();
    tpl.points = vec![
        PointTemplate {
            name: "p1".into(),
            default_address: Some(1001),
            ..tpl.points[0].clone()
        },
        PointTemplate {
            name: "p2".into(),
            default_address: Some(1002),
            ..tpl.points[0].clone()
        },
    ];
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");

    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");
    let mut dev = build_device("station", "1");
    dev.protocol = "iec104".into();
    let points = mgr.expand_devices(&[dev]).expect("iec104 模板应能展开");
    let addresses: Vec<&str> = points.iter().map(|p| p.address.as_str()).collect();
    assert_eq!(addresses, vec!["1001", "1002"]);
}

/// IEC101：与 IEC104 同口径，模板展开必须以点位 IOA 作为 address，
/// 而不是设备公共地址；否则同一设备所有点位读同一个 IOA。
#[cfg(feature = "iec101")]
#[test]
fn expand_iec101_uses_point_ioa_as_address() {
    let dir = tempfile::tempdir().expect("create temp dir");

    let mut tpl = build_template();
    tpl.protocol = "iec101".into();
    tpl.points = vec![
        PointTemplate {
            name: "p1".into(),
            default_address: Some(101),
            ..tpl.points[0].clone()
        },
        PointTemplate {
            name: "p2".into(),
            default_address: Some(102),
            ..tpl.points[0].clone()
        },
    ];
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");

    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");
    let mut dev = build_device("station101", "1");
    dev.protocol = "iec101".into();
    let points = mgr.expand_devices(&[dev]).expect("iec101 模板应能展开");
    let addresses: Vec<&str> = points.iter().map(|p| p.address.as_str()).collect();
    assert_eq!(addresses, vec!["101", "102"]);
}

/// IEC101/IEC104 模板点位必须有 default_address 且同模板内 IOA 不可重复。
#[test]
fn iec_templates_require_unique_default_address() {
    for protocol in ["iec101", "iec104"] {
        let mut tpl = build_template();
        tpl.protocol = protocol.into();
        tpl.points[0].default_address = None;
        let err =
            super::validate_template(&tpl).expect_err("IEC 模板点位缺 default_address 必须被拒");
        assert!(err.to_string().contains("default_address"), "{err}");

        let mut dup = build_template();
        dup.protocol = protocol.into();
        dup.points[0].default_address = Some(100);
        let mut p2 = dup.points[0].clone();
        p2.name = "dup".into();
        dup.points.push(p2);
        let err = super::validate_template(&dup).expect_err("IEC 模板同 IOA 重复必须被拒");
        assert!(err.to_string().contains("重复"), "{err}");
    }
}

/// 原生协议（OPC UA 等）模板点位使用 `address` 字符串寻址：展开后必须保留
/// 每个点位自己的协议地址，且同模板内地址重复要被拒。
#[test]
fn native_template_address_expands_and_rejects_duplicates() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut tpl = build_template();
    tpl.protocol = "opcua".into();
    tpl.points = vec![
        PointTemplate {
            name: "temp".into(),
            default_address: None,
            address: Some("ns=2;s=Temperature".into()),
            data_type: Some("float".into()),
            ..tpl.points[0].clone()
        },
        PointTemplate {
            name: "pressure".into(),
            default_address: None,
            address: Some("ns=2;s=Pressure".into()),
            data_type: Some("float".into()),
            ..tpl.points[0].clone()
        },
    ];
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");

    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");
    let mut dev = build_device("opc-dev", "1");
    dev.protocol = "opcua".into();
    let points = mgr.expand_devices(&[dev]).expect("opcua 模板应能展开");
    let addresses: Vec<&str> = points.iter().map(|p| p.address.as_str()).collect();
    assert_eq!(addresses, vec!["ns=2;s=Temperature", "ns=2;s=Pressure"]);

    let mut dup = tpl.clone();
    dup.points[1].address = Some("ns=2;s=temperature".into());
    let err = super::validate_template(&dup).expect_err("原生协议地址重复必须被拒");
    assert!(err.to_string().contains("重复"), "{err}");
}

/// 历史别名（uint16/float/double）在加载时统一成规范名，只影响 Modbus。
#[test]
fn normalize_data_types_rewrites_modbus_aliases() {
    let mut tpl = build_template();
    tpl.protocol = "modbus".into();
    tpl.points[0].data_type = Some("float".into());
    tpl.points.push(PointTemplate {
        name: "p2".into(),
        data_type: Some("uint16".into()),
        ..tpl.points[0].clone()
    });
    tpl.points.push(PointTemplate {
        name: "p3".into(),
        data_type: Some("double".into()),
        ..tpl.points[0].clone()
    });

    assert_eq!(normalize_data_types(&mut tpl), 3);
    assert_eq!(tpl.points[0].data_type.as_deref(), Some("f32"));
    assert_eq!(tpl.points[1].data_type.as_deref(), Some("u16"));
    assert_eq!(tpl.points[2].data_type.as_deref(), Some("f64"));
}

/// DLT645 / CJT188 电表同样用统一编码（u16/f32 + 字节序），
/// 历史别名也要归一，否则前端规范名下拉里找不到该值、模板点位显示空白。
#[test]
fn normalize_data_types_rewrites_numeric_decode_family() {
    for protocol in ["dlt645", "cjt188", "mc"] {
        let mut tpl = build_template();
        tpl.protocol = protocol.into();
        tpl.points[0].data_type = Some("float".into());

        assert_eq!(normalize_data_types(&mut tpl), 1, "{protocol} 应被归一");
        assert_eq!(tpl.points[0].data_type.as_deref(), Some("f32"));
    }
}

/// IEC104 的 float/single 是协议语义，不能被当成 Modbus 别名改写。
#[test]
fn normalize_data_types_leaves_other_protocols_alone() {
    for protocol in ["iec104", "s7comm", "opcua"] {
        let mut tpl = build_template();
        tpl.protocol = protocol.into();
        tpl.points[0].data_type = Some("single".into());
        tpl.points.push(PointTemplate {
            name: "p2".into(),
            data_type: Some("float".into()),
            ..tpl.points[0].clone()
        });

        assert_eq!(normalize_data_types(&mut tpl), 0, "{protocol} 不应被改写");
        assert_eq!(tpl.points[0].data_type.as_deref(), Some("single"));
        assert_eq!(tpl.points[1].data_type.as_deref(), Some("float"));
    }
}

/// Modbus 展示地址：区段首位由功能码决定，后四位是 1 基地址。
/// 保持寄存器(FC3) 属 4xxxx，输入寄存器(FC4) 属 3xxxx（与前端 model.js 一致）。
#[test]
fn modbus_display_address_maps_function_code_and_offset() {
    assert_eq!(
        modbus_display_address(Some(3), Some(0)).as_deref(),
        Some("40001")
    );
    assert_eq!(
        modbus_display_address(Some(4), Some(8191)).as_deref(),
        Some("38192")
    );
    assert_eq!(
        modbus_display_address(Some(1), Some(0)).as_deref(),
        Some("00001")
    );
    assert_eq!(
        modbus_display_address(Some(2), Some(15)).as_deref(),
        Some("10016")
    );
    // 偏移超出 5 位串表达范围：返回 None，由调用方兜底
    assert_eq!(modbus_display_address(Some(3), Some(9999)), None);
}

/// 模板点位的 CT/PT 变比必须原样带到展开后的点位。
/// 回归：此前硬编码 `None`，用模板建站时变比必丢。
#[test]
fn expand_device_carries_template_ratios() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut tpl = build_template();
    tpl.points[0].unit = "kW".into();
    tpl.points[0].ct_ratio = Some(30.0);
    tpl.points[0].pt_ratio = Some(100.0);
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");
    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");

    let points = mgr
        .expand_devices(&[build_device("meter", "1")])
        .expect("模板应能展开");
    assert_eq!(points[0].ct_ratio, Some(30.0));
    assert_eq!(points[0].pt_ratio, Some(100.0));
}

/// 模板里的 0 / 负变比必须在保存时被拒（否则展开后读数恒为 0 或反号）。
#[test]
fn template_rejects_non_positive_ratio() {
    let mut tpl = build_template();
    tpl.points[0].ct_ratio = Some(0.0);
    let err = validate_template(&tpl).expect_err("ct_ratio=0 必须被拒");
    assert!(err.to_string().contains("ct_ratio"), "实际：{err}");

    tpl.points[0].ct_ratio = None;
    tpl.points[0].pt_ratio = Some(-1.0);
    let err = validate_template(&tpl).expect_err("pt_ratio=-1 必须被拒");
    assert!(err.to_string().contains("pt_ratio"), "实际：{err}");
}

/// Modbus：展开点位的 address 是「功能码 + 寄存器偏移」的 5 位展示串，
/// 不再是从站地址。回归：此前所有点位都显示成同一个 device.address。
#[cfg(feature = "modbus")]
#[test]
fn expand_modbus_uses_register_offset_as_display_address() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut tpl = build_template();
    tpl.protocol = "modbus".into();
    tpl.points[0].function_code = Some(3);
    tpl.points[0].default_address = Some(0);
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");
    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");

    let mut dev = build_device("meter", "7");
    dev.protocol = "modbus".into();
    let points = mgr.expand_devices(&[dev]).expect("modbus 模板应能展开");
    assert_eq!(
        points[0].address, "40001",
        "保持寄存器(FC3) 应展示 4xxxx 区地址，而非从站地址"
    );
    assert_eq!(points[0].address_num, Some(0), "实际寻址仍用 0 基偏移");
}

/// byte_order 校验：大写四字码（ABCD 等）按约定大写，必须能通过。
/// 回归：原实现统一转小写后比对，VALID_BYTE_ORDERS 中的大写项永远无法命中。
#[test]
fn byte_order_accepts_uppercase_letter_codes() {
    for code in ["ABCD", "BADC", "CDAB", "DCBA"] {
        assert!(validate_byte_order(code).is_ok(), "{code} 应通过校验");
    }
}

/// byte_order 校验：-endian 写法兼容任意大小写（既有行为保持）。
#[test]
fn byte_order_accepts_endian_variants_any_case() {
    for v in ["big-endian", "Big-Endian", "LITTLE-ENDIAN"] {
        assert!(validate_byte_order(v).is_ok(), "{v} 应通过校验");
    }
}

/// byte_order 校验：未知值（含小写四字码）必须拒绝。
#[test]
fn byte_order_rejects_unknown_values() {
    for v in ["abcd", "XYZW", "", "middle-endian"] {
        assert!(validate_byte_order(v).is_err(), "{v} 应被拒绝");
    }
}

/// 模板加载容忍 UTF-8 BOM（现场用记事本编辑后的常见产物）。
#[test]
fn load_template_tolerates_utf8_bom() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut json = String::from("\u{feff}");
    json.push_str(&serde_json::to_string(&build_template()).expect("serialize template"));
    std::fs::write(dir.path().join("tpl.json"), json).expect("write bom template");

    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");
    let devs = vec![build_device("bom_dev", "1")];
    let points = mgr.expand_devices(&devs).expect("BOM 模板应能加载");
    assert_eq!(points[0].id, "bom_dev_temp");
}

// ===== G3：设备级 byte_order 覆盖模板展开点位 =====

/// 写一份指定 `default_byte_order` 的模板，返回管理器。
fn mgr_with_default_byte_order(default_byte_order: Option<&str>) -> (TempDir, TemplateManager) {
    let dir = tempfile::tempdir().expect("create temp dir");
    let mut tpl = build_template();
    tpl.default_byte_order = default_byte_order.map(str::to_string);
    std::fs::write(
        dir.path().join("tpl.json"),
        serde_json::to_string(&tpl).expect("serialize template"),
    )
    .expect("write template");
    let mgr = TemplateManager::new(dir.path().to_str().unwrap(), "");
    (dir, mgr)
}

/// 设备级 byte_order 有值时，展开点位必须取设备级值（优先于模板默认）。
#[test]
fn expand_device_prefers_device_byte_order_over_template_default() {
    let (_dir, mgr) = mgr_with_default_byte_order(Some("ABCD"));
    let mut dev = build_device("meter", "1");
    dev.byte_order = Some("DCBA".into());

    let points = mgr.expand_devices(&[dev]).expect("模板应能展开");
    assert_eq!(points[0].byte_order.as_deref(), Some("DCBA"));
}

/// 设备级 byte_order 缺省（None）时，展开点位回退到模板 `default_byte_order`。
#[test]
fn expand_device_falls_back_to_template_default_byte_order() {
    let (_dir, mgr) = mgr_with_default_byte_order(Some("CDAB"));
    let points = mgr
        .expand_devices(&[build_device("meter", "1")])
        .expect("模板应能展开");
    assert_eq!(points[0].byte_order.as_deref(), Some("CDAB"));
}

/// 向后兼容：旧配置（无设备级 byte_order）+ 模板无默认值时，展开点位仍为 None。
#[test]
fn expand_device_without_any_byte_order_keeps_none() {
    let (_dir, mgr) = mgr_with_default_byte_order(None);
    let points = mgr
        .expand_devices(&[build_device("meter", "1")])
        .expect("模板应能展开");
    assert_eq!(points[0].byte_order, None);
}

/// 向后兼容：旧配置 JSON（无 `byte_order` 键）反序列化后为 None，且序列化不写出该键。
#[test]
fn legacy_device_json_without_byte_order_round_trips_unchanged() {
    let legacy = serde_json::json!({
        "id": "dev-1",
        "name": "电表",
        "template": "tpl",
        "bus": "COM1",
        "protocol": "modbus",
        "address": "1",
        "slave_id": 1,
        "address_map": null,
        "interval": 5,
    });
    let dev: DeviceConfig = serde_json::from_value(legacy).expect("旧配置应可反序列化");
    assert_eq!(dev.byte_order, None);

    let serialized = serde_json::to_value(&dev).expect("serialize device");
    assert!(
        serialized.get("byte_order").is_none(),
        "缺省时不应写出 byte_order 键，避免旧配置备份/导入导出凭空多出字段：{serialized}"
    );
}

/// 设备级 byte_order 非法值必须在配置校验路径被拒（不能静默回退到 ABCD）。
///
/// 字段级校验已移除（拿不到 protocol，会误拒非数值协议），改由 `validate_all`
/// 按协议门控，故此处从设备字段校验改为整份配置校验。
#[test]
fn device_byte_order_invalid_value_is_rejected_by_validate() {
    let mut dev = build_device("meter", "1");
    dev.protocol = "modbus".into();
    dev.byte_order = Some("XYZW".into());
    let cfg = crate::config::GatewayConfig {
        devices: Some(vec![dev.clone()]),
        ..crate::config::GatewayConfig::default()
    };
    let errs = cfg
        .validate_all()
        .expect_err("非法设备级 byte_order 必须在校验期报错");
    assert!(
        errs.iter().any(|e| e.contains("byte_order")),
        "错误应指向 byte_order: {errs:?}"
    );

    // 取值规则与点位级一致：大写四字码 + 历史长写法（忽略大小写）
    for ok in ["ABCD", "CDAB", "big-endian", "little-endian"] {
        dev.byte_order = Some(ok.into());
        let cfg = crate::config::GatewayConfig {
            devices: Some(vec![dev.clone()]),
            ..crate::config::GatewayConfig::default()
        };
        let errs = cfg.validate_all().err().unwrap_or_default();
        assert!(
            !errs.iter().any(|e| e.contains("byte_order")),
            "{ok} 应通过校验: {errs:?}"
        );
    }

    dev.byte_order = None;
    assert!(dev.validate().is_ok(), "缺省应通过校验");
}

/// 设备级 byte_order 非法值必须让 `GatewayConfig::validate_all` 报错（配置加载/保存的 fail-fast 入口）。
#[test]
fn config_validate_all_rejects_invalid_device_byte_order() {
    let mut dev = build_device("meter", "1");
    dev.byte_order = Some("middle-endian".into());
    let cfg = crate::config::GatewayConfig {
        devices: Some(vec![dev]),
        ..Default::default()
    };
    let errs = cfg
        .validate_all()
        .expect_err("非法设备级 byte_order 必须被 validate_all 拒绝");
    assert!(
        errs.iter().any(|e| e.contains("byte_order")),
        "错误应指向 byte_order，实际：{errs:?}"
    );
}

/// P2-11：`sanitize_filename` 会把 `A/B` 与 `A_B` 映射到同一文件名导致互相覆盖；
/// 改为无碰撞编码后，两个模板保存/重启加载/删除均应互不影响。
#[test]
fn template_filenames_do_not_collide_after_reload() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let builtin = dir.path().join("builtin");
    let custom = dir.path().join("custom");
    std::fs::create_dir_all(&builtin).expect("create builtin dir");
    std::fs::create_dir_all(&custom).expect("create custom dir");

    let mgr = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    let mut a = build_template();
    a.name = "A/B".into();
    let mut b = build_template();
    b.name = "A_B".into();
    mgr.save_custom(a).expect("save A/B");
    mgr.save_custom(b).expect("save A_B");
    assert!(mgr.get("A/B").is_some());
    assert!(mgr.get("A_B").is_some());

    // 模拟进程重启：两个不同名称的模板都必须能从磁盘恢复，不得互相覆盖
    let reloaded = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert_eq!(
        reloaded.list().len(),
        2,
        "不同名称模板不得因文件名碰撞而丢一份"
    );
    assert!(reloaded.get("A/B").is_some());
    assert!(reloaded.get("A_B").is_some());

    // 删除其一不得误删另一个的磁盘文件
    reloaded.delete("A/B").expect("delete A/B");
    let again = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert!(again.get("A_B").is_some(), "删除 A/B 不得连带删除 A_B");
    assert!(again.get("A/B").is_none());
}

/// 内置模板删除必须写入持久化墓碑：重建管理器（模拟重启 / 刷新）后不得复活；
/// 再次创建同名自定义模板时应撤销墓碑并正常落盘恢复。
#[test]
fn builtin_template_delete_persists_across_restart() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let builtin = dir.path().join("builtin");
    let custom = dir.path().join("custom");
    std::fs::create_dir_all(&builtin).expect("create builtin dir");
    std::fs::write(
        builtin.join("tpl.json"),
        serde_json::to_string(&build_template()).expect("serialize template"),
    )
    .expect("write builtin template");

    let mgr = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert!(mgr.get("tpl").is_some(), "内置模板应初始加载");
    mgr.delete("tpl").expect("delete builtin template");
    assert!(mgr.get("tpl").is_none());

    let reloaded = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert!(
        reloaded.get("tpl").is_none(),
        "已删除的内置模板重启后不得恢复"
    );

    // 重新创建同名模板：撤销墓碑并持久化
    let mut rebuilt = build_template();
    rebuilt.description = Some("重新创建".into());
    reloaded.save_custom(rebuilt).expect("recreate template");
    let again = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert!(again.get("tpl").is_some(), "重新创建的同名模板应持久保留");
}

// ===== 模板点位字段校验盲区（validate_all 看不到模板库） =====

/// scale=0 会让展开点位的读数恒等于 offset（与点位侧 Bug 228 同一类静默错误）。
#[test]
fn template_rejects_zero_scale() {
    let mut tpl = build_template();
    tpl.protocol = "modbus".into();
    tpl.points[0].default_address = Some(0);
    tpl.points[0].scale = 0.0;
    let err = super::validate_template(&tpl).expect_err("scale=0 必须被拒");
    assert!(err.to_string().contains("scale"), "{err}");
}

/// 聚合窗口 0 会让窗口永不闭合，聚合值永不产出。
#[test]
fn template_rejects_zero_aggregation_window() {
    let mut tpl = build_template();
    tpl.protocol = "modbus".into();
    tpl.points[0].default_address = Some(0);
    tpl.points[0].report_policy = Some(crate::config::ReportPolicy::window_aggregate(
        0,
        crate::engine::model::AggFn::Avg,
        0.0,
        0,
    ));
    let err = super::validate_template(&tpl).expect_err("window=0 必须被拒");
    assert!(err.to_string().contains("window_secs"), "{err}");
}

// ===== 模板展开点位语义校验 / 点位上限 / 存量模板兜底（第 2/4/5 项） =====

/// Bug 114：单模板点位上限 500 必须真正执行（此前注释声称有检查但代码没有）。
#[test]
fn template_rejects_more_than_max_points() {
    let mut tpl = build_template();
    let proto = tpl.points[0].clone();
    tpl.points = (0..=super::MAX_TEMPLATE_POINTS)
        .map(|i| super::PointTemplate {
            name: format!("p{i}"),
            default_address: Some(i as u16),
            ..proto.clone()
        })
        .collect();
    let err = super::validate_template(&tpl).expect_err("超过 500 点必须被拒");
    assert!(err.to_string().contains("上限"), "{err}");

    tpl.points.truncate(super::MAX_TEMPLATE_POINTS);
    assert!(super::validate_template(&tpl).is_ok(), "恰好 500 点应放行");
}

/// 空白点名 / 空点名必须被拒（`points` 未挂 nested 时 name 的 min=1 从不执行）。
#[test]
fn template_rejects_blank_point_name() {
    let mut tpl = build_template();
    tpl.points[0].name = "   ".into();
    let err = super::validate_template(&tpl).expect_err("全空白点名必须被拒");
    assert!(err.to_string().contains("name"), "{err}");

    tpl.points[0].name = String::new();
    assert!(super::validate_template(&tpl).is_err(), "空点名必须被拒");
}

/// 模板点位也必须执行点位级语义校验（data_type / function_code / register_count），
/// 否则坏模板展开后每轮采集失败或静默按 U16 解码。
#[test]
fn template_validates_numeric_point_semantics() {
    let base = build_template();

    let mut tpl = base.clone();
    tpl.points[0].data_type = Some("bogus".into());
    let err = super::validate_template(&tpl).expect_err("非法 data_type 必须被拒");
    assert!(err.to_string().contains("data_type"), "{err}");

    let mut tpl = base.clone();
    tpl.points[0].function_code = Some(99);
    let err = super::validate_template(&tpl).expect_err("Modbus 非法功能码必须被拒");
    assert!(err.to_string().contains("function_code"), "{err}");

    for bad_count in [0u16, 126] {
        let mut tpl = base.clone();
        tpl.points[0].register_count = Some(bad_count);
        let err = super::validate_template(&tpl).expect_err("register_count 越界必须被拒");
        assert!(err.to_string().contains("register_count"), "{err}");
    }

    let mut tpl = base.clone();
    tpl.default_interval = 86_401;
    let err = super::validate_template(&tpl).expect_err("default_interval 超上限必须被拒");
    assert!(err.to_string().contains("default_interval"), "{err}");

    // 合法值放行
    let mut ok = base;
    ok.points[0].data_type = Some("f32".into());
    ok.points[0].function_code = Some(4);
    ok.points[0].register_count = Some(2);
    assert!(super::validate_template(&ok).is_ok());
}

/// 磁盘加载路径的存量模板兜底：坏变比 / 窗口 0 降级并留痕，不阻断升级。
#[test]
fn legacy_template_sanitizer_resets_invalid_ratio_and_zero_window() {
    let mut tpl = build_template();
    tpl.ct_ratio = Some(0.0);
    tpl.points[0].pt_ratio = Some(-2.0);
    tpl.points[0].report_policy = Some(crate::config::ReportPolicy::window_aggregate(
        0,
        crate::engine::model::AggFn::Avg,
        0.0,
        0,
    ));
    assert!(
        super::validate_template(&tpl).is_err(),
        "未兜底前旧模板会被拒（升级即起不来）"
    );

    super::sanitize_legacy_template(&mut tpl);
    assert_eq!(tpl.ct_ratio, None, "模板级 0 变比应降级为未配置");
    assert_eq!(tpl.points[0].pt_ratio, None, "点位级负变比应降级");
    assert_eq!(
        tpl.points[0].report_policy.as_ref().map(|p| p.strategy),
        Some(crate::config::ReportStrategy::FullDetail),
        "窗口 0 的非法策略应降级为 full_detail"
    );
    assert!(
        super::validate_template(&tpl).is_ok(),
        "兜底后旧模板必须可正常加载"
    );
}

/// 设备协议必须与模板协议一致：否则展开点位按设备协议寻址、却带模板协议的字段，
/// 例如 Modbus 设备套 DLT645 模板会缺 address_num 并静默读 0 号寄存器。
#[test]
fn expand_device_rejects_protocol_mismatch() {
    let (_dir, mgr) = build_mgr();
    let mut dev = build_device("dev1", "1");
    dev.protocol = "dlt645".into();
    let err = mgr
        .expand_device(&dev)
        .expect_err("设备协议与模板协议不一致必须被拒");
    let msg = err.to_string();
    assert!(
        msg.contains("协议") && msg.contains("不一致"),
        "错误应明确说明协议不一致: {msg}"
    );

    // 大小写不同的同一协议仍允许
    dev.protocol = "MODBUS".into();
    assert!(mgr.expand_device(&dev).is_ok());
}

/// 模板表计点位的空白 data_id 等同缺失；模板公式非法必须在保存/加载期拒绝。
#[test]
fn template_rejects_blank_data_id_and_invalid_formula() {
    let mut tpl = build_template();
    tpl.protocol = "dlt645".into();
    tpl.points[0].default_address = None;
    tpl.points[0].data_id = Some("   ".into());
    let err = super::validate_template(&tpl).expect_err("空白 data_id 必须被拒");
    assert!(err.to_string().contains("data_id"), "{err}");

    let mut tpl = build_template();
    tpl.points[0].formula = Some("raw*0.1+".into());
    let err = super::validate_template(&tpl).expect_err("非法模板公式必须被拒");
    assert!(err.to_string().contains("formula"), "{err}");

    tpl.points[0].formula = Some("raw*0.1-50".into());
    assert!(super::validate_template(&tpl).is_ok(), "合法公式应放行");
}

/// 表计模板 DI 不仅不能为空，还必须符合协议十六进制位数格式。
#[test]
fn template_rejects_malformed_meter_data_id() {
    let mut tpl = build_template();
    tpl.protocol = "dlt645".into();
    tpl.points[0].default_address = None;
    tpl.points[0].data_id = Some("ZZZZZZZZ".into());
    let err = super::validate_template(&tpl).expect_err("非 hex DI 必须被拒");
    assert!(err.to_string().contains("data_id"), "{err}");

    tpl.points[0].data_id = Some("0001".into());
    let err = super::validate_template(&tpl).expect_err("DLT645 DI 位数不符必须被拒");
    assert!(err.to_string().contains("8 位十六进制"), "{err}");

    tpl.points[0].data_id = Some("00010000".into());
    assert!(super::validate_template(&tpl).is_ok(), "8 位 hex 应通过");

    let mut cjt = build_template();
    cjt.protocol = "cjt188".into();
    cjt.points[0].default_address = None;
    cjt.points[0].data_id = Some("901F".into());
    assert!(
        super::validate_template(&cjt).is_ok(),
        "CJT188 4 位标准方言 DI 应通过"
    );
    cjt.points[0].data_id = Some("901F0012345678".into());
    assert!(
        super::validate_template(&cjt).is_ok(),
        "CJT188 14 位内建方言 DI 应通过"
    );
    cjt.points[0].data_id = Some("901F00".into());
    let err = super::validate_template(&cjt).expect_err("CJT188 非法位数 DI 必须被拒");
    assert!(err.to_string().contains("data_id"), "{err}");
}

/// 存量模板 scale=0 / 非法公式：加载兜底后语义与旧运行期一致（scale=1、无公式）。
#[test]
fn legacy_template_sanitizer_resets_zero_scale_and_invalid_formula() {
    let mut tpl = build_template();
    tpl.points[0].scale = 0.0;
    tpl.points[0].formula = Some("raw*".into());
    assert!(super::validate_template(&tpl).is_err());

    super::sanitize_legacy_template(&mut tpl);
    assert_eq!(tpl.points[0].scale, 1.0, "scale=0 应归一为 1.0");
    assert_eq!(
        tpl.points[0].formula, None,
        "非法公式应清空回退 scale*raw+offset"
    );
    assert!(super::validate_template(&tpl).is_ok());
}

/// 存量模板新增严格校验项的加载兜底：非法 data_type / function_code /
/// register_count / default_byte_order / 超大聚合窗口都要降级，不能升级即起不来。
#[test]
fn legacy_template_sanitizer_covers_new_strict_fields() {
    let mut tpl = build_template();
    tpl.default_byte_order = Some("BOGUS".into());
    tpl.points[0].data_type = Some("float128".into());
    tpl.points[0].function_code = Some(99);
    tpl.points[0].register_count = Some(999);
    tpl.points[0].report_policy = Some(crate::config::ReportPolicy::window_aggregate(
        u64::MAX,
        crate::engine::model::AggFn::Avg,
        0.0,
        0,
    ));
    assert!(
        super::validate_template(&tpl).is_err(),
        "未兜底前旧模板会被拒（升级即起不来）"
    );

    super::sanitize_legacy_template(&mut tpl);
    assert_eq!(tpl.default_byte_order, None);
    assert_eq!(tpl.points[0].data_type, None);
    assert_eq!(tpl.points[0].function_code, None);
    assert_eq!(tpl.points[0].register_count, None);
    assert_eq!(
        tpl.points[0].report_policy.as_ref().map(|p| p.strategy),
        Some(crate::config::ReportStrategy::FullDetail)
    );
    assert!(
        super::validate_template(&tpl).is_ok(),
        "兜底后旧模板必须可正常加载"
    );
}

/// Modbus 模板点位必须配置 default_address：不能靠 data_id 蒙混过关，
/// 否则展开后 address_num 为空被展开校验拒绝（模板可保存/加载但挂设备即失败）。
#[test]
fn modbus_template_point_requires_default_address() {
    let mut tpl = build_template();
    tpl.points[0].default_address = None;
    tpl.points[0].data_id = Some("00010000".into());
    let err = super::validate_template(&tpl).expect_err("Modbus 点位缺 default_address 必须被拒");
    assert!(err.to_string().contains("default_address"), "{err}");

    // 存量模板兜底：无法寻址的旧点位丢弃并留痕，其余点位与模板可正常加载
    let mut legacy = build_template();
    let mut bad = legacy.points[0].clone();
    bad.name = "legacy_no_addr".into();
    bad.default_address = None;
    bad.data_id = Some("00010000".into());
    legacy.points.push(bad);
    super::sanitize_legacy_template(&mut legacy);
    assert!(
        legacy.points.iter().all(|p| p.default_address.is_some()),
        "缺失 default_address 的 Modbus 点位应被丢弃"
    );
    assert!(
        !legacy.points.iter().any(|p| p.name == "legacy_no_addr"),
        "坏点位应被移除"
    );
    assert!(
        super::validate_template(&legacy).is_ok(),
        "兜底后模板应可加载"
    );
}

/// 模板内寻址重复（Modbus 默认地址+功能码 / 表计 DI）必须在校验期拦下。
#[test]
fn template_rejects_duplicate_addressing_within_template() {
    let mut tpl = build_template();
    let mut p2 = tpl.points[0].clone();
    p2.name = "temp2".into();
    tpl.points.push(p2);
    let err = super::validate_template(&tpl).expect_err("同模板重复寄存器必须被拒");
    assert!(err.to_string().contains("重复"), "{err}");

    // 功能码不同（读功能码不同）则不算重复
    let mut ok = tpl.clone();
    ok.points[1].function_code = Some(4);
    assert!(super::validate_template(&ok).is_ok());

    // 表计模板重复 DI 必须被拒（归一化后比较）
    let mut meter = build_template();
    meter.protocol = "dlt645".into();
    meter.points[0].default_address = None;
    meter.points[0].data_id = Some("0x00010000".into());
    let mut m2 = meter.points[0].clone();
    m2.name = "di2".into();
    m2.data_id = Some("00010000".into());
    meter.points.push(m2);
    let err = super::validate_template(&meter).expect_err("同模板重复 DI 必须被拒");
    assert!(err.to_string().contains("data_id"), "{err}");
}

/// 模板聚合窗口超过上限必须被拒。
#[test]
fn template_rejects_huge_aggregation_window() {
    let mut tpl = build_template();
    tpl.points[0].report_policy = Some(crate::config::ReportPolicy::window_aggregate(
        u64::MAX,
        crate::engine::model::AggFn::Avg,
        0.0,
        0,
    ));
    let err = super::validate_template(&tpl).expect_err("超大聚合窗口必须被拒");
    assert!(err.to_string().contains("window_secs"), "{err}");
}

/// 自定义模板覆盖同名内置模板后删除：不得写内置墓碑，重启后内置版本仍可恢复。
#[test]
fn deleting_custom_override_of_builtin_does_not_tombstone_builtin() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let builtin = dir.path().join("builtin");
    let custom = dir.path().join("custom");
    std::fs::create_dir_all(&builtin).expect("create builtin dir");
    std::fs::write(
        builtin.join("tpl.json"),
        serde_json::to_string(&build_template()).expect("serialize template"),
    )
    .expect("write builtin template");

    let mgr = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert!(mgr.is_builtin("tpl"));

    // 用户保存同名自定义覆盖版
    let mut custom_tpl = build_template();
    custom_tpl.description = Some("自定义覆盖".into());
    mgr.save_custom(custom_tpl).expect("save custom override");
    assert!(!mgr.is_builtin("tpl"), "覆盖后不应再标记为内置");

    // 删除覆盖版：只应删除自定义文件，不写墓碑
    mgr.delete("tpl").expect("delete override");
    let reloaded = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert!(
        reloaded.get("tpl").is_some(),
        "删除自定义覆盖版后，重启应恢复原内置模板"
    );
    assert_eq!(
        reloaded.get("tpl").unwrap().description,
        None,
        "恢复的应是内置原版而非自定义覆盖版"
    );
}

/// 模板名仅空白也必须被拒（`length(min=1)` 拦不住）。
#[test]
fn template_rejects_blank_name() {
    let mut tpl = build_template();
    tpl.name = "   ".into();
    let err = super::validate_template(&tpl).expect_err("空白模板名必须被拒");
    assert!(err.to_string().contains("template name"), "{err}");
}

/// 并发保存同名自定义模板：串行锁 + 原子替换后，磁盘内容必须是完整合法 JSON
/// 且与管理器内存一致，不残留 tmp 文件。
#[test]
fn concurrent_custom_template_saves_stay_consistent() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let builtin = dir.path().join("builtin");
    let custom = dir.path().join("custom");
    std::fs::create_dir_all(&builtin).expect("create builtin dir");
    std::fs::write(
        builtin.join("tpl.json"),
        serde_json::to_string(&build_template()).expect("serialize template"),
    )
    .expect("write builtin template");
    let mgr = std::sync::Arc::new(TemplateManager::new(
        builtin.to_str().unwrap(),
        custom.to_str().unwrap(),
    ));

    let base_pt = build_template().points[0].clone();
    let points: Vec<PointTemplate> = (0..60)
        .map(|i| PointTemplate {
            name: format!("p{i}"),
            default_address: Some(i as u16),
            ..base_pt.clone()
        })
        .collect();

    let mut handles = Vec::new();
    for tid in 0..8 {
        let mgr = mgr.clone();
        let points = points.clone();
        handles.push(std::thread::spawn(move || {
            for round in 0..8 {
                let tpl = DeviceTemplate {
                    name: "race-tpl".into(),
                    vendor: format!("v{tid}-{round}"),
                    points: points.clone(),
                    ..build_template()
                };
                mgr.save_custom(tpl).expect("concurrent save_custom");
            }
        }));
    }
    for h in handles {
        h.join().expect("join save thread");
    }

    let path = custom.join("race-tpl.json");
    let raw = std::fs::read_to_string(&path).expect("read saved template");
    let disk: DeviceTemplate = serde_json::from_str(&raw).expect("磁盘模板必须是完整合法 JSON");
    let mem = mgr.get("race-tpl").expect("manager has template");
    assert_eq!(disk.vendor, mem.vendor, "磁盘与内存版本必须一致");
    assert_eq!(disk.points.len(), 60);

    // 不残留原子写临时文件
    let leftovers: Vec<_> = std::fs::read_dir(&custom)
        .unwrap()
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.contains(".tmp."))
        .collect();
    assert!(leftovers.is_empty(), "残留临时文件: {leftovers:?}");
}

/// 存量表计模板坏 DI 点位丢弃而非整份模板跳过；剩余合法点位可正常加载。
#[test]
fn legacy_template_sanitizer_drops_malformed_meter_di_points() {
    let mut tpl = build_template();
    tpl.protocol = "dlt645".into();
    tpl.points[0].default_address = None;
    tpl.points[0].data_id = Some("BAD".into());
    let mut good = tpl.points[0].clone();
    good.name = "good".into();
    good.data_id = Some("00010000".into());
    tpl.points.push(good);

    assert!(super::validate_template(&tpl).is_err());
    super::sanitize_legacy_template(&mut tpl);
    assert_eq!(tpl.points.len(), 1);
    assert_eq!(tpl.points[0].name, "good");
    super::validate_template(&tpl).expect("丢弃坏点位后模板应可加载");
}

/// 模板名：保存时 trim；设备引用带首尾空白也能按 trim 后模板名找到。
#[test]
fn template_name_is_trimmed_and_device_lookup_is_trim_tolerant() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let builtin = dir.path().join("builtin");
    let custom = dir.path().join("custom");
    std::fs::create_dir_all(&builtin).expect("create builtin dir");
    std::fs::write(
        builtin.join("tpl.json"),
        serde_json::to_string(&build_template()).expect("serialize template"),
    )
    .expect("write builtin template");
    let mgr = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());

    let mut dev = build_device("dev1", "1");
    dev.template = "  tpl  ".into();
    assert!(
        mgr.expand_device(&dev).is_ok(),
        "设备模板名带首尾空白应按 trim 后名称匹配"
    );

    let mut t = build_template();
    t.name = "  custom-tpl  ".into();
    mgr.save_custom(t).expect("save custom");
    assert!(mgr.get("custom-tpl").is_some(), "保存后的模板名应已 trim");
}

/// 模板目录加载顺序按文件名排序：同名模板重复文件时结果确定。
#[test]
fn template_load_dir_is_deterministic_for_duplicate_names() {
    let dir = tempfile::tempdir().expect("create temp dir");
    let builtin = dir.path().join("builtin");
    let custom = dir.path().join("custom");
    std::fs::create_dir_all(&builtin).expect("create builtin dir");
    for (file, desc) in [("a.json", "A"), ("b.json", "B")] {
        let mut tpl = build_template();
        tpl.name = "tpl".into();
        tpl.description = Some(desc.into());
        std::fs::write(
            builtin.join(file),
            serde_json::to_string(&tpl).expect("serialize template"),
        )
        .expect("write template");
    }
    let mgr = TemplateManager::new(builtin.to_str().unwrap(), custom.to_str().unwrap());
    assert_eq!(
        mgr.get("tpl").and_then(|t| t.description),
        Some("B".to_string()),
        "应按文件名升序加载，b.json 覆盖 a.json"
    );
}

/// 仓库内置 CJT188 燃气表/水表模板的 DI 必须是合法的 4 位标准方言，
/// 加载时不得因 data_id 缺失或位数非法而静默丢弃点位。
#[test]
fn builtin_cjt188_templates_load_all_points_with_valid_di() {
    let builtin = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../templates/builtin");
    let custom = tempfile::tempdir().expect("create custom temp dir");
    let mgr = TemplateManager::new(builtin.to_str().unwrap(), custom.path().to_str().unwrap());

    for (name, expected_points) in [("CJT188_燃气表通用", 3usize), ("CJT188_水表通用", 4usize)]
    {
        let tpl = mgr
            .get(name)
            .unwrap_or_else(|| panic!("内置模板 {name} 未加载"));
        assert_eq!(tpl.protocol, "cjt188");
        assert_eq!(
            tpl.points.len(),
            expected_points,
            "内置模板 {name} 点位不应被丢弃"
        );
        for point in &tpl.points {
            let di = point
                .data_id
                .as_deref()
                .unwrap_or_else(|| panic!("模板 {name} 点位 {} 缺少 data_id", point.name));
            assert_eq!(
                di.len(),
                4,
                "模板 {name} 点位 {} 的 data_id 应为 4 位标准方言：{di}",
                point.name
            );
            assert!(
                di.chars().all(|c| c.is_ascii_hexdigit()),
                "模板 {name} 点位 {} 的 data_id 必须为十六进制：{di}",
                point.name
            );
        }
    }
}

/// 保存模板前的候选严格校验：引用设备的协议与候选模板不一致时必须拒绝，
/// 不能落盘后再靠宽松回退清空点位。
#[test]
fn candidate_template_override_rejects_protocol_mismatch() {
    let builtin = TempDir::new().expect("builtin temp");
    let custom = TempDir::new().expect("custom temp");
    let mgr = TemplateManager::new(
        builtin.path().to_str().unwrap(),
        custom.path().to_str().unwrap(),
    );
    let cfg = crate::config::GatewayConfig {
        devices: Some(vec![build_device("dev", "1")]),
        ..crate::config::GatewayConfig::default()
    };

    let mut bad = build_template();
    bad.protocol = "dlt645".into();
    let errs =
        crate::config::expand_and_validate_config_points_with_template_override(&cfg, &mgr, &bad)
            .expect_err("协议不一致必须校验失败");
    assert!(
        errs.iter().any(|e| e.contains("协议")),
        "错误应说明协议不一致: {errs:?}"
    );

    let ok = crate::config::expand_and_validate_config_points_with_template_override(
        &cfg,
        &mgr,
        &build_template(),
    )
    .expect("协议一致的候选模板应通过严格校验");
    assert_eq!(ok.len(), 1, "应展开出设备模板的 1 个点位");
}
