//! 字段级配置校验器。
//!
//! 这些函数签名统一为 `fn(T) -> Result<(), ValidationError>`，由各配置结构体
//! 通过 `#[validate(custom(...))]` 直接引用；`validate_tcp_addr` 额外承担
//! 「端点格式」这一类无法用单一长度/范围表达的规则。

use validator::ValidationError;

use crate::domain::{protocol_error_message, VALID_PROTOCOLS};

/// 合法波特率白名单（覆盖工业常用值）
const VALID_BAUD_RATES: &[u32] = &[
    1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800,
];

/// 校验 topic 不含非法字符
///
/// r25-VLD1（修复）：拒绝 MQTT 通配符与系统保留前缀。
///
/// 旧实现只排除空格 / NUL / `\r` / `\n`，但 MQTT publish topic 还有三类
/// 隐性非法用法会被静默放行：
///   - `+`：单级通配符，仅订阅侧有效；publish 写入 broker 字面后下游
///     订阅者按通配符匹配，导致报警主题被串订阅、报警漏触发或误触发。
///   - `#`：多级通配符，同上问题。
///   - `$` 开头：MQTT broker 系统保留前缀（$SYS/），broker 多半静默丢弃，
///     "发送成功但云端无数据"的根因之一。
///
/// 校验时机：配置加载阶段（fail-fast），运维错误立即可见而非运行期踩坑。
fn is_valid_mqtt_topic(topic: &str) -> bool {
    if topic.is_empty() || topic.len() > 65535 {
        return false;
    }
    // MQTT 规范禁止 topic 含空格与所有 ASCII 控制字符（\t、\x01-\x1F、\x7F 等）。
    if topic.chars().any(|c| c == ' ' || c.is_control()) {
        return false;
    }
    // 通配符禁止：subscribe-only 字面不应出现在 publish topic。
    if topic.contains('+') || topic.contains('#') {
        return false;
    }
    // broker 系统保留前缀：$SYS/ 等。允许内部"$"作为普通字符（非首位）。
    if topic.starts_with('$') {
        return false;
    }
    true
}

/// 校验函数（validator 0.18 要求 fn(T) -> Result<(), ValidationError>）
pub(crate) fn validate_baud_rate(baud: u32) -> Result<(), ValidationError> {
    if VALID_BAUD_RATES.contains(&baud) {
        Ok(())
    } else {
        Err(ValidationError::new("invalid_baud_rate"))
    }
}

pub(crate) fn validate_mqtt_topic(topic: &str) -> Result<(), ValidationError> {
    if is_valid_mqtt_topic(topic) {
        Ok(())
    } else {
        Err(ValidationError::new("invalid_mqtt_topic"))
    }
}

/// ROI-23 / I-49：上行 QoS 固定为 1。
///
/// 发布的确认链路（PubAck FIFO 槽位、ack 超时重发、outbox 续传）全部建立在
/// QoS1 语义上；QoS0 无确认、QoS2 走 PubRec/PubRel/PubComp，均与现有机型不兼容。
/// 因此 0/2 不是「暂不支持」而是**配置契约不允许**——在校验阶段直接拒绝，
/// 避免现场配了 0/2 却按 1 发布、日志里还看不出来。
pub(crate) fn validate_qos(qos: u8) -> Result<(), ValidationError> {
    if qos == 1 {
        Ok(())
    } else {
        Err(ValidationError::new("invalid_qos"))
    }
}

pub(crate) fn validate_non_zero_interval(interval: u64) -> Result<(), ValidationError> {
    if interval >= 1 {
        Ok(())
    } else {
        Err(ValidationError::new("interval_must_be_positive"))
    }
}

