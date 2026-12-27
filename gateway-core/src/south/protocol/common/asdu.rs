//! IEC 60870-5 ASDU（应用服务数据单元）共享编解码
//!
//! ASDU 层与具体传输链路无关：IEC 60870-5-104（TCP/APCI）与 IEC 60870-5-101
//! （串行 FT1.2 链路）使用**完全相同**的 ASDU 结构。故把 ASDU 的构造与解析
//! 上提到中立公共模块，供两个协议复用，避免实现分叉后行为不一致。
//!
//! 本模块在 `iec104` 与 `iec101` 两个 feature 至少启用一个时编译
//! （见 `common/mod.rs` 的 cfg 门控），两者都关闭时不参与编译。

use std::collections::HashMap;

use crate::engine::model::Quality;

/// ASDU 类型标识
pub(crate) const TYPE_M_ME_NC_1: u8 = 14; // 短浮点数测量值
pub(crate) const TYPE_M_ME_NA_1: u8 = 9; // 归一化测量值
pub(crate) const TYPE_M_ME_NB_1: u8 = 13; // 标度化测量值
pub(crate) const TYPE_M_SP_NA_1: u8 = 1; // 单点信息
pub(crate) const TYPE_C_IC_NA_1: u8 = 100; // 总召唤命令
/// 对时命令（时钟同步，决策表 #19）——仅 iec104 实现对时下发，iec101 未使用
#[cfg(feature = "iec104")]
pub(crate) const TYPE_C_CS_NA_1: u8 = 103;

/// 控制方向命令类型（决策表 #18）
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const TYPE_C_SC_NA_1: u8 = 45; // 单点命令
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const TYPE_C_DC_NA_1: u8 = 46; // 双点命令
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const TYPE_C_RC_NA_1: u8 = 50; // 调节步命令

/// 带 CP56Time2a 时标的测量/状态类型（决策表 #17：电力 SOE 必需）
pub(crate) const TYPE_M_SP_TB_1: u8 = 30; // 单点信息 + 7 字节时标
pub(crate) const TYPE_M_ME_TD_1: u8 = 32; // 归一化值 + 7 字节时标
pub(crate) const TYPE_M_ME_TE_1: u8 = 33; // 标度化值 + 7 字节时标
pub(crate) const TYPE_M_ME_TF_1: u8 = 34; // 短浮点值 + 7 字节时标

/// 总召唤命令限定词（QOI）：站召唤
pub(crate) const QOI_STATION: u8 = 0x14;

/// 传送原因（COT）：激活终止
pub(crate) const COT_ACTIVATION_TERMINATION: u16 = 10;

/// 传送原因（COT）：激活——iec104 对时/控制命令与 iec101 控制命令使用
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const COT_ACTIVATION: u16 = 6;

/// 传送原因（COT）：激活确认（决策表 #18 控制命令的肯定确认）
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const COT_ACTIVATION_CONFIRMATION: u16 = 7;

/// 传送原因（COT）：未知类型标识 / 未知传送原因 / 未知公共地址 / 未知信息对象地址
///
/// 决策表 #18：控制命令被从站拒绝（否定确认/未知原因）时返回这些 COT。
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const COT_UNKNOWN_TYPE_ID: u16 = 44;
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const COT_UNKNOWN_COT: u16 = 45;
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const COT_UNKNOWN_CA: u16 = 46;
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) const COT_UNKNOWN_IOA: u16 = 47;

/// CP56Time2a 时标长度（字节）
pub(crate) const CP56TIME2A_LEN: usize = 7;

/// 公共地址（CA）字段字节数（决策表 #28）
///
/// IEC 60870-5 的公共地址长度由规约参数协商：`addr_len == 1` 用单字节，
/// 其余（含默认 2）按标准 2 字节处理。
pub(crate) fn ca_len(addr_len: u8) -> usize {
    if addr_len == 1 {
        1
    } else {
        2
    }
}

/// 按 `addr_len` 编码公共地址 CA（小端，低字节在前）。
///
/// 单字节 CA 只取低 8 位；2 字节 CA 按 `u16` 小端输出。
pub(crate) fn encode_ca(asdu_addr: u16, addr_len: u8) -> Vec<u8> {
    if ca_len(addr_len) == 1 {
        vec![(asdu_addr & 0xFF) as u8]
    } else {
        asdu_addr.to_le_bytes().to_vec()
    }
}

