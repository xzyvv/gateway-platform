//! 中立领域常量
//!
//! 本模块不依赖 `config` / `south` / gateway-api 的 `web` 等任何业务层，用于存放同时被多层引用的
//! 领域常量与领域类型，避免层间反向依赖。
//!
//! 目前包含：
//!
//! - 协议白名单 [`VALID_PROTOCOLS`]：它原先定义在南向 `south::protocol::registry`，
//!   导致 `config::validate` 需要反向依赖 `south`。下沉到本模块后，`config` 与 `south`
//!   引用同一份常量，反向依赖被消除。
//! - 协议规格 [`ProtocolSpec`]：变体取值、统一数值解码、表计协议与功能码白名单的
//!   单一来源，供配置校验、配置解析与协议注册表元数据共用。
/// 合法协议名白名单（配置校验与 API 校验的唯一来源）
///
/// 包含所有在配置中合法的协议字符串。
///
/// 不变式：本数组必须与 `south::protocol::registry::PROTOCOL_ENTRIES` 保持同步
/// （由 `protocol::registry` 的单元测试 `test_valid_protocols_match_entries` 校验）。
///
/// 新增协议时：在 `PROTOCOL_ENTRIES` 追加项即可（本数组同步由测试校验）。
pub const VALID_PROTOCOLS: &[&str] = &[
    #[cfg(feature = "modbus")]
    "modbus",
    #[cfg(feature = "dlt645")]
    "dlt645",
    #[cfg(feature = "cjt188")]
    "cjt188",
    #[cfg(feature = "opcua-client")]
    "opcua",
    #[cfg(feature = "iec104")]
    "iec104",
    #[cfg(feature = "iec101")]
    "iec101",
    #[cfg(feature = "mc")]
    "mc",
    #[cfg(feature = "bacnet")]
    "bacnet",
    #[cfg(feature = "s7comm")]
    "s7comm",
];

/// Modbus 变体（值, 展示名）：仅串口模式使用 rtu/ascii，TCP 由 `tcp_addr` 隐式选择。
pub const MODBUS_VARIANTS: &[(&str, &str)] = &[("rtu", "RTU"), ("ascii", "ASCII")];

/// DLT645 变体（值, 展示名）：1997 家族按地址字节序 × 数据是否 +0x33 分四个子变体。
pub const DLT645_VARIANTS: &[(&str, &str)] = &[
    ("2007", "2007（国标默认）"),
    ("1997", "1997（老款表）"),
    ("1997-addr-be-plain", "1997 大端地址·不加密"),
    ("1997-addr-le-plain", "1997 小端地址·不加密"),
    ("1997-addr-be-cipher", "1997 大端地址·加密"),
    ("1997-addr-le-cipher", "1997 小端地址·加密"),
];

/// CJT188 变体（值, 展示名）。
pub const CJT188_VARIANTS: &[(&str, &str)] =
    &[("2018", "2018（内建方言）"), ("2004", "2004 标准方言")];

/// 三菱 MC 变体（值, 展示名）。
pub const MC_VARIANTS: &[(&str, &str)] = &[
    ("3e", "3E（默认）"),
    ("4e", "4E"),
    ("1e", "1E（FX/A 系列）"),
];

/// 协议静态规格：配置层与注册表共享的协议能力/变体定义。
///
/// 所有字段均为静态常量；`variants` 为空表示该协议没有变体概念（配置 `variant` 必须为空）。
#[derive(Debug, Clone, Copy)]
pub struct ProtocolSpec {
    /// 协议名（小写，与配置 `protocol` 字段一致）。
    pub name: &'static str,
    /// 可变体取值与展示名列表（(值, 展示名)）。
    pub variants: &'static [(&'static str, &'static str)],
    /// 是否使用统一数值解码族（u16/i16/…，见 `config::point::parse_data_type`）。
    pub uses_numeric_decode: bool,
    /// 是否为 DLT645/CJT188 表计协议（需要 DI 与通信地址校验）。
    pub is_meter: bool,
    /// 允许的功能码集合；`None` 表示该协议不使用/不校验功能码。
    pub allowed_function_codes: Option<&'static [u8]>,
}

const NO_VARIANTS: &[(&str, &str)] = &[];
const MODBUS_FUNCTION_CODES: &[u8] = &[1, 2, 3, 4, 5, 6, 15, 16];