/// ROI-11：点位级读超时范围校验（validator 对 `Option` 仅在 `Some` 时调用）。
///
/// `0` 等价于「发出即超时」，所有点位都会被判离线；超过 10 分钟的超时则通常意味着
/// 配置贴错单位（秒/毫秒混淆）。两种情况都在加载/保存时 fail-fast。
pub(crate) fn validate_optional_point_timeout(ms: u64) -> Result<(), ValidationError> {
    if !(1..=600_000).contains(&ms) {
        let mut err = ValidationError::new("timeout_ms_out_of_range");
        err.message = Some("timeout_ms 必须在 1~600000 毫秒之间".into());
        Err(err)
    } else {
        Ok(())
    }
}

/// Bug 228: 显式配置 `scale = 0` 的 fail-fast 校验。
///
/// 读路径 `convert_value` 为 `raw * scale + offset`，scale=0 时结果恒等于 `offset`——
/// 采集明明成功、质量 Good，上报值却被静默拉平；而写路径 `reverse_convert`
/// 又把 0 当作"不做缩放"直接透传，同一份配置读写两套语义、破坏互逆。
/// serde 缺省已是 1.0，故显式 0（以及非有限值）一律视为配置错误。
pub(crate) fn validate_scale(scale: f64) -> Result<(), ValidationError> {
    if scale == 0.0 {
        let mut err = ValidationError::new("scale_must_not_be_zero");
        err.message = Some(
            "scale 不能为 0：会使采集值恒等于 offset（如需 1:1 透传请省略该字段或设为 1.0）".into(),
        );
        Err(err)
    } else if !scale.is_finite() {
        Err(ValidationError::new("scale_must_be_finite"))
    } else {
        Ok(())
    }
}

/// 校验 CT/PT 变比：必须为有限正数。
///
/// 变比是纯倍率，`0` 会把一次侧值乘成 0（采集成功但上报恒 0），负数会反号，
/// NaN/Inf 会污染后续聚合与上送报文——这些都不可能是现场真实变比，
/// 一律在配置加载/保存时 fail-fast。无需变比请留空（None），不要填 0。
pub(crate) fn validate_ratio(ratio: f64) -> Result<(), ValidationError> {
    if !ratio.is_finite() {
        return Err(ValidationError::new("ratio_must_be_finite"));
    }
    if ratio <= 0.0 {
        let mut err = ValidationError::new("ratio_must_be_positive");
        err.message = Some(
            "CT/PT 变比必须大于 0（如 150/5 填 30、10000/100 填 100；无需变比请留空，不要填 0）"
                .into(),
        );
        return Err(err);
    }
    Ok(())
}

/// 校验重连退避抖动比例：必须为有限值且在 0.0~1.0。
///
/// 原字段无任何校验：极端值（如 `1e300`）会让 `delay_secs` 溢出为 `inf`，
/// 再传给 `Duration::from_secs_f64` 直接 panic（重连任务反复崩溃后进入退避）；
/// 负数则会让延迟下界反复触发 1s 兜底，抖动失去意义。
pub(crate) fn validate_jitter_ratio(ratio: f64) -> Result<(), ValidationError> {
    if !ratio.is_finite() {
        return Err(ValidationError::new("jitter_ratio_must_be_finite"));
    }
    if !(0.0..=1.0).contains(&ratio) {
        let mut err = ValidationError::new("jitter_ratio_out_of_range");
        err.message = Some("reconnect.jitter_ratio 必须在 0.0~1.0（0 表示无抖动）".into());
        return Err(err);
    }
    Ok(())
}

/// 合法字节序（短四字码 + 历史长写法，单一事实来源）。
///
/// 短四字码按 Modbus 约定大写；长写法（`big-endian` 等）是模板字段的历史取值，
/// 两者都由 [`crate::config::PointConfig::byte_order_enum`] 解析，必须与本表同步。
/// Web 端经 `GET /api/point-fields` 下发本表，前端不再自维护一份取值集。
pub const VALID_BYTE_ORDERS: &[&str] = &[
    "big-endian",
    "little-endian",
    "big-endian-byte-swapped",
    "little-endian-byte-swapped",
    "ABCD",
    "BADC",
    "CDAB",
    "DCBA",
];

