#![no_main]
//! IEC 60870-5-101 FT1.2 帧解析 fuzz：
//! 1. 随机字节解帧 + 解析（不 panic/不死循环）；
//! 2. 随机 control/addr/asdu 构造固定帧与可变帧并解析 round-trip。

use gateway_core::fuzz_api as api;
use gateway_core::south::bus::FrameBuffer;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    // 1) 解帧 + 解析
    let mut fb = FrameBuffer::new();
    fb.push(data);
    for _ in 0..64 {
        match api::iec101_extract_frame(&mut fb, None) {
            Some(frame) => {
                let _ = api::iec101_parse_frame(&frame);
            }
            None => break,
        }
    }
    let _ = api::iec101_parse_frame(data);

    // 2) 自建帧 round-trip
    let control = data.first().copied().unwrap_or(0);
    let addr = data.get(1).copied().unwrap_or(0);
    let fixed = api::iec101_build_fixed(control, addr);
    assert_eq!(api::iec101_parse_frame(&fixed).unwrap(), 1);

    if data.len() > 2 {
        let asdu = &data[2..];
        let asdu = &asdu[..asdu.len().min(253)];
        let variable = api::iec101_build_variable(control, addr, asdu);
        assert!(!variable.is_empty(), "<=253 字节 ASDU 必须可构造");
        assert_eq!(api::iec101_parse_frame(&variable).unwrap(), 2);
    }
    // 超长 ASDU 必须拒绝构造
    let too_long = vec![0u8; 254];
    assert!(api::iec101_build_variable(0, 0, &too_long).is_empty());
});
