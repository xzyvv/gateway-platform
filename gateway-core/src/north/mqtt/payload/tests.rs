use super::*;
use crate::north::payload::PayloadMeta;
use crate::queue::QueuedItem;

fn make_item(device_id: &str, point_id: &str, value: f64) -> QueuedItem {
    QueuedItem {
        id: 1,
        point_id: point_id.into(),
        device_id: device_id.into(),
        value,
        raw_value: value,
        raw_type: "u16".into(),
        quality: "good".into(),
        quality_reason: "".into(),
        timestamp: 1727936400000,
        source_ts: 1727936400000,
        stale_count: 0,
        value_text: None,
    }
}

fn meta_with(opt: crate::config::PayloadOptFields) -> PayloadMeta {
    let mut m = PayloadMeta::new("gw_test", opt);
    m.device_names.insert("dev1".into(), "设备一".into());
    m.point_names.insert("p1".into(), "测点一".into());
    m.point_units.insert("p1".into(), "kW".into());
    m
}

fn build_with_meta(
    items: &[QueuedItem],
    meta: &PayloadMeta,
    convert: Option<&ConvertEngine>,
) -> Vec<u8> {
    let inputs: Vec<crate::north::payload::PayloadInput<'_>> = items
        .iter()
        .map(|item| crate::north::payload::PayloadInput {
            device_id: item.device_id.as_str(),
            point_id: item.point_id.as_str(),
            value: item.value,
            quality: item.quality.as_str(),
            quality_reason: item.quality_reason.as_str(),
            source_ts: item.source_ts,
            timestamp: item.timestamp,
            value_text: resolve_value_text(item, convert),
        })
        .collect();
    let seq = std::sync::atomic::AtomicU64::new(1);
    crate::north::payload::build_payload(&inputs, meta, &seq).unwrap_or_default()
}

/// 默认报文按设备分组 + 新字段 schema
#[test]
fn test_build_payload_default_groups_by_device() {
    let items = vec![make_item("dev1", "p1", 1.0), make_item("dev1", "p2", 2.0)];
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let bytes = build_with_meta(&items, &meta, None);
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let reports = v.as_array().unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["devId"], "dev1");
    assert_eq!(reports[0]["devName"], "设备一");
    let points = reports[0]["points"].as_array().unwrap();
    assert_eq!(points.len(), 3);
    assert_eq!(points[0]["pointId"], "P00");
    assert_eq!(points[0]["pointName"], "设备状态");
    assert_eq!(points[0]["pointValue"], 1.0);
    assert_eq!(points[0]["pointStatus"], 1);
    assert_eq!(points[0]["unit"], "");
    assert_eq!(points[1]["pointId"], "p1");
    assert_eq!(points[1]["pointName"], "测点一");
    assert_eq!(points[1]["pointStatus"], 1);
    assert_eq!(points[2]["pointId"], "p2");
    // 未配置名称/单位的点位回退 ID / 空串
    assert_eq!(points[2]["pointName"], "p2");
    assert_eq!(points[2]["unit"], "");
}

/// 勾选的可选字段真实影响报文：取消勾选后对应键不输出，必需字段仍在
#[test]
fn test_optional_fields_control_mqtt_payload() {
    let items = vec![make_item("dev1", "p1", 1.0)];
    let meta = meta_with(crate::config::PayloadOptFields {
        dev_name: false,
        latest: false,
        send_ts: false,
        point_name: false,
        unit: false,
        sample_ts: false,
        quality: false,
    });
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&items, &meta, None)).unwrap();
    let r = &v[0];
    assert!(r.get("devName").is_none());
    assert!(r.get("latest").is_none());
    assert!(r.get("sendTs").is_none());
    assert_eq!(r["gwId"], "gw_test");
    assert_eq!(r["devId"], "dev1");
    assert_eq!(r["msgType"], "data");
    assert!(r["seq"].is_u64());
    assert!(r["sendTsMs"].is_i64());
    let p = &r["points"][1];
    assert_eq!(p["pointId"], "p1");
    assert_eq!(p["pointValue"], 1.0);
    assert_eq!(p["pointStatus"], 1);
    assert!(p["sampleTsMs"].is_i64());
    for key in ["pointName", "unit", "quality", "qualityReason", "sampleTs"] {
        assert!(p.get(key).is_none(), "关闭的可选字段 {key} 不应输出: {p}");
    }
    let p00 = &r["points"][0];
    assert_eq!(p00["pointId"], "P00");
    for key in ["pointName", "unit", "quality", "qualityReason", "sampleTs"] {
        assert!(
            p00.get(key).is_none(),
            "P00 关闭的可选字段 {key} 不应输出: {p00}"
        );
    }
}