/// 构建总召唤 ASDU (Type 100)
///
/// `addr_len` 为公共地址字节数（1 或 2，见 [`ca_len`]）。
pub(crate) fn build_interrogation_asdu(asdu_addr: u16, addr_len: u8) -> Vec<u8> {
    let mut asdu = vec![TYPE_C_IC_NA_1, 0x01, 0x06, 0x00];
    asdu.extend_from_slice(&encode_ca(asdu_addr, addr_len));
    // Bug C6: C_IC_NA_1 的 ASDU 必含 3 字节信息体地址（IOA），站召唤固定为 0。
    // 原实现漏掉 IOA，ASDU 只有 7 字节，真实从站会把 QOI 当作 IOA 首字节而拒收/不响应。
    asdu.extend_from_slice(&[0x00, 0x00, 0x00]); // IOA = 0（站召唤）
    asdu.push(QOI_STATION); // QOI（Qualifier of Interrogation）= 站召唤
    asdu
}

/// CP56Time2a 时标编解码（决策表 #17）
///
/// 7 字节结构（小端）：
/// `[0..2]` 分内毫秒（0..59999，= 秒×1000 + 毫秒）
/// `[2]`    分（低 6 位，bit7 = IV 无效标志）
/// `[3]`    时（低 5 位，bit5/6 = 夏令时标志）
/// `[4]`    日（低 5 位，bit5-7 = 星期）
/// `[5]`    月（低 4 位）
/// `[6]`    年（低 7 位，相对 2000 年）
///
/// 编解码以 UTC 为基准；夏令时位不参与编码（网关统一按 UTC 存储）。
/// 解码对 IV 位采取宽容策略：仍返回时间，避免个别从站置 IV 导致 SOE 时标整体丢失。
///
/// 编码方向仅 iec104 的对时命令使用（iec101 不下发对时命令）。
#[cfg(feature = "iec104")]
pub(crate) fn encode_cp56time2a(dt: &chrono::DateTime<chrono::Utc>) -> [u8; CP56TIME2A_LEN] {
    use chrono::{Datelike, Timelike};
    let ms_in_minute = (dt.second() * 1000 + dt.timestamp_subsec_millis()) as u16;
    let year2 = (dt.year().rem_euclid(100)) as u8;
    [
        (ms_in_minute & 0xFF) as u8,
        (ms_in_minute >> 8) as u8,
        (dt.minute() & 0x3F) as u8,
        (dt.hour() & 0x1F) as u8,
        (dt.day() & 0x1F) as u8,
        (dt.month() & 0x0F) as u8,
        (year2 & 0x7F),
    ]
}

/// 解析 CP56Time2a 时标为 Unix 毫秒；字段越界/非法组合返回 `None`
///
/// 供 time-tagged 测量类型（30/32/33/34）填充 `source_ts` 使用。
pub(crate) fn decode_cp56time2a_millis(bytes: &[u8]) -> Option<u64> {
    if bytes.len() < CP56TIME2A_LEN {
        return None;
    }
    let ms_in_minute = u16::from_le_bytes([bytes[0], bytes[1]]) as u32;
    // 规范：分内毫秒 0..59999（60s × 1000）；超范围视为非法时标
    if ms_in_minute > 59_999 {
        return None;
    }
    let minute = (bytes[2] & 0x3F) as u32;
    let hour = (bytes[3] & 0x1F) as u32;
    let day = (bytes[4] & 0x1F) as u32;
    let month = (bytes[5] & 0x0F) as u32;
    let year = 2000 + (bytes[6] & 0x7F) as i32;
    if minute > 59 || hour > 23 || day == 0 || month == 0 || month > 12 {
        return None;
    }
    let sec = ms_in_minute / 1000;
    let millis = (ms_in_minute % 1000) as i64;
    use chrono::TimeZone;
    let dt = chrono::Utc
        .with_ymd_and_hms(year, month, day, hour, minute, sec)
        .single()?;
    let ts = dt.timestamp_millis() + millis;
    if ts < 0 {
        return None;
    }
    Some(ts as u64)
}

