#![no_main]
//! BACnet/IP APDU fuzz：ReadProperty / I-Am / COV / SubscribeCOV /
//! ReadPropertyMultiple / WriteProperty 解析路径的畸形输入安全。

use gateway_core::fuzz_api as api;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let invoke = data.get(1).copied().unwrap_or(0);
    let _ = api::bacnet_parse_value_from_apdu(data, invoke);
    let _ = api::bacnet_parse_i_am_apdu(data);
    let _ = api::bacnet_parse_cov_notification_apdu(data);
    let _ = api::bacnet_parse_subscribe_cov_ack(data, invoke);
    let _ = api::bacnet_parse_rpm_ack(data, invoke);
    let _ = api::bacnet_parse_write_property_ack(data, invoke);
    // 常见 invoke id 变体：覆盖不匹配分支
    let _ = api::bacnet_parse_value_from_apdu(data, invoke.wrapping_add(1));
    let _ = api::bacnet_parse_rpm_ack(data, invoke.wrapping_add(1));
});