/// 全部协议规格（含未编入当前 SKU 的已知协议，使配置校验不依赖 feature 裁剪）。
const PROTOCOL_SPECS: &[ProtocolSpec] = &[
    ProtocolSpec {
        name: "modbus",
        variants: MODBUS_VARIANTS,
        uses_numeric_decode: true,
        is_meter: false,
        allowed_function_codes: Some(MODBUS_FUNCTION_CODES),
    },
    ProtocolSpec {
        name: "dlt645",
        variants: DLT645_VARIANTS,
        uses_numeric_decode: true,
        is_meter: true,
        allowed_function_codes: None,
    },
    ProtocolSpec {
        name: "cjt188",
        variants: CJT188_VARIANTS,
        uses_numeric_decode: true,
        is_meter: true,
        allowed_function_codes: None,
    },
    ProtocolSpec {
        name: "mc",
        variants: MC_VARIANTS,
        uses_numeric_decode: true,
        is_meter: false,
        allowed_function_codes: None,
    },
    ProtocolSpec {
        name: "opcua",
        variants: NO_VARIANTS,
        uses_numeric_decode: false,
        is_meter: false,
        allowed_function_codes: None,
    },
    ProtocolSpec {
        name: "iec104",
        variants: NO_VARIANTS,
        uses_numeric_decode: false,
        is_meter: false,
        allowed_function_codes: None,
    },
    ProtocolSpec {
        name: "iec101",
        variants: NO_VARIANTS,
        uses_numeric_decode: false,
        is_meter: false,
        allowed_function_codes: None,
    },
    ProtocolSpec {
        name: "bacnet",
        variants: NO_VARIANTS,
        uses_numeric_decode: false,
        is_meter: false,
        allowed_function_codes: None,
    },
    ProtocolSpec {
        name: "s7comm",
        variants: NO_VARIANTS,
        uses_numeric_decode: false,
        is_meter: false,
        allowed_function_codes: None,
    },
];

/// 协议名归一：去首尾空白 + ASCII 小写后匹配白名单，返回规范名（小写）。
///
/// 这是「协议名是否合法 / 规范写法是什么」的**唯一口径**：配置校验
/// （`config::validate::validate_protocol`）与 API handler 的协议名入口
/// 都必须走这里，避免一边大小写不敏感、另一边精确匹配造成口径漂移。
/// 未编入当前发行版（feature 裁剪）的协议同样返回 `None`。
pub fn normalize_protocol(protocol: &str) -> Option<&'static str> {
    let lower = protocol.trim().to_ascii_lowercase();
    VALID_PROTOCOLS.iter().copied().find(|p| *p == lower)
}

/// 协议名是否合法（大小写与首尾空白不敏感）。
pub fn is_valid_protocol(protocol: &str) -> bool {
    normalize_protocol(protocol).is_some()
}

/// 查询协议静态规格；未知协议返回 `None`。
pub fn protocol_spec(protocol: &str) -> Option<&'static ProtocolSpec> {
    let lower = protocol.trim().to_ascii_lowercase();
    PROTOCOL_SPECS.iter().find(|spec| spec.name == lower)
}

/// 查询协议允许的变体列表（值, 展示名）；未知或无变体协议返回空切片。
pub fn protocol_variants(protocol: &str) -> &'static [(&'static str, &'static str)] {
    protocol_spec(protocol)
        .map(|spec| spec.variants)
        .unwrap_or(NO_VARIANTS)
}

/// 校验协议变体取值是否合法（忽略大小写）；无变体协议总是返回 false。
pub fn is_valid_protocol_variant(protocol: &str, variant: &str) -> bool {
    let value = variant.trim().to_ascii_lowercase();
    protocol_variants(protocol)
        .iter()
        .any(|(allowed, _)| *allowed == value)
}

/// 是否使用统一数值解码族（`PointConfig::data_type_enum` / `byte_order_enum` 的消费方）。
pub fn uses_numeric_decode(protocol: &str) -> bool {
    protocol_spec(protocol).is_some_and(|spec| spec.uses_numeric_decode)
}

/// 是否为 DLT645/CJT188 表计协议。
pub fn is_meter_protocol(protocol: &str) -> bool {
    protocol_spec(protocol).is_some_and(|spec| spec.is_meter)
}

/// 各协议允许的功能码集合（`None` = 该协议的功能码无需校验）。
pub fn allowed_function_codes(protocol: &str) -> Option<&'static [u8]> {
    protocol_spec(protocol).and_then(|spec| spec.allowed_function_codes)
}

/// 全部曾支持的协议名（**不随 feature 裁剪**）。
///
/// 用途：区分「协议根本不存在（配置拼错）」与「协议存在但未编入当前发行 SKU」，
/// 后者应给出可操作的提示（升级 SKU / 重新构建并启用 feature），而不是笼统的
/// "unknown protocol"。新增协议时需同步追加本表。
pub const KNOWN_PROTOCOLS: &[&str] = &[
    "modbus", "dlt645", "cjt188", "opcua", "iec104", "iec101", "mc", "bacnet", "s7comm",
];