/// B3 修复：解码带时标类型（30/32/33/34）的 CP56Time2a，失败时记录告警再回退。
///
/// 回退值 `0` 是本模块**文档化的"无时标"哨兵**（见 [`parse_asdu_checked`] 文档），
/// 不带时标的类型同样填 0。旧实现直接 `unwrap_or(0)` 会导致：设备确实发了时标、
/// 但字段非法时，SOE 时间被静默丢弃且无任何报警，事后无法排查。此处补一条 warn
/// 保留可观测性，行为语义不变（仍回退为"无时标"，不产生假的 1970 时标）。
fn decode_ts_or_warn(bytes: &[u8], ioa: u32) -> u64 {
    match decode_cp56time2a_millis(bytes) {
        Some(ms) => ms,
        None => {
            tracing::warn!(
                ioa,
                "invalid CP56Time2a timestamp, falling back to no-timestamp"
            );
            0
        }
    }
}

/// 构建对时 ASDU（Type 103，C_CS_NA_1，决策表 #19）
///
/// 结构：类型(1) + VSQ(1) + COT+OA(2，OA=0) + 公共地址(1/2) + IOA(3) + CP56Time2a(7)。
/// 注：传送原因字段的第二字节即源发地址（OA），不额外占位。
///
/// 仅 iec104 下发对时命令，iec101 链路未实现该命令。
#[cfg(feature = "iec104")]
pub(crate) fn build_clock_sync_asdu(
    asdu_addr: u16,
    addr_len: u8,
    dt: &chrono::DateTime<chrono::Utc>,
) -> Vec<u8> {
    let mut asdu = vec![TYPE_C_CS_NA_1, 0x01];
    asdu.extend_from_slice(&COT_ACTIVATION.to_le_bytes()); // [COT=6, OA=0]
    asdu.extend_from_slice(&encode_ca(asdu_addr, addr_len)); // 公共地址（1/2 字节）
    asdu.extend_from_slice(&[0x00, 0x00, 0x00]); // IOA = 0（时钟同步）
    asdu.extend_from_slice(&encode_cp56time2a(dt));
    asdu
}

/// 构建控制方向命令 ASDU（决策表 #18）
///
/// 结构：类型(1) + VSQ(1) + COT+OA(2，COT=激活/OA=0) + 公共地址(1/2) + IOA(3) + 命令值(1)。
/// `obj` 为单点/双点/调节步命令对象字节（含执行位），由 [`encode_command_object`] 生成。
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) fn build_command_asdu(
    type_id: u8,
    asdu_addr: u16,
    addr_len: u8,
    ioa: u32,
    obj: u8,
) -> Vec<u8> {
    let mut asdu = vec![type_id, 0x01];
    asdu.extend_from_slice(&COT_ACTIVATION.to_le_bytes()); // [COT=6, OA=0]
    asdu.extend_from_slice(&encode_ca(asdu_addr, addr_len)); // 公共地址（1/2 字节）
    asdu.extend_from_slice(&ioa.to_le_bytes()[..3]); // IOA（低 3 字节）
    asdu.push(obj);
    asdu
}

/// 编码控制命令对象字节（决策表 #18）
///
/// 三型命令对象均为 1 字节，bit7 = S/E（0=选择 / 1=执行，本实现统一置执行）：
/// - 单点 SCO：bit0 = 状态（0=分 / 1=合）
/// - 双点 DCO：bit0-1 = DCS（1=分 / 2=合）
/// - 调节步 RCO：bit0-1 = RCS（1=降 / 2=升）
///
/// `value` 语义：`0` → 分/降（DCS/RCS=1），非 `0` → 合/升（=2）。
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) fn encode_command_object(type_id: u8, value: f64) -> u8 {
    const SE_EXECUTE: u8 = 0x80;
    match type_id {
        TYPE_C_SC_NA_1 => {
            if value != 0.0 {
                SE_EXECUTE | 0x01
            } else {
                SE_EXECUTE
            }
        }
        TYPE_C_DC_NA_1 | TYPE_C_RC_NA_1 => SE_EXECUTE | if value <= 0.0 { 0x01 } else { 0x02 },
        _ => SE_EXECUTE,
    }
}

/// 是否为控制方向命令类型（45/46/50，决策表 #18）
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) fn is_command_type(type_id: u8) -> bool {
    matches!(type_id, TYPE_C_SC_NA_1 | TYPE_C_DC_NA_1 | TYPE_C_RC_NA_1)
}

