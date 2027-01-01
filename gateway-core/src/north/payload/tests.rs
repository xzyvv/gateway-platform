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
    assert_eq!(r["version"], 2);
    assert_eq!(r["gateway_id"], "gw_test");
    assert_eq!(r["device_id"], "dev1");
    assert_eq!(r["device_name"], "一号电表");
    assert_eq!(r["msg_type"], "data");
    assert_eq!(r["seq"], 1);
    assert_eq!(r["latest"], true);
    assert!(r["sent_at_ms"].as_i64().unwrap() > 0);
    assert!(r.get("sent_at_iso").is_none(), "可读 ISO 时间默认关闭");
    assert!(r.get("sendTs").is_none());

    let points = r["points"].as_array().unwrap();
    assert_eq!(points.len(), 3, "P00 设备状态 + 两条采集测点");
    let p00 = &points[0];
    assert_eq!(p00["point_id"], "P00");
    assert_eq!(p00["point_name"], "设备状态");
    assert_eq!(p00["point_value"], 1.0);
    assert_eq!(p00["point_status"], 1);
    assert!(p00.get("unit").is_none(), "P00 不输出空单位");
    assert_eq!(p00["quality"], "good");
    assert!(p00.get("quality_reason").is_none());
    assert_eq!(p00["sampled_at_ms"], r["sent_at_ms"]);
    let p1 = &points[1];
    assert_eq!(p1["point_id"], "p1");
    assert_eq!(p1["point_name"], "有功功率");
    assert_eq!(p1["point_value"], 12.5);
    assert_eq!(p1["point_status"], 1);
    assert_eq!(p1["unit"], "kW");
    assert_eq!(p1["quality"], "good");
    assert!(p1.get("quality_reason").is_none(), "空原因码不输出");
    assert_eq!(p1["sampled_at_ms"], 1_700_000_000_123_i64);
    assert!(p1.get("sampled_at_iso").is_none(), "可读 ISO 时间默认关闭");

    // BAD：pointValue 置 null，状态码 0，原因码随质量输出
    let p2 = &points[2];
    assert!(p2["point_value"].is_null());
    assert_eq!(p2["point_status"], 0);
    assert_eq!(p2["quality"], "bad");
    assert_eq!(p2["quality_reason"], "collect_failed:TIMEOUT");
    assert!(
        p2.get("point_name").is_none(),
        "未配置名称时省略，不重复输出 pointId"
    );
    assert!(p2.get("unit").is_none(), "未配置单位时省略，不输出空串");
}

#[test]
fn stamp_gateway_id_rewrites_only_target_field() {
    let src = serde_json::json!({
        "version": 2,
        "msg_type": "point_alarm",
        "gateway_id": "old-gw",
        "event": "trigger"
    });
    let out = stamp_gateway_id(serde_json::to_vec(&src).unwrap(), "webhook-gw");
    let v: serde_json::Value = serde_json::from_slice(&out).expect("合法 JSON");
    assert_eq!(v["gateway_id"], "webhook-gw");
    assert_eq!(v["msg_type"], "point_alarm");
    assert_eq!(v["event"], "trigger");

    // 已是目标标识时原样返回，避免无谓重排
    assert_eq!(stamp_gateway_id(out.clone(), "webhook-gw"), out);
    // 非法 JSON 原样返回
    assert_eq!(
        stamp_gateway_id(b"not-json".to_vec(), "webhook-gw"),
        b"not-json".to_vec()
    );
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
    assert!(r.get("device_name").is_none());
    assert!(r.get("latest").is_none());
    assert!(r.get("sent_at_iso").is_none());
    // 顶层必需字段保留
    assert_eq!(r["version"], 2);
    assert_eq!(r["gateway_id"], "gw_test");
    assert_eq!(r["device_id"], "dev1");
    assert_eq!(r["msg_type"], "data");
    assert_eq!(r["seq"], 1);
    assert!(r["sent_at_ms"].as_i64().is_some());

    let p00 = &r["points"][0];
    assert_eq!(p00["point_id"], "P00");
    assert_eq!(p00["point_value"], 1.0);
    assert_eq!(p00["point_status"], 1);
    assert!(p00.get("point_name").is_none());
    assert!(p00.get("unit").is_none());
    assert!(p00.get("quality").is_none());
    assert!(p00.get("sampled_at_iso").is_none());
    let p = &r["points"][1];
    assert!(p.get("point_name").is_none());
    assert!(p.get("unit").is_none());
    assert!(p.get("quality").is_none());
    assert!(p.get("quality_reason").is_none());
    assert!(p.get("sampled_at_iso").is_none());
    // 测点必需字段保留
    assert_eq!(p["point_id"], "p1");
    assert_eq!(p["point_value"], 1.5);
    assert_eq!(p["point_status"], 1);
    assert_eq!(p["sampled_at_ms"], 1_700_000_000_123_i64);
}