/// 为配置校验 / 运行时建链失败生成统一的可读错误信息。
///
/// - 协议已知但未编入当前发行版：提示该协议被 SKU 裁剪，并给出
///   需要启用的 Cargo feature；
/// - 协议未知（拼错）：列出当前版本可用协议。
pub fn protocol_error_message(protocol: &str) -> String {
    let lower = protocol.to_ascii_lowercase();
    if KNOWN_PROTOCOLS.contains(&lower.as_str()) {
        // 配置协议名与 Cargo feature 名的不一致：
        // opcua → opcua-client：`opcua` 配置项是**南向采集**，由 opcua-client 编译；
        // `opcua` feature 只是 client+server 的合并别名，不能直接作为提示
        let feature = match lower.as_str() {
            "opcua" => "opcua-client",
            _ => lower.as_str(),
        };
        format!(
            "协议 '{}' 未包含在当前发行版（已按 SKU 裁剪）。本版可用协议: {:?}；\
             如确需该协议，请重新构建并启用 feature '{}'，或改用包含它的发行包。",
            protocol, VALID_PROTOCOLS, feature
        )
    } else {
        format!(
            "unknown protocol '{}', valid protocols in this build: {:?}",
            protocol, VALID_PROTOCOLS
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 不变式：当前版本可用协议必须是已知协议的子集（防止新增协议漏登记 KNOWN）。
    #[test]
    fn valid_protocols_are_known() {
        for p in VALID_PROTOCOLS {
            assert!(
                KNOWN_PROTOCOLS.contains(p),
                "VALID_PROTOCOLS 中的 '{}' 未登记到 KNOWN_PROTOCOLS",
                p
            );
        }
    }

    /// 未编入 opcua-client 时，提示必须指向真正需要启用的 feature（而非合并别名）。
    #[cfg(not(feature = "opcua-client"))]
    #[test]
    fn disabled_opcua_points_to_opcua_client_feature() {
        let msg = protocol_error_message("opcua");
        assert!(msg.contains("未包含在当前发行版"), "实际信息: {msg}");
        assert!(msg.contains("feature 'opcua-client'"), "实际信息: {msg}");
    }

    /// 已知但未编入当前发行版的协议必须给出「未包含在本版本」的可操作提示。
    #[cfg(not(feature = "modbus"))]
    #[test]
    fn known_but_disabled_protocol_has_actionable_message() {
        let msg = protocol_error_message("modbus");
        assert!(msg.contains("未包含在当前发行版"), "实际信息: {msg}");
        assert!(msg.contains("feature 'modbus'"), "实际信息: {msg}");
    }

    /// 拼错的协议名不应被误报为「已裁剪」。
    #[test]
    fn unknown_protocol_message_is_distinct() {
        let msg = protocol_error_message("modbu");
        assert!(msg.contains("unknown protocol"), "实际信息: {msg}");
        assert!(!msg.contains("未包含在当前发行版"), "实际信息: {msg}");
    }

    /// 不变式：KNOWN_PROTOCOLS 与 PROTOCOL_SPECS 必须一一对应。
    #[test]
    fn protocol_specs_cover_all_known_protocols() {
        for name in KNOWN_PROTOCOLS {
            let spec =
                protocol_spec(name).unwrap_or_else(|| panic!("协议 '{name}' 缺少 ProtocolSpec"));
            assert_eq!(spec.name, *name);
        }
        for spec in PROTOCOL_SPECS {
            assert!(
                KNOWN_PROTOCOLS.contains(&spec.name),
                "ProtocolSpec '{}' 未登记到 KNOWN_PROTOCOLS",
                spec.name
            );
        }
    }

    /// 协议名归一：大小写 / 首尾空白不敏感，返回白名单中的规范小写名。
    #[test]
    fn normalize_protocol_is_case_insensitive_and_canonical() {
        for p in VALID_PROTOCOLS {
            assert_eq!(normalize_protocol(p), Some(*p));
            assert_eq!(normalize_protocol(&p.to_uppercase()), Some(*p));
            assert_eq!(normalize_protocol(&format!("  {p}  ")), Some(*p));
            assert!(is_valid_protocol(&p.to_uppercase()));
        }
        assert_eq!(normalize_protocol("modbus_tcp"), None);
        assert_eq!(normalize_protocol("unknown"), None);
        assert_eq!(normalize_protocol(""), None);
        assert!(!is_valid_protocol("modbu"));
    }

    /// 变体校验必须拒绝无变体协议的任何非空取值，并接受规格声明的全部取值。
    #[test]
    fn variant_validation_follows_protocol_spec() {
        for spec in PROTOCOL_SPECS {
            for (value, _) in spec.variants {
                assert!(
                    is_valid_protocol_variant(spec.name, value),
                    "协议 '{}' 的合法变体 '{}' 被判非法",
                    spec.name,
                    value
                );
                assert!(is_valid_protocol_variant(spec.name, &value.to_uppercase()));
            }
            if spec.variants.is_empty() {
                assert!(!is_valid_protocol_variant(spec.name, "any"));
            }
        }
    }
}