/// 由点位功能码映射控制命令类型（决策表 #18）
///
/// 46 → 双点命令（C_DC_NA_1）；50 → 调节步命令（C_RC_NA_1）；
/// 其余（含 45 单点命令与未指定）→ 单点命令（C_SC_NA_1）。
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) fn command_type_of(function_code: Option<u8>) -> u8 {
    match function_code {
        Some(46) => TYPE_C_DC_NA_1,
        Some(50) => TYPE_C_RC_NA_1,
        _ => TYPE_C_SC_NA_1,
    }
}

/// 解析控制命令确认报文，返回 `(类型标识, IOA, COT, 是否否定确认)`
///
/// 从站对命令的肯定确认为 COT=激活确认(7)/激活终止(10)；否定/未知原因为
/// COT=未知类型(44)/未知传送原因(45)/未知公共地址(46)/未知信息对象地址(47)，
/// 或 COT 低字节 bit6（P/N 位）置 1 表示否定确认（例如 `0x47` = 否定激活确认）。
/// 非命令类型或长度不足返回 `None`。
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) fn parse_command_confirmation(
    asdu: &[u8],
    addr_len: u8,
) -> Option<(u8, u32, u16, bool)> {
    // 头部：类型(1) + VSQ(1) + COT(1) + OA(1) = 4 字节，其后为 CA(1/2) + IOA(3) + 命令值(1)
    let ioa_start = 4 + ca_len(addr_len);
    if asdu.len() < ioa_start + 4 {
        return None;
    }
    let type_id = asdu[0];
    if !is_command_type(type_id) {
        return None;
    }
    let cot = asdu_cot(asdu)?;
    let negative = asdu_cot_negative(asdu);
    let ioa = u32::from_le_bytes([asdu[ioa_start], asdu[ioa_start + 1], asdu[ioa_start + 2], 0]);
    Some((type_id, ioa, cot, negative))
}

/// 将控制命令确认的 COT 映射为统一写结果（IEC101 / IEC104 共用）。
///
/// 决策表 #18：肯定确认（激活确认/激活终止且非否定）→ `Ok`；
/// 否定/未知原因 → 明确失败（`DeviceRejected` / `Unsupported` / `InvalidConfig`），
/// 调用方据此可安全重试。两协议原先各维护一份映射，集中于此避免一边修复另一边漏改。
#[cfg(any(feature = "iec104", feature = "iec101"))]
pub(crate) fn map_command_confirmation(
    cot: u16,
    negative: bool,
    ioa: u32,
) -> crate::south::protocol::CollectorResult<()> {
    use crate::south::protocol::CollectorError;
    match cot {
        COT_ACTIVATION_CONFIRMATION | COT_ACTIVATION_TERMINATION if !negative => Ok(()),
        COT_ACTIVATION_CONFIRMATION | COT_ACTIVATION_TERMINATION => {
            Err(CollectorError::DeviceRejected(format!(
                "command rejected by device (negative confirmation, COT={cot})"
            )))
        }
        COT_UNKNOWN_TYPE_ID => Err(CollectorError::Unsupported(
            "device does not support this command type".into(),
        )),
        COT_UNKNOWN_IOA => Err(CollectorError::InvalidConfig(format!(
            "IOA {ioa} not known by device"
        ))),
        // 设备明确回了否定原因 → 命令确定未执行（明确失败，可安全重试）。
        COT_UNKNOWN_COT => Err(CollectorError::DeviceRejected(
            "device reports unknown cause of transmission".into(),
        )),
        COT_UNKNOWN_CA => Err(CollectorError::InvalidConfig(
            "device reports unknown common address".into(),
        )),
        other if negative => Err(CollectorError::DeviceRejected(format!(
            "command rejected by device (negative confirmation, COT={other})"
        ))),
        other => Err(CollectorError::DeviceRejected(format!(
            "command rejected by device, COT={other}"
        ))),
    }
}

/// 解析归一化值 (-1..1) 为 f64
pub(crate) fn parse_normalized(bytes: &[u8]) -> f64 {
    let raw = i16::from_le_bytes([bytes[0], bytes[1]]);
    raw as f64 / 32768.0
}

/// 解析标度化值
pub(crate) fn parse_scaled(bytes: &[u8]) -> f64 {
    i16::from_le_bytes([bytes[0], bytes[1]]) as f64
}

/// 解析 IEEE 754 短浮点
pub(crate) fn parse_float(bytes: &[u8]) -> f64 {
    f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as f64
}