#[test]
fn toggling_single_optional_field_only_affects_that_field() {
    // 可读 ISO 时间默认关闭，显式开启后验证各自独立开关
    let mut meta = meta_with_lookups();
    meta.opt_fields.send_ts = true;
    meta.opt_fields.sample_ts = true;
    meta.opt_fields.unit = false;
    let items = [input("dev1", "p1", 2.0, "good", "")];
    let v = build(&items, &meta);
    let r = &v[0];
    assert!(r.get("device_name").is_some());
    assert!(r.get("latest").is_some());
    assert!(r.get("sent_at_iso").is_some());
    let p = &r["points"][1];
    assert!(p.get("unit").is_none());
    assert_eq!(p["point_name"], "有功功率");
    assert_eq!(p["quality"], "good");
    assert!(p["sampled_at_iso"].is_string());

    // 仅取消 sendTs：只省略 sent_at_iso，sampled_at_iso 仍按自己的开关输出
    let mut meta = meta_with_lookups();
    meta.opt_fields.send_ts = false;
    meta.opt_fields.sample_ts = true;
    let v = build(&items, &meta);
    assert!(v[0].get("sent_at_iso").is_none());
    assert!(v[0]["points"][1]["sampled_at_iso"].is_string());

    // 仅取消 sampleTs：只省略 sampled_at_iso，sent_at_iso 仍输出
    let mut meta = meta_with_lookups();
    meta.opt_fields.send_ts = true;
    meta.opt_fields.sample_ts = false;
    let v = build(&items, &meta);
    assert!(v[0]["sent_at_iso"].is_string());
    assert!(v[0]["points"][0].get("sampled_at_iso").is_none());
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
    assert_eq!(reports[0]["device_id"], "dev1");
    assert_eq!(reports[0]["points"].as_array().unwrap().len(), 3);
    assert_eq!(reports[1]["device_id"], "dev2");
    assert_eq!(reports[1]["points"].as_array().unwrap().len(), 2);
    assert_eq!(reports[0]["seq"], 1);
    assert_eq!(reports[1]["seq"], 2);
    // 未配置设备名时省略，不重复输出 devId；UNCERTAIN 映射为状态 2
    assert!(reports[1].get("device_name").is_none());
    assert_eq!(reports[1]["points"][0]["point_id"], "P00");
    assert_eq!(reports[1]["points"][1]["point_status"], 2);
}

#[test]
fn empty_gateway_id_falls_back_to_default() {
    let meta = PayloadMeta::new("  ", PayloadOptFields::default());
    let items = [input("dev1", "p1", 1.0, "good", "")];
    let v = build(&items, &meta);
    assert_eq!(v[0]["gateway_id"], DEFAULT_GATEWAY_ID);
}

#[test]
fn value_text_is_kept_when_present() {
    let meta = meta_with_lookups();
    let mut item = input("dev1", "p1", 1.0, "good", "");
    item.value_text = Some("运行".into());
    let v = build(&[item], &meta);
    assert_eq!(v[0]["points"][1]["value_text"], "运行");
    assert!(v[0]["points"][1].get("valueText").is_none());
}

#[test]
fn existing_p00_point_is_not_duplicated() {
    let meta = meta_with_lookups();
    let items = [input("dev1", "P00", 0.0, "good", "")];
    let v = build(&items, &meta);
    let points = v[0]["points"].as_array().unwrap();
    assert_eq!(points.len(), 1, "输入已有 P00 时不得再合成一条");
    assert_eq!(points[0]["point_value"], 0.0);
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
    assert_eq!(p00["point_id"], "P00");
    assert_eq!(p00["point_value"], 0.0, "全 Bad 设备 P00 必须为 0（离线）");
    assert_eq!(p00["point_status"], 0, "离线状态码为 0");
    assert_eq!(p00["quality"], "bad");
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
    assert_eq!(p00["point_value"], 1.0, "存疑点说明设备仍在线");
    assert_eq!(p00["point_status"], 2);
    assert_eq!(p00["quality"], "uncertain");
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
    assert_eq!(p00["point_value"], 1.0);
    assert_eq!(p00["point_status"], 1);
    assert_eq!(p00["quality"], "good");
}