/// 统一数值解码的**规范**类型名（不含 `float` / `uint16` 这类别名）。
///
/// 必须与 [`super::super::point::parse_data_type`] 接受的全部别名一一对应；
/// Web 端经 `GET /api/point-fields` 下发，前端下拉不再自维护一份清单。
pub const DATA_TYPE_NAMES: &[&str] = &["u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64"];

/// 校验字节序字段：先精确匹配（ABCD 等大写四字码），再忽略大小写匹配（兼容长写法）。
pub(crate) fn validate_byte_order(b: &str) -> Result<(), ValidationError> {
    if VALID_BYTE_ORDERS.contains(&b)
        || VALID_BYTE_ORDERS.contains(&b.to_ascii_lowercase().as_str())
    {
        Ok(())
    } else {
        let mut err = ValidationError::new("invalid_byte_order");
        err.message = Some(
            format!(
                "invalid byte_order '{}', must be one of {:?}",
                b, VALID_BYTE_ORDERS
            )
            .into(),
        );
        Err(err)
    }
}

/// 校验网络类协议的目标地址格式 `host:port`，允许尾部携带协议私有查询串。
///
/// 该字段直接交给 TCP/UDP 连接器解析，格式错误（缺端口、端口非数字）只会在建连时
/// 表现为「连不上」，与设备离线无法区分，故在配置阶段 fail-fast。
///
/// 部分协议在端点之后追加查询串表达协议参数：
/// - S7comm：`host:102?rack=0&slot=2`
///
/// 因此先剥离 `?` 之后的查询串；若剩下一段不含 `:`，按「纯 `key=value` 参数串」放行，
/// 否则按 `host:port` 校验。
pub(crate) fn validate_tcp_addr(addr: &str) -> Result<(), ValidationError> {
    let trimmed = addr.trim();
    let (endpoint, query) = match trimmed.split_once('?') {
        Some((e, q)) => (e, q),
        None => (trimmed, ""),
    };
    // 部分协议端点可能仅为 key=value 参数串（没有 host:port）。
    if !endpoint.contains(':') && query.is_empty() && is_key_value_pairs(endpoint) {
        return Ok(());
    }
    let (host, port) = match endpoint.rsplit_once(':') {
        Some(parts) => parts,
        None => {
            let mut err = ValidationError::new("invalid_tcp_addr");
            err.message = Some(format!("tcp_addr '{}' 缺少端口，应为 host:port", addr).into());
            return Err(err);
        }
    };
    let port_ok = port.parse::<u16>().map(|p| p != 0).unwrap_or(false);
    if endpoint
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        let mut err = ValidationError::new("invalid_tcp_addr");
        err.message =
            Some(format!("tcp_addr '{}' 不能包含空白或控制字符，应为 host:port", addr).into());
        return Err(err);
    }
    if host.trim().is_empty() || !port_ok {
        let mut err = ValidationError::new("invalid_tcp_addr");
        err.message =
            Some(format!("tcp_addr '{}' 非法，应为 host:port（端口 1~65535）", addr).into());
        return Err(err);
    }
    Ok(())
}

/// 判断整串是否为 `key=value(&key=value)*` 形式（BACnet MSTP 主站参数）。
fn is_key_value_pairs(s: &str) -> bool {
    let s = s.trim();
    !s.is_empty()
        && s.split('&').all(|seg| {
            seg.split_once('=')
                .map(|(k, v)| !k.trim().is_empty() && !v.trim().is_empty())
                .unwrap_or(false)
        })
}

pub(crate) fn validate_parity(parity: &str) -> Result<(), ValidationError> {
    match parity {
        "none" | "even" | "odd" => Ok(()),
        _ => Err(ValidationError::new("invalid_parity")),
    }
}

pub(crate) fn validate_data_bits(data_bits: u8) -> Result<(), ValidationError> {
    match data_bits {
        5..=8 => Ok(()),
        _ => Err(ValidationError::new("invalid_data_bits")),
    }
}