/// 质量描述符位定义（QDS/SIQ/DIQ 共用的高 4 位）。
pub(crate) const QDS_BL: u8 = 0x10;
pub(crate) const QDS_SB: u8 = 0x20;
pub(crate) const QDS_NT: u8 = 0x40;
pub(crate) const QDS_IV: u8 = 0x80;

/// 解析 IEC 质量描述符字节为 (Quality, 稳定原因串)。
///
/// - IV（invalid）→ Bad；
/// - NT（not topical）/ SB（substituted）/ BL（blocked）任一置位 → Uncertain；
/// - 其余 → Good。
///
/// 低 4 位（测量值 QDS 保留位 / 单点 SPI 位）不参与质量判级。
pub(crate) fn quality_from_descriptor(byte: u8) -> (Quality, String) {
    let mut flags: Vec<&'static str> = Vec::new();
    if byte & QDS_IV != 0 {
        flags.push("IV");
    }
    if byte & QDS_NT != 0 {
        flags.push("NT");
    }
    if byte & QDS_SB != 0 {
        flags.push("SB");
    }
    if byte & QDS_BL != 0 {
        flags.push("BL");
    }
    if flags.is_empty() {
        (Quality::Good, String::new())
    } else {
        let quality = if byte & QDS_IV != 0 {
            Quality::Bad
        } else {
            Quality::Uncertain
        };
        (quality, format!("iec_quality:{}", flags.join("+")))
    }
}

/// IOA 快照表：信息体地址 -> `(value, quality, source_ts_millis, quality_reason)`。
/// `source_ts_millis` 仅对带 CP56Time2a 时标的类型（30/32/33/34）非 0，其余填 0。
/// `quality_reason` 保存质量描述符置位原因（Good 为空）。
/// （iec101/iec104 的总召唤快照与本解析函数共用此一类型别名）
pub(crate) type IoaDataMap = HashMap<u32, (f64, Quality, u64, String)>;

/// ASDU 解码结果（IEC-R6/R7：让调用方能区分「没收到」与「收到了但解不了」）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AsduDecode {
    /// 全部信息体解析成功
    Decoded,
    /// 合法但无信息体（如对象数为 0）
    Empty,
    /// 不支持的类型标识
    Unsupported(u8),
    /// 报文在信息体中途被截断（含公共地址字段不足）
    Truncated(u8),
}