/// 质量戳：BAD 时 pointValue=null、pointStatus=0；quality 关闭时不再带质量戳
#[test]
fn test_bad_quality_and_quality_toggle() {
    let mut item = make_item("dev1", "p1", 1.0);
    item.quality = "bad".into();
    item.quality_reason = "collect_failed:TIMEOUT".into();
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item.clone()], &meta, None)).unwrap();
    let p = &v[0]["points"][1];
    assert!(p["pointValue"].is_null());
    assert_eq!(p["pointStatus"], 0);
    assert_eq!(p["quality"], "BAD");
    assert_eq!(p["qualityReason"], "collect_failed:TIMEOUT");

    let off = crate::config::PayloadOptFields {
        quality: false,
        ..Default::default()
    };
    let meta_off = meta_with(off);
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item], &meta_off, None)).unwrap();
    let p = &v[0]["points"][1];
    assert!(p.get("quality").is_none());
    assert!(p.get("qualityReason").is_none());
    // quality 关闭不影响 pointStatus 三态与 pointValue
    assert_eq!(p["pointStatus"], 0);
    assert!(p["pointValue"].is_null());
}

// ============================================================================
// 批次 B：enum 标签（value_text）在 payload 构建期回查补回
// ============================================================================

/// 构造含一条 enum 规则的转换引擎：p1 的 0→停机 / 1→运行
fn make_enum_engine() -> std::sync::Arc<crate::pipeline::ConvertEngine> {
    use crate::config::{ConvertEnumItemConfig, ConvertRuleConfig};
    let rule = ConvertRuleConfig {
        id: "cv-enum".into(),
        name: "cv-enum".into(),
        source_proto: "modbus-tcp".into(),
        source_point_id: "p1".into(),
        source_point_name: String::new(),
        target_proto: "mqtt".into(),
        target_tag: String::new(),
        transform: "enum".into(),
        scale: None,
        offset: None,
        enum_map: Some(vec![
            ConvertEnumItemConfig {
                key: "0".into(),
                label: "停机".into(),
            },
            ConvertEnumItemConfig {
                key: "1".into(),
                label: "运行".into(),
            },
        ]),
        enabled: true,
        created_at_ms: 0,
    };
    crate::pipeline::ConvertEngine::new(vec![rule])
}

/// 默认 JSON：raw_value 命中 enum 映射时 payload 必须带 value_text
#[test]
fn test_default_payload_includes_value_text_on_enum_hit() {
    let engine = make_enum_engine();
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let items = vec![make_item("dev1", "p1", 1.0)];
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&items, &meta, Some(&engine))).unwrap();
    assert_eq!(v[0]["points"][1]["valueText"], "运行");
}

/// 默认 JSON：未命中映射 / 未注入引擎时 value_text 键不得出现（schema 不变）
#[test]
fn test_default_payload_omits_value_text_when_no_match_or_no_engine() {
    let engine = make_enum_engine();
    let meta = meta_with(crate::config::PayloadOptFields::default());

    let items = vec![make_item("dev1", "p1", 9.0)];
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&items, &meta, Some(&engine))).unwrap();
    assert!(v[0]["points"][1].get("valueText").is_none());

    let items = vec![make_item("dev1", "p_other", 1.0)];
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&items, &meta, Some(&engine))).unwrap();
    assert!(v[0]["points"][1].get("valueText").is_none());

    let items = vec![make_item("dev1", "p1", 1.0)];
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&items, &meta, None)).unwrap();
    assert!(v[0]["points"][1].get("valueText").is_none());
}

// ============================================================================
// Bug 169：北向枚举标签口径与 pipeline 转换结果对齐
// ============================================================================

#[test]
fn test_default_payload_prefers_persisted_value_text() {
    let engine = make_enum_engine();
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let mut item = make_item("dev1", "p1", 1.0);
    item.value_text = Some("运转".into());

    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item], &meta, Some(&engine))).unwrap();
    assert_eq!(
        v[0]["points"][1]["valueText"], "运转",
        "报文应沿用入队时落库的标签，不得按当前规则重算"
    );
}

