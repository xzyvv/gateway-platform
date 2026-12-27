//! 协议层公共工具：编解码、工具函数、跨协议帧提取
//!
//! 注：共享领域模型 DataPoint 已上提至 `crate::engine::model`（原 model.rs
//! 位于此处导致 north 反向依赖 south）。

// IEC 60870-5 ASDU 共享层：iec104（TCP）与 iec101（串行）复用同一套 ASDU 编解码，
// 两者都关闭时不参与编译，避免无用代码与死代码告警。
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) mod asdu;
pub mod decode;
// DLT645 / CJT188 共享帧层：两者都关闭时不参与编译——这三个函数仅被
// dlt645::frames 与 cjt188::frames 调用，单协议或零协议构建下会成为死代码，
// 在 `-D dead_code` 下直接报错（F1 协议裁剪矩阵）。
pub mod codec;
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
pub mod frame_extract;

/// 判断总线协议名是否属于 Modbus 协议族（**唯一判定口径**）。
///
/// 旧实现在总线自适应超时用 `to_ascii_lowercase().contains("modbus")`，串口
/// 任务与 ASCII 转换又用 `protocol == "modbus"`，两套口径在协议名带后缀时
/// 会产生行为分叉。现统一为忽略大小写的精确匹配，总线层 / 串口任务共用。
pub(crate) fn is_modbus_protocol(protocol: &str) -> bool {
    protocol.eq_ignore_ascii_case("modbus")
}

/// 判断总线是否以 Modbus ASCII 变体运行（需同时满足协议为 Modbus 且变体为 ascii）。
///
/// 变体字符串大小写不敏感，与 `BusConfig` 变体解析口径保持一致。
pub(crate) fn is_modbus_ascii(protocol: &str, variant: Option<&str>) -> bool {
    is_modbus_protocol(protocol) && variant.is_some_and(|v| v.eq_ignore_ascii_case("ascii"))
}

// ===== 逐点串行仪表协议（DLT645 / CJT188）共用 helper =====
//
// 两者同属「68 + 地址 + 控制码 + 长度 + 数据 + 校验和 + 16」仪表帧族，
// 应答控制码偏移、逐点超时预算与批量槽位语义完全一致；集中在此单点维护，
// 避免任一侧修复时另一侧漏改。

#[cfg(any(feature = "dlt645", feature = "cjt188"))]
use std::time::Duration;

#[cfg(any(feature = "dlt645", feature = "cjt188"))]
use crate::config::PointConfig;

#[cfg(any(feature = "dlt645", feature = "cjt188"))]
use crate::south::bus::BusManager;

#[cfg(any(feature = "dlt645", feature = "cjt188"))]
use super::{CollectorError, CollectorResult};

/// 串行仪表应答控制码在响应帧中的固定偏移。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
const METER_RESPONSE_CTRL_OFFSET: usize = 8;

/// 逐点串行读取时单点最坏事务耗时倍数：首试 + 2 次重试。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
const SERIAL_POINT_ATTEMPT_MULTIPLIER: u64 = 3;
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
const SERIAL_BATCH_MIN_TIMEOUT_MS: u64 = 5_000;
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
const SERIAL_BATCH_MAX_TIMEOUT_MS: u64 = 120_000;

/// 校验响应控制码（`response[8]`）是否为预期命令应答码。
///
/// DLT645（68 ADDR(6) 68 CTRL…）与 CJT188（68 ADDR(7) CTRL…）的应答控制码
/// 都位于偏移 [`METER_RESPONSE_CTRL_OFFSET`]，校验口径与错误文案共用本实现。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
pub(crate) fn verify_response_ctrl(
    response: &[u8],
    expected: u8,
    context: &str,
) -> CollectorResult<()> {
    let got = response.get(METER_RESPONSE_CTRL_OFFSET).copied();
    if got != Some(expected) {
        return Err(CollectorError::InvalidFrame(format!(
            "{context}: response ctrl mismatch: expected 0x{expected:02X}, got {}",
            got.map(|v| format!("0x{v:02X}"))
                .unwrap_or_else(|| "missing".to_string())
        )));
    }
    Ok(())
}

/// 校验响应数据区前缀是否回显请求的数据标识（DLT645 DI / CJT188 DI+SER）。
///
/// 两协议原各写一份逐字节比对，文案与越界处理相同，集中维护。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
pub(crate) fn verify_prefix_echo(
    resp_data: &[u8],
    expected_prefix: &[u8],
    context: &str,
) -> CollectorResult<()> {
    if resp_data.len() < expected_prefix.len() {
        return Err(CollectorError::InvalidFrame(format!(
            "{context}: response data too short for DI echo (len={}, expect≥{})",
            resp_data.len(),
            expected_prefix.len()
        )));
    }
    if &resp_data[..expected_prefix.len()] != expected_prefix {
        return Err(CollectorError::InvalidFrame(format!(
            "{context}: DI echo mismatch: expected {:02X?}, got {:02X?}",
            expected_prefix,
            &resp_data[..expected_prefix.len()]
        )));
    }
    Ok(())
}

/// 校验仪表写应答的状态字：0x00 成功，非 0 → 设备明确拒绝（确定未生效，可安全重试）。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
pub(crate) fn verify_meter_write_status(status: u8, context: &str) -> CollectorResult<()> {
    if status != 0x00 {
        return Err(CollectorError::DeviceRejected(format!(
            "{context} write rejected: status=0x{status:02X}"
        )));
    }
    Ok(())
}

