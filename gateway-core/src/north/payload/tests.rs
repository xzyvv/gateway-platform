use super::*;

fn input<'a>(
    device_id: &'a str,
    point_id: &'a str,
    value: f64,
    quality: &'a str,
    quality_reason: &'a str,
) -> PayloadInput<'a> {
    PayloadInput {
        device_id,
        point_id,
        value,
        quality,
        quality_reason,
        source_ts: 1_700_000_000_123,
        timestamp: 1_700_000_000_200,
        value_text: None,
    }
}

fn meta_with_lookups() -> PayloadMeta {
    let mut meta = PayloadMeta::new("gw_test", PayloadOptFields::default());
    meta.device_names.insert("dev1".into(), "一号电表".into());
    meta.point_names.insert("p1".into(), "有功功率".into());
    meta.point_units.insert("p1".into(), "kW".into());
    meta
}

fn build<'a>(inputs: &'a [PayloadInput<'a>], meta: &'a PayloadMeta) -> serde_json::Value {
    let seq = AtomicU64::new(1);
    let bytes = build_payload(inputs, meta, &seq).expect("serialize payload");
    serde_json::from_slice(&bytes).expect("valid JSON")
}

#[test]
fn default_schema_matches_frontend_preview() {
    let meta = meta_with_lookups();
    let items = [
        input("dev1", "p1", 12.5, "good", ""),
        input("dev1", "p2", 0.0, "bad", "collect_failed:TIMEOUT"),
    ];
    let v = build(&items, &meta);
    let reports = v.as_array().expect("top-level report array");
    assert_eq!(reports.len(), 1);
    let r = &reports[0];
    assert_eq!(r["gwId"], "gw_test");
    assert_eq!(r["devId"], "dev1");
    assert_eq!(r["devName"], "一号电表");
    assert_eq!(r["msgType"], "data");
    assert_eq!(r["seq"], 1);
    assert_eq!(r["latest"], true);
    assert!(r["sendTsMs"].as_i64().unwrap() > 0);
    assert!(r["sendTs"].as_str().unwrap().contains('T'));

    let points = r["points"].as_array().unwrap();
    assert_eq!(points.len(), 3, "P00 设备状态 + 两条采集测点");
    let p00 = &points[0];
    assert_eq!(p00["pointId"], "P00");
    assert_eq!(p00["pointName"], "设备状态");
    assert_eq!(p00["pointValue"], 1.0);
    assert_eq!(p00["pointStatus"], 1);
    assert_eq!(p00["unit"], "");
    assert_eq!(p00["quality"], "GOOD");
    assert!(p00.get("qualityReason").is_none());
    assert_eq!(p00["sampleTsMs"], r["sendTsMs"]);
    let p1 = &points[1];
    assert_eq!(p1["pointId"], "p1");
    assert_eq!(p1["pointName"], "有功功率");
    assert_eq!(p1["pointValue"], 12.5);
    assert_eq!(p1["pointStatus"], 1);
    assert_eq!(p1["unit"], "kW");
    assert_eq!(p1["quality"], "GOOD");
    assert!(p1.get("qualityReason").is_none(), "空原因码不输出");
    assert_eq!(p1["sampleTsMs"], 1_700_000_000_123_i64);
    assert!(p1["sampleTs"].is_string());

    // BAD：pointValue 置 null，状态码 0，原因码随质量输出
    let p2 = &points[2];
    assert!(p2["pointValue"].is_null());
    assert_eq!(p2["pointStatus"], 0);
    assert_eq!(p2["quality"], "BAD");
    assert_eq!(p2["qualityReason"], "collect_failed:TIMEOUT");
}

#[test]
fn optional_fields_are_omitted_when_unchecked_but_required_fields_remain() {
    let mut meta = meta_with_lookups();
    meta.opt_fields = PayloadOptFields {
        dev_name: false,
        latest: false,
        send_ts: false,
        point_name: false,
        unit: false,
        sample_ts: false,
        quality: false,
    };
    let items = [input("dev1", "p1", 1.5, "good", "collect_failed:X")];
    let v = build(&items, &meta);
    let r = &v[0];

    // 顶层可选字段全部省略
    assert!(r.get("devName").is_none());
    assert!(r.get("latest").is_none());
    assert!(r.get("sendTs").is_none());
    // 顶层必需字段保留
    assert_eq!(r["gwId"], "gw_test");
    assert_eq!(r["devId"], "dev1");
    assert_eq!(r["msgType"], "data");
    assert_eq!(r["seq"], 1);
    assert!(r["sendTsMs"].as_i64().is_some());

    let p00 = &r["points"][0];
    assert_eq!(p00["pointId"], "P00");
    assert_eq!(p00["pointValue"], 1.0);
    assert_eq!(p00["pointStatus"], 1);
    assert!(p00.get("pointName").is_none());
    assert!(p00.get("unit").is_none());
    assert!(p00.get("quality").is_none());
    assert!(p00.get("sampleTs").is_none());
    let p = &r["points"][1];
    assert!(p.get("pointName").is_none());
    assert!(p.get("unit").is_none());
    assert!(p.get("quality").is_none());
    assert!(p.get("qualityReason").is_none());
    assert!(p.get("sampleTs").is_none());
    // 测点必需字段保留
    assert_eq!(p["pointId"], "p1");
    assert_eq!(p["pointValue"], 1.5);
    assert_eq!(p["pointStatus"], 1);
    assert_eq!(p["sampleTsMs"], 1_700_000_000_123_i64);
}