#[test]
fn test_default_payload_falls_back_to_live_lookup_when_value_text_absent() {
    let engine = make_enum_engine();
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let item = make_item("dev1", "p1", 1.0);
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item], &meta, Some(&engine))).unwrap();
    assert_eq!(v[0]["points"][1]["valueText"], "运行");

    let mut blank = make_item("dev1", "p1", 1.0);
    blank.value_text = Some(String::new());
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[blank], &meta, Some(&engine))).unwrap();
    assert_eq!(v[0]["points"][1]["valueText"], "运行");
}

#[test]
fn test_payload_label_matches_convert_apply_output() {
    use crate::config::{ConvertEnumItemConfig, ConvertRuleConfig};
    use crate::engine::model::DataPoint;
    use crate::queue::QueuedItem;

    let linear_then_enum = vec![
        ConvertRuleConfig {
            id: "cv-linear".into(),
            name: "cv-linear".into(),
            source_proto: "modbus-tcp".into(),
            source_point_id: "p1".into(),
            source_point_name: String::new(),
            target_proto: "mqtt".into(),
            target_tag: String::new(),
            transform: "linear".into(),
            scale: Some(10.0),
            offset: Some(0.0),
            enum_map: None,
            enabled: true,
            created_at_ms: 0,
        },
        ConvertRuleConfig {
            id: "cv-enum".into(),
            name: "cv-enum".into(),
            source_proto: "modbus-tcp".into(),
            source_point_id: "p1".into(),
            source_point_name: String::new(),
            target_proto: "mqtt".into(),
            target_tag: String::new(),
            transform: "enum".into(),
            scale: None,
            offset: None,
            enum_map: Some(vec![ConvertEnumItemConfig {
                key: "1".into(),
                label: "运行".into(),
            }]),
            enabled: true,
            created_at_ms: 0,
        },
    ];
    let engine = crate::pipeline::ConvertEngine::new(linear_then_enum);

    let mut dp = DataPoint::good("p1", "dev1", 1.0, 1.0, "u16");
    engine.apply(std::slice::from_mut(&mut dp));
    assert_eq!(dp.value, 10.0);
    assert!(dp.value_text.is_none());

    let item = QueuedItem::from_datapoint(&dp);
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item], &meta, Some(&engine))).unwrap();
    assert!(v[0]["points"][1].get("valueText").is_none());
}

// ============================================================================
// I-47 / I-48：默认 JSON 报文的顺序与时间戳语义
// ============================================================================

#[test]
fn payload_groups_keep_dequeue_order() {
    let mut items = Vec::new();
    for i in 0..8 {
        let point_id = format!("p{}", i);
        items.push(make_item("dev1", &point_id, i as f64));
    }
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let bytes = build_with_meta(&items, &meta, None);
    let v: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
    let reports = v.as_array().expect("顶层必须是设备报文数组");
    assert_eq!(reports.len(), 1);
    let points = reports[0]["points"].as_array().expect("points 数组");
    assert_eq!(points[0]["pointId"], "P00");
    let got: Vec<&str> = points
        .iter()
        .skip(1)
        .map(|p| p["pointId"].as_str().expect("pointId 必须是字符串"))
        .collect();
    let want: Vec<String> = (0..8).map(|i| format!("p{}", i)).collect();
    let want: Vec<&str> = want.iter().map(String::as_str).collect();
    assert_eq!(got, want, "同设备分组内的点位顺序必须严格等于出队顺序");
}

#[test]
fn payload_top_level_ts_is_build_time_not_sample_time() {
    use crate::engine::model::DataPoint;

    const SAMPLE_TS: i64 = 1_600_000_000_000;
    let mut item = make_item("dev1", "p1", 1.0);
    item.source_ts = SAMPLE_TS;
    item.timestamp = SAMPLE_TS;
    let meta = meta_with(crate::config::PayloadOptFields::default());

    let build_started_at = DataPoint::now();
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item], &meta, None)).unwrap();

    let top_ts = v[0]["sendTsMs"].as_i64().expect("sendTsMs 必须是整数");
    assert!(top_ts >= build_started_at, "sendTsMs 必须是构建时刻");
    let point_ts = v[0]["points"][1]["sampleTsMs"]
        .as_i64()
        .expect("sampleTsMs 必须是整数");
    assert_eq!(point_ts, SAMPLE_TS, "sampleTsMs 必须原样保留采样时刻");
    assert_ne!(top_ts, point_ts);
}
