#![no_main]
//! CJT188 帧解码 fuzz：
//! 1. 随机/畸形字节走 Vendor7 与 V2004 方言解析（不 panic）；
//! 2. 环形缓冲区解帧（噪声/残帧下不得死循环）；
//! 3. 合法帧 round-trip（按方言校验数据区偏移）。

use gateway_core::fuzz_api as api;
use gateway_core::south::bus::FrameBuffer;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    // 1) 畸形字节：CJT188 地址为 7 字节
    if data.len() > 7 {
        let addr = &data[..7];
        for version in 0..2u8 {
            let _ = api::cjt188_parse_response(&data[7..], addr, version);
        }
    }

    // 2) 解帧：固定上限兜底，防止不消费导致挂死
    let mut fb = FrameBuffer::new();
    fb.push(data);
    for _ in 0..64 {
        if api::cjt188_extract_frame(&mut fb, None).is_none() {
            break;
        }
    }

    // 3) 合法帧 round-trip
    if data.len() >= 7 {
        let addr = &data[..7];
        let ctrl = data[7 % data.len()];
        let payload = &data[7..];
        let payload = &payload[..payload.len().min(0xFF)];
        for version in 0..2u8 {
            let frame = api::cjt188_build_frame(addr, ctrl, payload);
            if frame.is_empty() {
                continue;
            }
            let parsed = api::cjt188_parse_response(&frame, addr, version)
                .expect("自建 CJT188 帧必须可解析");
            let expected: Vec<u8> = if api::cjt188_uses_offset(version) {
                payload.iter().map(|b| b.wrapping_sub(0x33)).collect()
            } else {
                payload.to_vec()
            };
            assert_eq!(parsed, expected, "CJT188 数据区 round-trip 必须一致");
        }
    }
});
