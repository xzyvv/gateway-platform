//! Golden 报文回归（决策表 #10）：请求帧逐字节与 `tests/fixtures/golden/mc/*.hex` 比对。
use super::*;

/// 3E 批量读请求：D100 起读 4 个字（定时器钉死 0x0010，请求子头 0x5000）
#[test]
fn golden_mc_read_request_d100_4words() {
    let dev = parse_address("D100").expect("D100 应可解析");
    let f = build_read_request(&dev, 4, 0x0010, McFrameFormat::E3, 0);
    crate::south::protocol::golden::assert_golden("mc/read_request_d100_4words.hex", &f);
}

/// 4E 批量读请求：D100 起读 4 个字（序列号 0x0001）
#[test]
fn golden_mc_read_request_d100_4words_4e() {
    let dev = parse_address("D100").expect("D100 应可解析");
    let f = build_read_request(&dev, 4, 0x0010, McFrameFormat::E4, 1);
    crate::south::protocol::golden::assert_golden("mc/read_request_d100_4words_4e.hex", &f);
}

/// 1E 批量字读请求：D100 起读 2 个字（对齐官方报文实例）
#[test]
fn golden_mc_read_request_1e_d100_2words() {
    let dev = parse_address("D100").expect("D100 应可解析");
    let f = build_request_1e(FC_BATCH_WORD_READ, &dev, 2, 0x000A, &[]).expect("1E 建帧");
    crate::south::protocol::golden::assert_golden("mc/read_request_1e_d100_2words.hex", &f);
}

/// 1E 批量位读请求：M16 起读 1 位（对齐官方报文实例）
#[test]
fn golden_mc_read_request_1e_m16_1bit() {
    let dev = parse_address("M16").expect("M16 应可解析");
    let f = build_request_1e(FC_BATCH_BIT_READ, &dev, 1, 0x000A, &[]).expect("1E 建帧");
    crate::south::protocol::golden::assert_golden("mc/read_request_1e_m16_1bit.hex", &f);
}

/// 3E 读响应（D100 起 F32 1.5）：响应头 + 结束码 + 数据区逐字节锁定并解码
#[test]
fn golden_mc_read_response_3e_f32_decode() {
    // 固定头 9 字节 + 帧体长度 6（结束码 2 + 数据 4）+ 结束码 0 + F32 1.5 小端
    let frame = vec![
        0xD0, 0x00, 0x00, 0xFF, 0xFF, 0x03, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x3F,
    ];
    crate::south::protocol::golden::assert_golden("mc/read_response_3e_d100_f32.hex", &frame);

    let loaded = crate::south::protocol::golden::load("mc/read_response_3e_d100_f32.hex");
    let body_len = parse_response_header_3e(&loaded[..9], 0).expect("golden 3E 响应头必须合法");
    assert_eq!(body_len, 6);
    let end_code = u16::from_le_bytes([loaded[9], loaded[10]]);
    assert_eq!(end_code, 0);
    let v = decode_words(&loaded[11..11 + 4], PointDataType::F32).expect("F32 解码失败");
    assert!((v - 1.5).abs() < 1e-6, "解码值应为 1.5，实际 {v}");
}