/// 解析 ASDU 并返回解码结果，供需要「如实上报解码失败」的链路层使用
///
/// data_map 值为 `(value, quality, source_ts_millis, quality_reason)`；`source_ts_millis`
/// 仅对带 CP56Time2a 时标的类型（30/32/33/34）非 0，其余类型填 0（表示无时标）；
/// `quality_reason` 保存质量描述符置位原因（Good 为空串）。
///
/// `addr_len` 为公共地址（CA）字节数（1 或 2，见 [`ca_len`]）；信息体地址（IOA）
/// 恒为 3 字节，不受其影响。
///
/// 已解析出的信息体即使后续截断也会写入 `data_map`；调用方可通过返回值区分：
/// - [`AsduDecode::Unsupported`] / [`AsduDecode::Truncated`]：报文质量有问题；
/// - [`AsduDecode::Empty`]：合法控制类/空报文，不算失败。
pub(crate) fn parse_asdu_checked(
    asdu: &[u8],
    data_map: &mut IoaDataMap,
    addr_len: u8,
) -> AsduDecode {
    let header_len = 4 + ca_len(addr_len);
    let type_id = asdu.first().copied().unwrap_or(0);
    if asdu.len() < header_len {
        return AsduDecode::Truncated(type_id);
    }
    let vsq = asdu[1];
    let num_objects = vsq & 0x7F;
    if num_objects == 0 {
        return AsduDecode::Empty;
    }
    // SQ 位（bit7）=1 时，只有第一个信息体包含 IOA（3 字节），
    // 后续信息体的 IOA 递增 1 且不带 IOA 字段。
    let sq = (vsq & 0x80) != 0;
    let _cot = u16::from_le_bytes([asdu[2], asdu[3]]);

    let mut pos = header_len;
    let mut current_ioa: Option<u32> = None;
    let mut decoded = 0usize;
    for _ in 0..num_objects {
        if sq {
            if current_ioa.is_none() {
                if pos + 3 > asdu.len() {
                    break;
                }
                current_ioa = Some(u32::from_le_bytes([
                    asdu[pos],
                    asdu[pos + 1],
                    asdu[pos + 2],
                    0,
                ]));
                pos += 3;
            } else {
                // A7 修复：旧实现 `current_ioa.map_or(1, |x| x + 1)` 在循环不变式被破坏时
                // （本轮 IOA 截断但 current_ioa 仍为 None）会把 IOA 强设为 1，后续所有对象
                // **错位映射到 IOA 1**——整批数据被错误归位，现场表现为"所有点值相同"。
                // SQ=1 路径下 current_ioa 必为 Some（首轮 IOA 截断已在 if 分支 break），
                // 理论不可达 None；此处防御性处理：None 时直接 break 放弃剩余对象，绝不静默错位。
                match current_ioa {
                    Some(x) => current_ioa = Some(x + 1),
                    None => break,
                }
            }
        } else {
            if pos + 3 > asdu.len() {
                break;
            }
            current_ioa = Some(u32::from_le_bytes([
                asdu[pos],
                asdu[pos + 1],
                asdu[pos + 2],
                0,
            ]));
            pos += 3;
        }
        let ioa = match current_ioa {
            Some(v) => v,
            None => break,
        };

        let obj_len = match type_id {
            TYPE_M_ME_NC_1 => {
                if pos + 5 > asdu.len() {
                    break;
                }
                let v = parse_float(&asdu[pos..pos + 4]);
                let (q, reason) = quality_from_descriptor(asdu[pos + 4]);
                data_map.insert(ioa, (v, q, 0, reason));
                5
            }
            TYPE_M_ME_NA_1 => {
                if pos + 3 > asdu.len() {
                    break;
                }
                let v = parse_normalized(&asdu[pos..pos + 2]);
                let (q, reason) = quality_from_descriptor(asdu[pos + 2]);
                data_map.insert(ioa, (v, q, 0, reason));
                3
            }
            TYPE_M_ME_NB_1 => {
                if pos + 3 > asdu.len() {
                    break;
                }
                let v = parse_scaled(&asdu[pos..pos + 2]);
                let (q, reason) = quality_from_descriptor(asdu[pos + 2]);
                data_map.insert(ioa, (v, q, 0, reason));
                3
            }
            TYPE_M_SP_NA_1 => {
                if pos + 1 > asdu.len() {
                    break;
                }
                let v = (asdu[pos] & 0x01) as f64;
                let (q, reason) = quality_from_descriptor(asdu[pos]);
                data_map.insert(ioa, (v, q, 0, reason));
                1
            }
            // 带 CP56Time2a 时标的类型（决策表 #17）：值 + 时标，时标写入 source_ts
            TYPE_M_ME_TF_1 => {
                if pos + 12 > asdu.len() {
                    break;
                }
                let v = parse_float(&asdu[pos..pos + 4]);
                let (q, reason) = quality_from_descriptor(asdu[pos + 4]);
                let ts = decode_ts_or_warn(&asdu[pos + 5..pos + 12], ioa);
                data_map.insert(ioa, (v, q, ts, reason));
                12
            }
            TYPE_M_ME_TD_1 => {
                if pos + 10 > asdu.len() {
                    break;
                }
                let v = parse_normalized(&asdu[pos..pos + 2]);
                let (q, reason) = quality_from_descriptor(asdu[pos + 2]);
                let ts = decode_ts_or_warn(&asdu[pos + 3..pos + 10], ioa);
                data_map.insert(ioa, (v, q, ts, reason));
                10
            }
            TYPE_M_ME_TE_1 => {
                if pos + 10 > asdu.len() {
                    break;
                }
                let v = parse_scaled(&asdu[pos..pos + 2]);
                let (q, reason) = quality_from_descriptor(asdu[pos + 2]);
                let ts = decode_ts_or_warn(&asdu[pos + 3..pos + 10], ioa);
                data_map.insert(ioa, (v, q, ts, reason));
                10
            }
            TYPE_M_SP_TB_1 => {
                if pos + 8 > asdu.len() {
                    break;
                }
                let v = (asdu[pos] & 0x01) as f64;
                // 单点带时标：按 SIQ 的 IV/NT/SB/BL 组合判定
                let (q, reason) = quality_from_descriptor(asdu[pos]);
                let ts = decode_ts_or_warn(&asdu[pos + 1..pos + 8], ioa);
                data_map.insert(ioa, (v, q, ts, reason));
                8
            }
            _ => return AsduDecode::Unsupported(type_id),
        };
        pos += obj_len;
        decoded += 1;
    }
    if decoded < num_objects as usize {
        AsduDecode::Truncated(type_id)
    } else {
        AsduDecode::Decoded
    }
}