pub(crate) fn validate_stop_bits(stop_bits: u8) -> Result<(), ValidationError> {
    match stop_bits {
        1 | 2 => Ok(()),
        _ => Err(ValidationError::new("invalid_stop_bits")),
    }
}

pub(crate) fn validate_modbus_mode(mode: &str) -> Result<(), ValidationError> {
    match mode {
        "rtu" | "ascii" => Ok(()),
        _ => Err(ValidationError::new("invalid_modbus_mode")),
    }
}

pub(crate) fn validate_dlt645_version(version: &str) -> Result<(), ValidationError> {
    // 与 `Dlt645Version::from_config` 的可识别取值保持一致（1997 厂家子变体）
    match version {
        "1997"
        | "1997-addr-be-plain"
        | "1997-addr-le-plain"
        | "1997-addr-be-cipher"
        | "1997-addr-le-cipher"
        | "2007" => Ok(()),
        _ => Err(ValidationError::new("invalid_dlt645_version")),
    }
}

/// OPC UA Client 认证方式：anonymous（默认）/ username / certificate。
pub(crate) fn validate_opcua_auth(auth: &str) -> Result<(), ValidationError> {
    match auth.to_ascii_lowercase().as_str() {
        "anonymous" | "username" | "certificate" => Ok(()),
        _ => {
            let mut err = ValidationError::new("invalid_opcua_auth");
            err.message = Some(
                format!(
                    "invalid opcua auth '{}', must be one of [anonymous, username, certificate]",
                    auth
                )
                .into(),
            );
            Err(err)
        }
    }
}

/// OPC UA Client 安全策略：none（默认）/ basic256sha256。
pub(crate) fn validate_opcua_security_policy(policy: &str) -> Result<(), ValidationError> {
    match policy.to_ascii_lowercase().as_str() {
        "none" | "basic256sha256" => Ok(()),
        _ => {
            let mut err = ValidationError::new("invalid_opcua_security_policy");
            err.message = Some(
                format!(
                    "invalid opcua security_policy '{}', must be one of [none, basic256sha256]",
                    policy
                )
                .into(),
            );
            Err(err)
        }
    }
}

/// OPC UA Client 消息安全模式：none（默认）/ sign / sign_and_encrypt。
pub(crate) fn validate_opcua_security_mode(mode: &str) -> Result<(), ValidationError> {
    match mode.to_ascii_lowercase().as_str() {
        "none" | "sign" | "sign_and_encrypt" => Ok(()),
        _ => {
            let mut err = ValidationError::new("invalid_opcua_security_mode");
            err.message = Some(
                format!(
                    "invalid opcua security_mode '{}', must be one of [none, sign, sign_and_encrypt]",
                    mode
                )
                .into(),
            );
            Err(err)
        }
    }
}

/// 校验重连退避档位表：非空、每档 1..=3600 秒、且非递减。
///
/// 上限不是"拍脑袋"：`Duration::from_secs_f64` 对超过 `Duration::MAX` 的值会 panic，
/// 而 `u64::MAX as f64` 舍入后本身就超过 `Duration::MAX`；叠加上抖动乘数后更小的
/// 超大档位同样会溢出。校验期 + [`crate::config::backoff::ReconnectBackoffConfig::delay_secs`]
/// 双保险。
pub(crate) fn validate_backoff_seconds(seconds: &[u64]) -> Result<(), ValidationError> {
    if seconds.is_empty() {
        return Err(ValidationError::new("backoff_seconds_empty"));
    }
    if seconds.iter().any(|&s| s < 1) {
        return Err(ValidationError::new("backoff_seconds_too_small"));
    }
    if seconds
        .iter()
        .any(|&s| s > crate::config::backoff::MAX_RECONNECT_BACKOFF_SECS)
    {
        let mut err = ValidationError::new("backoff_seconds_too_large");
        err.message = Some(
            format!(
                "退避档位不能超过 {} 秒",
                crate::config::backoff::MAX_RECONNECT_BACKOFF_SECS
            )
            .into(),
        );
        return Err(err);
    }
    if seconds.windows(2).any(|w| w[1] < w[0]) {
        return Err(ValidationError::new("backoff_seconds_not_ascending"));
    }
    Ok(())
}

