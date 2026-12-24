#![no_main]
//! IEC 60870-5-104 ASDU / APCI fuzz：
//! 1. 随机 ASDU 走公共 ASDU 解码器（1/2 字节公共地址）；
//! 2. 随机序列号与 ASDU 构造 I-frame（超长 ASDU 必须返回 Err 而非 panic/截断）。

use gateway_core::fuzz_api as api;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    for ca_bytes in [1u8, 2u8] {
        let _ = api::iec104_parse_asdu(data, ca_bytes);
    }
    let seq_send = if data.len() >= 2 {
        u16::from_le_bytes([data[0], data[1]])
    } else {
        0
    };
    let seq_recv = if data.len() >= 4 {
        u16::from_le_bytes([data[2], data[3]])
    } else {
        0
    };
    if let Ok(frame) = api::iec104_build_iframe(seq_send, seq_recv, data) {
        assert_eq!(frame.first().copied(), Some(0x68));
        assert_eq!(frame[1] as usize, data.len() + 4);
        assert_eq!(frame.len(), data.len() + 6);
    }
    // 边界：249 字节 ASDU 必须可构造，250 字节必须拒绝
    let max_ok = vec![0u8; 249];
    assert!(api::iec104_build_iframe(0, 0, &max_ok).is_ok());
    let too_long = vec![0u8; 250];
    assert!(api::iec104_build_iframe(0, 0, &too_long).is_err());
});