/// 仪表写事务：走控制通道、禁止传输层重发，并把传输层失败统一升级为
/// `WriteUncertain`（写帧已下发，无法证明未生效）。
///
/// DLT645 / CJT188 的写路径（写数据 / 写通信地址 / 写密码）原先重复
/// `transaction_no_retry + mark_write_uncertain_counted`，集中于此保证
/// 「不重发 + 结果未知」语义在两侧一致。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
pub(crate) async fn meter_write_transaction(
    bus: &BusManager,
    request: Vec<u8>,
) -> CollectorResult<Vec<u8>> {
    bus.transaction_no_retry(request, None, crate::south::bus::BusPriority::Control)
        .await
        .map_err(|e| crate::south::protocol::mark_write_uncertain_counted(bus, e))
}

/// 逐点串行仪表协议的组级超时预算（按点位数估算）。
///
/// 每点按最坏情况 `io_timeout × 3`（首试 + 2 次重试）计算；下限取
/// `max(reply_deadline, 5s)`，确保组超时不短于单笔应答截止，避免重试成功的
/// 应答在回传途中被上层判超时丢弃；上限 120s。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
pub(crate) fn serial_batch_timeout_budget(bus: &BusManager, n_points: usize) -> Duration {
    let per_point = bus
        .io_timeout()
        .saturating_mul(SERIAL_POINT_ATTEMPT_MULTIPLIER as u32);
    /* reply_deadline 可能因 timeout/retry/delay 配置超过 120s；先钳上限再取 max，
    避免 u64::clamp(min > max) 直接 panic（采集组孵化期崩溃）。 */
    let min_ms = (bus.reply_deadline().as_millis() as u64)
        .clamp(SERIAL_BATCH_MIN_TIMEOUT_MS, SERIAL_BATCH_MAX_TIMEOUT_MS);
    let ms = (per_point.as_millis() as u64)
        .saturating_mul(n_points.max(1) as u64)
        .clamp(min_ms, SERIAL_BATCH_MAX_TIMEOUT_MS);
    Duration::from_millis(ms)
}

/// 逐点串行仪表协议的组级超时预算（考虑点位级 `timeout_ms` 覆盖）。
///
/// 全部点位未配置 `timeout_ms` 时退化为 [`serial_batch_timeout_budget`]；
/// 否则按每个点位的有效超时 × 3 求和，并钳制到与按点数估算相同的区间。
#[cfg(any(feature = "dlt645", feature = "cjt188"))]
pub(crate) fn serial_batch_timeout_budget_for(
    bus: &BusManager,
    points: &[PointConfig],
) -> Duration {
    if points.iter().all(|p| p.timeout_ms.is_none()) {
        return serial_batch_timeout_budget(bus, points.len());
    }
    let bus_ms = bus.io_timeout().as_millis() as u64;
    let sum = points
        .iter()
        .map(|p| {
            p.timeout_ms
                .unwrap_or(bus_ms)
                .saturating_mul(SERIAL_POINT_ATTEMPT_MULTIPLIER)
        })
        .fold(0u64, u64::saturating_add);
    let min_ms = (bus.reply_deadline().as_millis() as u64)
        .clamp(SERIAL_BATCH_MIN_TIMEOUT_MS, SERIAL_BATCH_MAX_TIMEOUT_MS);
    Duration::from_millis(sum.clamp(min_ms, SERIAL_BATCH_MAX_TIMEOUT_MS))
}

#[cfg(test)]
mod tests {
    use super::{is_modbus_ascii, is_modbus_protocol};

    /// 回归：总线层与串口任务对「是否 Modbus / 是否 ASCII 变体」必须使用同一口径。
    #[test]
    fn modbus_capability_predicate_is_shared_and_case_insensitive() {
        assert!(is_modbus_protocol("modbus"));
        assert!(is_modbus_protocol("ModBus"));
        assert!(!is_modbus_protocol("modbus_tcp"));
        assert!(!is_modbus_protocol("dlt645"));

        assert!(is_modbus_ascii("modbus", Some("ascii")));
        assert!(is_modbus_ascii("MODBUS", Some("ASCII")));
        assert!(!is_modbus_ascii("dlt645", Some("ascii")));
        assert!(!is_modbus_ascii("modbus", Some("rtu")));
        assert!(!is_modbus_ascii("modbus", None));
    }

    /// 仪表协议共用：DI 回显前缀匹配 / 过短 / 不匹配。
    #[cfg(any(feature = "dlt645", feature = "cjt188"))]
    #[test]
    fn verify_prefix_echo_checks_length_and_content() {
        use super::verify_prefix_echo;
        assert!(verify_prefix_echo(&[0x01, 0x02, 0x03], &[0x01, 0x02], "t").is_ok());
        assert!(verify_prefix_echo(&[0x01], &[0x01, 0x02], "t").is_err());
        assert!(verify_prefix_echo(&[0x01, 0x09], &[0x01, 0x02], "t").is_err());
    }

    /// 仪表协议共用：写应答状态字 0x00 成功，非 0 为设备明确拒绝。
    #[cfg(any(feature = "dlt645", feature = "cjt188"))]
    #[test]
    fn verify_meter_write_status_maps_nonzero_to_device_rejected() {
        use super::verify_meter_write_status;
        use crate::south::protocol::CollectorError;
        assert!(verify_meter_write_status(0x00, "t").is_ok());
        assert!(matches!(
            verify_meter_write_status(0x01, "t"),
            Err(CollectorError::DeviceRejected(_))
        ));
        // 明确失败可安全重试（不是结果未知）
        let err = verify_meter_write_status(0x02, "t").unwrap_err();
        assert_eq!(
            err.write_outcome(),
            crate::engine::write::WriteOutcome::Failed
        );
    }
}