#[test]
fn toggling_single_optional_field_only_affects_that_field() {
    // 仅取消 unit：unit 消失，其余可选字段仍在
    let mut meta = meta_with_lookups();
    meta.opt_fields.unit = false;
    let items = [input("dev1", "p1", 2.0, "good", "")];
    let v = build(&items, &meta);
    let r = &v[0];
    assert!(r.get("devName").is_some());
    assert!(r.get("latest").is_some());
    assert!(r.get("sendTs").is_some());
    let p = &r["points"][1];
    assert!(p.get("unit").is_none());
    assert_eq!(p["pointName"], "有功功率");
    assert_eq!(p["quality"], "GOOD");
    assert!(p["sampleTs"].is_string());

    // 仅取消 sendTs：只省略 sendTs，sampleTs 仍按自己的开关输出
    let mut meta = meta_with_lookups();
    meta.opt_fields.send_ts = false;
    let v = build(&items, &meta);
    assert!(v[0].get("sendTs").is_none());
    assert!(v[0]["points"][1]["sampleTs"].is_string());

    // 仅取消 sampleTs：只省略 sampleTs，sendTs 仍输出
    let mut meta = meta_with_lookups();
    meta.opt_fields.sample_ts = false;
    let v = build(&items, &meta);
    assert!(v[0]["sendTs"].is_string());
    assert!(v[0]["points"][0].get("sampleTs").is_none());
}

#[test]
fn groups_by_device_and_increments_seq_per_report() {
    let meta = meta_with_lookups();
    let items = [
        input("dev1", "p1", 1.0, "good", ""),
        input("dev2", "p2", 2.0, "uncertain", ""),
        input("dev1", "p3", 3.0, "good", ""),
    ];
    let seq = AtomicU64::new(1);
    let bytes = build_payload(&items, &meta, &seq).unwrap();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let reports = v.as_array().unwrap();
    assert_eq!(reports.len(), 2);
    assert_eq!(reports[0]["devId"], "dev1");
    assert_eq!(reports[0]["points"].as_array().unwrap().len(), 3);
    assert_eq!(reports[1]["devId"], "dev2");
    assert_eq!(reports[1]["points"].as_array().unwrap().len(), 2);
    assert_eq!(reports[0]["seq"], 1);
    assert_eq!(reports[1]["seq"], 2);
    // 未知设备名回退 devId；UNCERTAIN 映射为状态 2
    assert_eq!(reports[1]["devName"], "dev2");
    assert_eq!(reports[1]["points"][0]["pointId"], "P00");
    assert_eq!(reports[1]["points"][1]["pointStatus"], 2);
}

#[test]
fn empty_gateway_id_falls_back_to_default() {
    let meta = PayloadMeta::new("  ", PayloadOptFields::default());
    let items = [input("dev1", "p1", 1.0, "good", "")];
    let v = build(&items, &meta);
    assert_eq!(v[0]["gwId"], DEFAULT_GATEWAY_ID);
}

#[test]
fn value_text_is_kept_when_present() {
    let meta = meta_with_lookups();
    let mut item = input("dev1", "p1", 1.0, "good", "");
    item.value_text = Some("运行".into());
    let v = build(&[item], &meta);
    assert_eq!(v[0]["points"][1]["valueText"], "运行");
    assert!(v[0]["points"][1].get("value_text").is_none());
}

#[test]
fn existing_p00_point_is_not_duplicated() {
    let meta = meta_with_lookups();
    let items = [input("dev1", "P00", 0.0, "good", "")];
    let v = build(&items, &meta);
    let points = v[0]["points"].as_array().unwrap();
    assert_eq!(points.len(), 1, "输入已有 P00 时不得再合成一条");
    assert_eq!(points[0]["pointValue"], 0.0);
}

