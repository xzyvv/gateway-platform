use super::*;
use crate::config::PointConfig;
use crate::engine::model::{ByteOrder, PointDataType};

#[test]
fn test_reorder_bytes_abcd_noop() {
    let bytes = [0x12, 0x34, 0x56, 0x78];
    let out = reorder_bytes(&bytes, ByteOrder::Abcd);
    assert_eq!(out, vec![0x12, 0x34, 0x56, 0x78]);
}

#[test]
fn test_reorder_bytes_dcba_reversed() {
    let bytes = [0x12, 0x34, 0x56, 0x78];
    let out = reorder_bytes(&bytes, ByteOrder::Dcba);
    assert_eq!(out, vec![0x78, 0x56, 0x34, 0x12]);
}

#[test]
fn test_reorder_bytes_cdab_4bytes() {
    let bytes = [0x12, 0x34, 0x56, 0x78];
    let out = reorder_bytes(&bytes, ByteOrder::Cdab);
    assert_eq!(out, vec![0x56, 0x78, 0x12, 0x34]);
}

#[test]
fn test_reorder_bytes_badc_4bytes() {
    let bytes = [0x12, 0x34, 0x56, 0x78];
    let out = reorder_bytes(&bytes, ByteOrder::Badc);
    assert_eq!(out, vec![0x34, 0x12, 0x78, 0x56]);
}

#[test]
fn test_reorder_bytes_cdab_8bytes() {
    let bytes = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08];
    let out = reorder_bytes(&bytes, ByteOrder::Cdab);
    assert_eq!(out, vec![0x07, 0x08, 0x05, 0x06, 0x03, 0x04, 0x01, 0x02]);
}

#[test]
fn test_reorder_bytes_short_input_passthrough() {
    let bytes = [0x01, 0x02];
    let out = reorder_bytes(&bytes, ByteOrder::Dcba);
    assert_eq!(out, vec![0x01, 0x02]);
}

#[test]
fn test_decode_u16() {
    let bytes = [0x00, 0x0A];
    let (v, t) = decode_binary_value(&bytes, PointDataType::U16).unwrap();
    assert_eq!(v, 10.0);
    assert_eq!(t, "u16");
}

#[test]
fn test_decode_i16_negative() {
    let bytes = [0xFF, 0xF6];
    let (v, t) = decode_binary_value(&bytes, PointDataType::I16).unwrap();
    assert_eq!(v, -10.0);
    assert_eq!(t, "i16");
}

#[test]
fn test_decode_u32() {
    let bytes = [0x00, 0x00, 0x01, 0x00];
    let (v, t) = decode_binary_value(&bytes, PointDataType::U32).unwrap();
    assert_eq!(v, 256.0);
    assert_eq!(t, "u32");
}

#[test]
fn test_decode_i32_negative() {
    let bytes = [0xFF, 0xFF, 0xFF, 0xF6];
    let (v, t) = decode_binary_value(&bytes, PointDataType::I32).unwrap();
    assert_eq!(v, -10.0);
    assert_eq!(t, "i32");
}

#[test]
fn test_decode_f32() {
    let bytes = [0x42, 0x48, 0x00, 0x00];
    let (v, t) = decode_binary_value(&bytes, PointDataType::F32).unwrap();
    assert!((v - 50.0).abs() < 0.001);
    assert_eq!(t, "f32");
}

#[test]
fn test_decode_u64() {
    let bytes = [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0A];
    let (v, t) = decode_binary_value(&bytes, PointDataType::U64).unwrap();
    assert_eq!(v, 10.0);
    assert_eq!(t, "u64");
}