/// F2: validate_protocol moved from template.rs to unified validation module
///
/// P0-2：区分「协议拼错」与「协议存在但未编入当前发行 SKU」。后者给出可操作的
/// 提示（重新构建并启用对应 feature / 升级发行包），避免现场把「裁剪」误判为
/// 「配置写错」或「网关不支持该协议」。
pub(crate) fn validate_protocol(p: &str) -> Result<(), validator::ValidationError> {
    if VALID_PROTOCOLS.contains(&p.to_ascii_lowercase().as_str()) {
        Ok(())
    } else {
        let mut err = validator::ValidationError::new("invalid_protocol");
        err.message = Some(protocol_error_message(p).into());
        Err(err)
    }
}

/// 是否使用统一数值解码族（`PointConfig::data_type_enum` / `byte_order_enum` 的消费方）。
///
/// 仅这些协议的 `data_type` 取值是「u16/i16/…」这套统一编码；iec104（float/normalized/…）
/// 与 s7comm（word/int/real/…）自带独立语义，不能套用同一校验。
///
/// 模板加载/保存时把历史别名（`float` → `f32`）归一也按这个集合判定，
/// 因此这里必须是唯一口径，不要在各处另写一份协议清单。
pub(crate) fn uses_numeric_decode(protocol: &str) -> bool {
    matches!(
        protocol.to_ascii_lowercase().as_str(),
        "modbus" | "mc" | "dlt645" | "cjt188"
    )
}

#[cfg(test)]
mod tcp_addr_tests {
    use super::validate_tcp_addr;

    #[test]
    fn plain_host_port_is_valid() {
        assert!(validate_tcp_addr("192.168.1.10:502").is_ok());
    }

    /// S7comm 在端点后携带 rack/slot 查询串，配置层不应拒绝。
    #[test]
    fn s7_query_string_is_valid() {
        assert!(validate_tcp_addr("192.168.1.10:102?rack=0&slot=2").is_ok());
    }

    /// 纯 key=value 参数串（没有 host:port）不能被当作缺端口拒绝。
    #[test]
    fn param_string_is_valid() {
        assert!(validate_tcp_addr("master=0&max_master=127").is_ok());
        assert!(validate_tcp_addr("master=5").is_ok());
    }

    /// 既不是 host:port 也不是 key=value 的串不能被放行。
    #[test]
    fn garbage_is_rejected() {
        assert!(validate_tcp_addr("abc").is_err());
        assert!(validate_tcp_addr("master=").is_err());
        assert!(validate_tcp_addr("=0").is_err());
    }

    #[test]
    fn missing_port_is_rejected() {
        assert!(validate_tcp_addr("192.168.1.10").is_err());
        assert!(validate_tcp_addr("192.168.1.10?rack=0").is_err());
    }

    #[test]
    fn zero_port_is_rejected() {
        assert!(validate_tcp_addr("192.168.1.10:0").is_err());
        assert!(validate_tcp_addr("192.168.1.10:0?rack=0&slot=2").is_err());
    }

    #[test]
    fn non_numeric_port_is_rejected() {
        assert!(validate_tcp_addr("192.168.1.10:abc").is_err());
        assert!(validate_tcp_addr("192.168.1.10:abc?node=1").is_err());
    }

    #[test]
    fn empty_host_is_rejected() {
        assert!(validate_tcp_addr(":502").is_err());
    }

    #[test]
    fn whitespace_or_control_chars_are_rejected() {
        assert!(validate_tcp_addr("bad host:502").is_err());
        assert!(validate_tcp_addr("bad\thost:502").is_err());
    }
}
