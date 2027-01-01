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

fn build_with_meta(items: &[QueuedItem], meta: &PayloadMeta) -> Vec<u8> {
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
            value_text: resolve_value_text(item),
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
    let bytes = build_with_meta(&items, &meta);
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let reports = v.as_array().unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["device_id"], "dev1");
    assert_eq!(reports[0]["device_name"], "设备一");
    let points = reports[0]["points"].as_array().unwrap();
    assert_eq!(points.len(), 3);
    assert_eq!(points[0]["point_id"], "P00");
    assert_eq!(points[0]["point_name"], "设备状态");
    assert_eq!(points[0]["point_value"], 1.0);
    assert_eq!(points[0]["point_status"], 1);
    assert!(points[0].get("unit").is_none(), "P00 不输出空单位");
    assert_eq!(points[1]["point_id"], "p1");
    assert_eq!(points[1]["point_name"], "测点一");
    assert_eq!(points[1]["point_status"], 1);
    assert_eq!(points[2]["point_id"], "p2");
    // 未配置名称/单位的点位省略可选字段，不重复 ID、不输出空串
    assert!(points[2].get("point_name").is_none());
    assert!(points[2].get("unit").is_none());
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
    let v: serde_json::Value = serde_json::from_slice(&build_with_meta(&items, &meta)).unwrap();
    let r = &v[0];
    assert!(r.get("device_name").is_none());
    assert!(r.get("latest").is_none());
    assert!(r.get("sent_at_iso").is_none());
    assert_eq!(r["version"], 2);
    assert_eq!(r["gateway_id"], "gw_test");
    assert_eq!(r["device_id"], "dev1");
    assert_eq!(r["msg_type"], "data");
    assert!(r["seq"].is_u64());
    assert!(r["sent_at_ms"].is_i64());
    let p = &r["points"][1];
    assert_eq!(p["point_id"], "p1");
    assert_eq!(p["point_value"], 1.0);
    assert_eq!(p["point_status"], 1);
    assert!(p["sampled_at_ms"].is_i64());
    for key in [
        "point_name",
        "unit",
        "quality",
        "quality_reason",
        "sampled_at_iso",
    ] {
        assert!(p.get(key).is_none(), "关闭的可选字段 {key} 不应输出: {p}");
    }
    let p00 = &r["points"][0];
    assert_eq!(p00["point_id"], "P00");
    for key in [
        "point_name",
        "unit",
        "quality",
        "quality_reason",
        "sampled_at_iso",
    ] {
        assert!(
            p00.get(key).is_none(),
            "P00 关闭的可选字段 {key} 不应输出: {p00}"
        );
    }
}

/// 质量戳：bad 时 point_value=null、point_status=0；quality 关闭时不再带质量戳
#[test]
fn test_bad_quality_and_quality_toggle() {
    let mut item = make_item("dev1", "p1", 1.0);
    item.quality = "bad".into();
    item.quality_reason = "collect_failed:TIMEOUT".into();
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item.clone()], &meta)).unwrap();
    let p = &v[0]["points"][1];
    assert!(p["point_value"].is_null());
    assert_eq!(p["point_status"], 0);
    assert_eq!(p["quality"], "bad");
    assert_eq!(p["quality_reason"], "collect_failed:TIMEOUT");

    let off = crate::config::PayloadOptFields {
        quality: false,
        ..Default::default()
    };
    let meta_off = meta_with(off);
    let v: serde_json::Value =
        serde_json::from_slice(&build_with_meta(&[item], &meta_off)).unwrap();
    let p = &v[0]["points"][1];
    assert!(p.get("quality").is_none());
    assert!(p.get("quality_reason").is_none());
    // quality 关闭不影响 point_status 三态与 point_value
    assert_eq!(p["point_status"], 0);
    assert!(p["point_value"].is_null());
}

// ============================================================================
// value_text：直接沿用入队时落库的标签
// ============================================================================

#[test]
fn test_default_payload_includes_persisted_value_text() {
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let mut item = make_item("dev1", "p1", 1.0);
    item.value_text = Some("运行".into());
    let v: serde_json::Value = serde_json::from_slice(&build_with_meta(&[item], &meta)).unwrap();
    assert_eq!(v[0]["points"][1]["value_text"], "运行");
    assert!(v[0]["points"][1].get("valueText").is_none());
}

#[test]
fn test_default_payload_omits_value_text_when_absent_or_blank() {
    let meta = meta_with(crate::config::PayloadOptFields::default());
    let item = make_item("dev1", "p1", 1.0);
    let v: serde_json::Value = serde_json::from_slice(&build_with_meta(&[item], &meta)).unwrap();
    assert!(v[0]["points"][1].get("value_text").is_none());
    assert!(v[0]["points"][1].get("valueText").is_none());

    let mut blank = make_item("dev1", "p1", 1.0);
    blank.value_text = Some(String::new());
    let v: serde_json::Value = serde_json::from_slice(&build_with_meta(&[blank], &meta)).unwrap();
    assert!(v[0]["points"][1].get("value_text").is_none());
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
    let bytes = build_with_meta(&items, &meta);
    let v: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
    let reports = v.as_array().expect("顶层必须是设备报文数组");
    assert_eq!(reports.len(), 1);
    let points = reports[0]["points"].as_array().expect("points 数组");
    assert_eq!(points[0]["point_id"], "P00");
    let got: Vec<&str> = points
        .iter()
        .skip(1)
        .map(|p| p["point_id"].as_str().expect("point_id 必须是字符串"))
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
    let v: serde_json::Value = serde_json::from_slice(&build_with_meta(&[item], &meta)).unwrap();

    let top_ts = v[0]["sent_at_ms"].as_i64().expect("sendTsMs 必须是整数");
    assert!(top_ts >= build_started_at, "sendTsMs 必须是构建时刻");
    let point_ts = v[0]["points"][1]["sampled_at_ms"]
        .as_i64()
        .expect("sampleTsMs 必须是整数");
    assert_eq!(point_ts, SAMPLE_TS, "sampleTsMs 必须原样保留采样时刻");
    assert_ne!(top_ts, point_ts);
}