#[test]
fn test_decode_f64() {
    let bytes = [0x40, 0x09, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
    let (v, t) = decode_binary_value(&bytes, PointDataType::F64).unwrap();
    assert!((v - 3.125).abs() < 0.0001);
    assert_eq!(t, "f64");
}

#[test]
fn test_decode_wrong_length_returns_none() {
    let bytes = [0x00, 0x01];
    assert!(decode_binary_value(&bytes, PointDataType::U32).is_none());
}

fn make_point_for_convert(
    scale: f64,
    offset: f64,
    formula: Option<String>,
    ct: Option<f64>,
    pt: Option<f64>,
) -> PointConfig {
    PointConfig {
        id: "test".into(),
        name: None,
        device_id: None,
        bus: "b".into(),
        protocol: "modbus".into(),
        address: "0".into(),
        slave_id: Some(1),
        address_num: Some(0),
        data_id: None,
        function_code: Some(3),
        data_type: Some("u16".into()),
        byte_order: None,
        register_count: Some(1),
        interval: 1,
        timeout_ms: None,
        scale,
        offset,
        formula,
        report_policy: None,
        unit: None,
        alarm_high: None,
        alarm_low: None,
        ct_ratio: ct,
        pt_ratio: pt,
        modbus_register: None,
        writable: false,
        write_only: false,
        write_min: None,
        write_max: None,
        verify_readback: false,
        description: None,
        enabled: true,
    }
}

/// Bug 227 回归：用 `PointConfig::default()`（或 `..Default::default()`）构造的点位
/// 必须线性透传原始值——原 `#[derive(Default)]` 给出 scale=0.0，
/// 会让 `raw * scale + offset` 恒为 0（采集成功、质量 Good，值却是 0）。
#[test]
fn default_point_passes_raw_value_through_convert() {
    let p = PointConfig::default();
    assert_eq!(p.scale, 1.0, "缺省倍率必须为 1.0");
    assert_eq!(convert_value(&p, 42.5), 42.5);
    assert_eq!(convert_value(&p, -7.25), -7.25);
}

#[test]
fn test_convert_value_scale_offset() {
    let p = make_point_for_convert(0.1, 5.0, None, None, None);
    assert!((convert_value(&p, 100.0) - 15.0).abs() < 0.0001);
}

#[test]
fn test_convert_value_ct_ratio() {
    let p = make_point_for_convert(1.0, 0.0, None, Some(30.0), None);
    assert!((convert_value(&p, 5.0) - 150.0).abs() < 0.0001);
}

#[test]
fn test_convert_value_pt_ratio() {
    let p = make_point_for_convert(1.0, 0.0, None, None, Some(100.0));
    assert!((convert_value(&p, 100.0) - 10000.0).abs() < 0.0001);
}

/// 变比按单位门控：电压只吃 PT、电流只吃 CT、功率/电量吃 CT×PT、功率因数都不吃。
///
/// 改造前是无条件连乘，电压点位若误填 CT=30 会被放大 30 倍（现场常见误配）。
#[test]
fn test_convert_value_ratio_scope_by_unit() {
    let mut p = make_point_for_convert(1.0, 0.0, None, Some(30.0), Some(100.0));

    p.unit = Some("V".into());
    assert!((convert_value(&p, 2.0) - 200.0).abs() < 1e-9, "电压只乘 PT");

    p.unit = Some("kV".into());
    assert!(
        (convert_value(&p, 2.0) - 200.0).abs() < 1e-9,
        "大小写/前缀无关"
    );

    p.unit = Some("A".into());
    assert!((convert_value(&p, 2.0) - 60.0).abs() < 1e-9, "电流只乘 CT");

    p.unit = Some("kW".into());
    assert!(
        (convert_value(&p, 2.0) - 6000.0).abs() < 1e-9,
        "功率乘 CT×PT"
    );

    p.unit = Some("kVarh".into());
    assert!(
        (convert_value(&p, 2.0) - 6000.0).abs() < 1e-9,
        "电量乘 CT×PT"
    );

    p.unit = Some("PF".into());
    assert!(
        (convert_value(&p, 0.95) - 0.95).abs() < 1e-9,
        "功率因数不乘变比"
    );
    p.unit = Some("COSΦ".into());
    assert!(
        (convert_value(&p, 0.95) - 0.95).abs() < 1e-9,
        "全大写功率因数同样不乘"
    );

    // 单位为空 / 未知：保持改造前的兼容行为（两者都乘）
    p.unit = None;
    assert!(
        (convert_value(&p, 2.0) - 6000.0).abs() < 1e-9,
        "空单位兼容旧行为"
    );
    p.unit = Some("℃".into());
    assert!(
        (convert_value(&p, 2.0) - 6000.0).abs() < 1e-9,
        "未知单位兼容旧行为"
    );
}

#[test]
fn test_convert_value_formula_uses_scale_offset_params() {
    // 公式是完整换算表达式，scale/offset 作为变量代入（不再额外叠加一次线性换算）
    let p = make_point_for_convert(2.0, 5.0, Some("raw * scale + offset".into()), None, None);
    assert!((convert_value(&p, 100.0) - 205.0).abs() < 0.0001);
}

#[test]
fn test_convert_value_formula_divide_and_power_presets() {
    // 倍率作除数：raw / scale + offset
    let p = make_point_for_convert(4.0, 3.0, Some("raw / scale + offset".into()), None, None);
    assert!((convert_value(&p, 40.0) - 13.0).abs() < 0.0001);
    // 倍率作指数：raw ^ scale + offset
    let p = make_point_for_convert(3.0, 1.0, Some("raw ^ scale + offset".into()), None, None);
    assert!((convert_value(&p, 2.0) - 9.0).abs() < 0.0001);
    // 偏移先参与： (raw + offset) * scale
    let p = make_point_for_convert(2.0, 5.0, Some("(raw + offset) * scale".into()), None, None);
    assert!((convert_value(&p, 10.0) - 30.0).abs() < 0.0001);
}

/// I-12：公式求值失败时必须回退到 `scale*raw+offset`，而不是丢点或归零。
///
/// `"1 +"` 能通过字符白名单但求值失败（同解码层公式白名单口径），
/// 正好覆盖 `convert_value` 里此前零断言的 `Err(_) => raw*scale+offset` 分支。
#[test]
fn convert_value_formula_failure_falls_back_to_linear() {
    let p = make_point_for_convert(0.1, 5.0, Some("1 +".into()), None, None);
    let out = convert_value(&p, 100.0);
    assert!(
        (out - 15.0).abs() < 1e-9,
        "公式失败必须回退 raw*scale+offset（100*0.1+5=15），实际 {out}"
    );
}

#[test]
fn test_parse_bcd_address_normal() {
    let bytes = parse_bcd_address("12345678", 4).unwrap();
    assert_eq!(bytes, vec![0x78, 0x56, 0x34, 0x12]);
}

#[test]
fn test_parse_bcd_address_padded() {
    let bytes = parse_bcd_address("123", 4).unwrap();
    assert_eq!(bytes, vec![0x23, 0x01, 0x00, 0x00]);
}

#[test]
fn test_parse_bcd_address_too_long() {
    assert!(parse_bcd_address("123456789", 4).is_err());
}

#[test]
fn test_parse_bcd_address_non_digit() {
    assert!(parse_bcd_address("12AB", 2).is_err());
}

/// r24-DEC1：CT × PT 变比放大产生 +Inf 时，必须回退到 raw 而非传播 Inf。
/// 场景：raw=10, ct=1e200, pt=1e200 → 10 * 1e200 * 1e200 = +Inf
#[test]
fn convert_value_ct_pt_overflow_falls_back_to_raw() {
    let p = make_point_for_convert(1.0, 0.0, None, Some(1e200), Some(1e200));
    let out = convert_value(&p, 10.0);
    assert!(out.is_finite(), "变比溢出应回退到 finite 值，实际 {}", out);
    assert_eq!(out, 10.0, "溢出兜底应回退到 raw=10.0");
}

/// r24-DEC1：极端 scale 让 raw * scale 溢出到 +Inf。
/// 场景：raw=1e300, scale=1e10 → 1e300 * 1e10 = +Inf
#[test]
fn convert_value_scale_overflow_falls_back_to_raw() {
    let p = make_point_for_convert(1e10, 0.0, None, None, None);
    let out = convert_value(&p, 1e300);
    assert!(out.is_finite(), "scale 溢出应回退到 finite，实际 {}", out);
    assert_eq!(out, 1e300, "溢出兜底应回退到 raw=1e300");
}

/// r24-DEC1：负向变比/极端 raw 让结果落到 -Inf，也必须兜底。
#[test]
fn convert_value_negative_inf_falls_back_to_raw() {
    // raw=1e200, ct=-1e200 → 1e200 * -1e200 = -1e400 → -Inf（远超 f64::MAX）
    let p = make_point_for_convert(1.0, 0.0, None, Some(-1e200), None);
    let out = convert_value(&p, 1e200);
    assert!(out.is_finite(), "-Inf 应被兜底，实际 {}", out);
    assert_eq!(out, 1e200);
}

// ===== 写路径反向换算（reverse_convert）=====

/// 写入必须与读取对称：读乘了 CT×PT，写就要除回来。
#[test]
fn reverse_convert_divides_out_effective_ratio() {
    let mut p = make_point_for_convert(1.0, 0.0, None, Some(30.0), Some(100.0));

    // 功率点：CT=30、PT=100 → 一次侧 6000 对应二次侧 2
    p.unit = Some("kW".into());
    assert!((reverse_convert(&p, 6000.0) - 2.0).abs() < 1e-9);

    // 电压点：只有 PT 生效
    p.unit = Some("V".into());
    assert!((reverse_convert(&p, 200.0) - 2.0).abs() < 1e-9);

    // 电流点：只有 CT 生效
    p.unit = Some("A".into());
    assert!((reverse_convert(&p, 60.0) - 2.0).abs() < 1e-9);

    // 功率因数：两者都不生效
    p.unit = Some("PF".into());
    assert!((reverse_convert(&p, 0.95) - 0.95).abs() < 1e-9);
}

/// 先除变比再反解 scale/offset：offset 不能被变比一起放大。
#[test]
fn reverse_convert_applies_offset_after_ratio() {
    let mut p = make_point_for_convert(2.0, 5.0, None, Some(10.0), None);
    p.unit = Some("kW".into());
    // 工程量 = raw*2 + 5，一次侧 = 工程量*10
    // 取一次侧 250 → 工程量 25 → raw = (25-5)/2 = 10
    assert!((reverse_convert(&p, 250.0) - 10.0).abs() < 1e-9);
}

/// 变比为 0（历史配置可能存在）时不得除零。
#[test]
fn reverse_convert_skips_non_positive_ratio() {
    let p = make_point_for_convert(1.0, 0.0, None, Some(0.0), Some(100.0));
    assert!((reverse_convert(&p, 5.0) - 5.0).abs() < 1e-9);
}

/// I-15：`scale=0` 时无法反解（除零），直接返回工程量值。
#[test]
fn reverse_convert_with_zero_scale_returns_engineering() {
    let p = make_point_for_convert(0.0, 5.0, None, None, None);
    assert!(
        (reverse_convert(&p, 42.0) - 42.0).abs() < 1e-9,
        "scale=0 时不得反解，应原样返回工程量"
    );
}

/// 可逆预设公式支持反推：线性 / 除法 / 指数 / 先偏移再乘，且同样先除回变比。
#[test]
fn reverse_convert_inverts_reversible_formula_presets() {
    // 线性：raw * 2 + 5 = 25 → raw = 10
    let linear = make_point_for_convert(2.0, 5.0, Some("raw * scale + offset".into()), None, None);
    assert!((reverse_convert(&linear, 25.0) - 10.0).abs() < 1e-9);

    // 除法：raw / 2 + 5 = 25 → raw = 40
    let divide = make_point_for_convert(2.0, 5.0, Some("raw / scale + offset".into()), None, None);
    assert!((reverse_convert(&divide, 25.0) - 40.0).abs() < 1e-9);

    // 先偏移再乘：(raw + 5) * 2 = 25 → raw = 7.5
    let offset_first =
        make_point_for_convert(2.0, 5.0, Some("(raw + offset) * scale".into()), None, None);
    assert!((reverse_convert(&offset_first, 25.0) - 7.5).abs() < 1e-9);

    // 指数：raw ^ 2 + 5 = 25 → raw = sqrt(20)；功率点 CT=30 时一次侧 6000 → 二次侧 200 → base 195
    let mut power = make_point_for_convert(
        2.0,
        5.0,
        Some("raw ^ scale + offset".into()),
        Some(30.0),
        None,
    );
    power.unit = Some("kW".into());
    let expected = (6000.0 / 30.0 - 5.0f64).sqrt();
    assert!((reverse_convert(&power, 6000.0) - expected).abs() < 1e-9);

    // 指数定义域不满足（负底数）返回 NaN，写入口前置校验会拒绝
    assert!(reverse_convert(&power, 30.0 * 2.0).is_nan());
}

/// 自定义公式无法反推，返回 NaN（写入口直接拒绝，协议层非有限值校验兜底）。
#[test]
fn reverse_convert_returns_nan_for_custom_formula() {
    let custom = make_point_for_convert(2.0, 5.0, Some("raw * 0.1 + offset".into()), None, None);
    assert!(reverse_convert(&custom, 25.0).is_nan());
}

/// 读写往返一致：读到的值原样写回去应还原成原始寄存器值。
#[test]
fn read_write_round_trip_is_symmetric() {
    let mut p = make_point_for_convert(0.5, 2.0, None, Some(30.0), Some(100.0));
    p.unit = Some("kWh".into());
    let raw = 40.0f64;
    let primary = convert_value(&p, raw);
    assert!((reverse_convert(&p, primary) - raw).abs() < 1e-9);
}

/// 往返一致必须覆盖全部单位门控分支，而不是只测功率。
///
/// 变比范围由 `ratio_scope` 按单位决定，读写两侧共用同一判定；
/// 任一分支漂移都会表现为「写进去的值和读回来差一个变比」。
#[test]
fn read_write_round_trip_is_symmetric_for_every_unit_scope() {
    for unit in ["kW", "V", "A", "PF", "℃", ""] {
        let mut p = make_point_for_convert(0.5, 2.0, None, Some(30.0), Some(100.0));
        p.unit = if unit.is_empty() {
            None
        } else {
            Some(unit.into())
        };
        let raw = 40.0f64;
        let primary = convert_value(&p, raw);
        assert!(
            (reverse_convert(&p, primary) - raw).abs() < 1e-9,
            "单位 {unit:?} 的读写往返不对称: raw={raw} primary={primary}"
        );
    }
}

/// 写后读回容差步长必须包含生效的 CT/PT 变比：0.1 × 30 = 3.0 一次侧步长，
/// 否则写入 100A、设备四舍五入到 99A 会被误判为「未生效」。
#[test]
fn readback_quant_step_includes_effective_ratio() {
    use crate::south::protocol::decode::readback_quant_step;

    let ct = PointConfig {
        unit: Some("A".into()),
        scale: 0.1,
        ct_ratio: Some(30.0),
        ..Default::default()
    };
    assert!((readback_quant_step(&ct) - 3.0).abs() < 1e-9);

    let pt = PointConfig {
        unit: Some("V".into()),
        scale: 0.1,
        pt_ratio: Some(100.0),
        ..Default::default()
    };
    assert!((readback_quant_step(&pt) - 10.0).abs() < 1e-9);

    // 功率因数不乘变比；普通点位无变比时保持 scale
    let pf = PointConfig {
        unit: Some("cosφ".into()),
        scale: 0.01,
        ct_ratio: Some(30.0),
        pt_ratio: Some(100.0),
        ..Default::default()
    };
    assert!((readback_quant_step(&pf) - 0.01).abs() < 1e-9);
    let plain = PointConfig {
        scale: 0.1,
        ..Default::default()
    };
    assert!((readback_quant_step(&plain) - 0.1).abs() < 1e-9);
}

/// DLT645/CJT188 二进制写值编码：非有限值与越界值必须拒绝（不得 `as` 静默截断）
#[test]
fn encode_value_by_type_rejects_non_finite_and_out_of_range() {
    let mut p = PointConfig {
        data_type: Some("u16".into()),
        ..Default::default()
    };
    assert!(encode_value_by_type(&p, 70000.0, 2).is_none(), "u16 越界");
    assert!(encode_value_by_type(&p, -1.0, 2).is_none(), "u16 负值");
    assert!(encode_value_by_type(&p, f64::NAN, 2).is_none(), "NaN");
    assert!(encode_value_by_type(&p, 65535.0, 2).is_some());

    p.data_type = Some("i16".into());
    assert!(encode_value_by_type(&p, -32769.0, 2).is_none(), "i16 越界");
    assert!(encode_value_by_type(&p, -32768.0, 2).is_some());

    p.data_type = Some("f32".into());
    assert!(
        encode_value_by_type(&p, f64::MAX, 4).is_none(),
        "f32 溢出应拒绝"
    );
}