/// 读取 ASDU 的传送原因（COT，低 6 位，低字节在前）
pub(crate) fn asdu_cot(asdu: &[u8]) -> Option<u16> {
    if asdu.len() < 4 {
        return None;
    }
    Some(u16::from_le_bytes([asdu[2], asdu[3]]) & 0x3F)
}

/// COT 低字节 bit6 为 P/N 位：`true` 表示否定确认（Negative）。
pub(crate) fn asdu_cot_negative(asdu: &[u8]) -> bool {
    asdu.get(2).is_some_and(|b| b & 0x40 != 0)
}

/// 读取 ASDU 的公共地址（CA，按 `addr_len` 解 1/2 字节，小端）
///
/// 返回 `None` 表示 ASDU 头部不足（公共地址字段被截断）——调用方应视为解码失败，
/// 而不是默认为本站数据。
///
/// 门控说明：调用方只有 IEC101（`iec101`），本模块却同时被 IEC104 引入；
/// 仅开 IEC104 的构建（如 `sku-standard`）下本函数没有调用方，
/// 按调用方 feature 门控，避免 CI dead_code 门禁报错。
#[cfg(feature = "iec101")]
pub(crate) fn asdu_common_addr(asdu: &[u8], addr_len: u8) -> Option<u16> {
    let ca = ca_len(addr_len);
    if asdu.len() < 4 + ca {
        return None;
    }
    Some(if ca == 1 {
        asdu[4] as u16
    } else {
        u16::from_le_bytes([asdu[4], asdu[5]])
    })
}

/// 判断 ASDU 是否为总召唤激活终止报文（类型 100 且 COT=激活终止）
///
/// IEC101 主站在轮询二级数据时据此判定本次总召唤数据已全部收齐。
pub(crate) fn is_interrogation_termination(asdu: &[u8]) -> bool {
    matches!(asdu.first().copied(), Some(TYPE_C_IC_NA_1))
        && asdu_cot(asdu) == Some(COT_ACTIVATION_TERMINATION)
        && !asdu_cot_negative(asdu)
}

#[cfg(all(test, any(feature = "iec104", feature = "iec101")))]
mod command_confirmation_tests {
    use super::map_command_confirmation;
    use crate::south::protocol::CollectorError;

    /// 肯定确认（激活确认 / 激活终止，且非否定）→ Ok。
    #[test]
    fn positive_confirmation_maps_to_ok() {
        assert!(map_command_confirmation(super::COT_ACTIVATION_CONFIRMATION, false, 100).is_ok());
        assert!(map_command_confirmation(super::COT_ACTIVATION_TERMINATION, false, 100).is_ok());
    }

    /// 否定确认 / 未知原因必须映射为明确失败（可安全重试），不得误判为结果未知。
    #[test]
    fn negative_and_unknown_reasons_map_to_definite_failure() {
        assert!(matches!(
            map_command_confirmation(super::COT_ACTIVATION_CONFIRMATION, true, 100),
            Err(CollectorError::DeviceRejected(_))
        ));
        assert!(matches!(
            map_command_confirmation(super::COT_ACTIVATION_TERMINATION, true, 100),
            Err(CollectorError::DeviceRejected(_))
        ));
        assert!(matches!(
            map_command_confirmation(super::COT_UNKNOWN_TYPE_ID, false, 100),
            Err(CollectorError::Unsupported(_))
        ));
        assert!(matches!(
            map_command_confirmation(super::COT_UNKNOWN_IOA, false, 100),
            Err(CollectorError::InvalidConfig(_))
        ));
        assert!(matches!(
            map_command_confirmation(super::COT_UNKNOWN_COT, false, 100),
            Err(CollectorError::DeviceRejected(_))
        ));
        assert!(matches!(
            map_command_confirmation(super::COT_UNKNOWN_CA, false, 100),
            Err(CollectorError::InvalidConfig(_))
        ));
        // 其余未知 COT（肯定/否定）均按设备拒绝处理
        assert!(matches!(
            map_command_confirmation(3, false, 100),
            Err(CollectorError::DeviceRejected(_))
        ));
        assert!(matches!(
            map_command_confirmation(3, true, 100),
            Err(CollectorError::DeviceRejected(_))
        ));
    }
}