#[test]
fn mark_replay_payload_sets_latest_false_without_adding_when_absent() {
    let meta = meta_with_lookups();
    let items = [input("dev1", "p1", 1.0, "good", "")];
    let seq = AtomicU64::new(1);
    let raw = build_payload(&items, &meta, &seq).unwrap();
    let marked: serde_json::Value = serde_json::from_slice(&mark_replay_payload(&raw)).unwrap();
    assert_eq!(marked[0]["latest"], false);

    // 未勾选 latest 时不得补写该键
    let mut no_latest = meta_with_lookups();
    no_latest.opt_fields.latest = false;
    let raw = build_payload(&items, &no_latest, &seq).unwrap();
    let marked: serde_json::Value = serde_json::from_slice(&mark_replay_payload(&raw)).unwrap();
    assert!(marked[0].get("latest").is_none());
}

/// 真实 outbox 里存的是带 1 字节压缩标志的载荷：0x00 明文 / 0x01 gzip。
/// 重放标记必须兼容这两种封装，否则解析永远失败、latest 保持 true。
#[test]
fn mark_replay_payload_handles_compression_flag_envelope() {
    let meta = meta_with_lookups();
    let items = [input("dev1", "p1", 1.0, "good", "")];
    let seq = AtomicU64::new(1);
    let raw = build_payload(&items, &meta, &seq).unwrap();

    // 0x00 明文
    let mut plain = vec![0x00u8];
    plain.extend_from_slice(&raw);
    let marked = mark_replay_payload(&plain);
    assert_eq!(marked.first(), Some(&0x00));
    let v: serde_json::Value = serde_json::from_slice(&marked[1..]).unwrap();
    assert_eq!(v[0]["latest"], false);

    // 0x01 gzip
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&raw).unwrap();
    let compressed = encoder.finish().unwrap();
    let mut gz = vec![0x01u8];
    gz.extend_from_slice(&compressed);
    let marked = mark_replay_payload(&gz);
    assert_eq!(marked.first(), Some(&0x01));
    let mut decoder = GzDecoder::new(&marked[1..]);
    let mut decoded = Vec::new();
    decoder.read_to_end(&mut decoded).unwrap();
    let v: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
    assert_eq!(v[0]["latest"], false);

    // 损坏的封装原样返回，不得 panic
    assert_eq!(mark_replay_payload(&[0x01, 1, 2, 3]), vec![0x01, 1, 2, 3]);
}

// ===== P00 设备在线状态必须跟随本批质量 =====

/// 设备整批离线（全部 Bad）时，合成的 P00 必须报离线，不能恒为 1。
#[test]
fn p00_reports_offline_when_all_points_bad() {
    let meta = meta_with_lookups();
    let items = [
        input("dev1", "p1", f64::NAN, "bad", "collect_failed:TIMEOUT"),
        input("dev1", "p2", 0.0, "bad", "collect_failed:TIMEOUT"),
    ];
    let v = build(&items, &meta);
    let p00 = &v[0]["points"][0];
    assert_eq!(p00["pointId"], "P00");
    assert_eq!(p00["pointValue"], 0.0, "全 Bad 设备 P00 必须为 0（离线）");
    assert_eq!(p00["pointStatus"], 0, "离线状态码为 0");
    assert_eq!(p00["quality"], "BAD");
}

/// 只有 Uncertain 点时设备仍在线，P00 值保持 1，状态/质量为存疑。
#[test]
fn p00_reports_uncertain_when_only_uncertain_points() {
    let meta = meta_with_lookups();
    let items = [
        input("dev1", "p1", 12.5, "uncertain", ""),
        input("dev1", "p2", 3.0, "uncertain", ""),
    ];
    let v = build(&items, &meta);
    let p00 = &v[0]["points"][0];
    assert_eq!(p00["pointValue"], 1.0, "存疑点说明设备仍在线");
    assert_eq!(p00["pointStatus"], 2);
    assert_eq!(p00["quality"], "UNCERTAIN");
}

/// 混合 Good/Bad 时以 Good 为准：设备在线。
#[test]
fn p00_reports_online_when_any_point_good() {
    let meta = meta_with_lookups();
    let items = [
        input("dev1", "p1", 12.5, "good", ""),
        input("dev1", "p2", f64::NAN, "bad", "collect_failed:TIMEOUT"),
    ];
    let v = build(&items, &meta);
    let p00 = &v[0]["points"][0];
    assert_eq!(p00["pointValue"], 1.0);
    assert_eq!(p00["pointStatus"], 1);
    assert_eq!(p00["quality"], "GOOD");
}
