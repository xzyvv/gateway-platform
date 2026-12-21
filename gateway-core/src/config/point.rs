//! 点位 / 模板设备 / 聚合配置

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use validator::Validate;

use crate::engine::model::{AggFn, ByteOrder, PointDataType};

use super::{
    validate_non_zero_interval, validate_optional_point_timeout, validate_protocol, validate_ratio,
    validate_scale,
};

/// 模板模式设备配置（§3.5）
#[derive(
    Debug, Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS,
)]
#[ts(export)]
pub struct DeviceConfig {
    /// 设备唯一标识（Q16 Web API CRUD 主键；旧配置无此字段时反序列化为空串，
    /// 由 Web 层在 create/update 时显式赋值；不影响模板展开逻辑，展开仍以 `name` 为点位 ID 前缀）
    #[serde(default)]
    pub id: String,

    /// 设备名（展开时点 ID 前缀）
    pub name: String,

    /// 模板名
    pub template: String,

    /// 总线名
    pub bus: String,

    /// 协议
    #[validate(custom(function = "validate_protocol"))]
    pub protocol: String,

    /// 从站地址/表地址
    pub address: String,

    /// Modbus 从站地址
    pub slave_id: Option<u8>,

    /// 参数名→地址覆盖
    #[serde(default)]
    pub address_map: Option<HashMap<String, u16>>,

    /// 采集周期覆盖（秒），None=用模板默认
    #[ts(type = "number")]
    pub interval: Option<u64>,

    /// 设备级字节序覆盖（ABCD/DCBA/CDAB/BADC），None=不覆盖、用模板 `default_byte_order`
    ///
    /// G3：**只影响模板展开点位**——展开时本字段优先于模板 `default_byte_order`。
    /// 显式点位（`config.points`）仍逐条写自己的 `byte_order`，不受本字段影响。
    ///
    /// `skip_serializing_if`：缺省不落盘，旧配置备份 / 导入导出不会凭空多出该键，
    /// 因此存量配置零迁移、行为完全不变（缺省 = 不覆盖）。
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "string | null")]
    pub byte_order: Option<String>,

    /// 计量类型（电表 / 水表 / 热量表 / 气表 / 其它）；缺省视为「其它」。
    /// 仅「电表」会把设备级 PT / CT 变比作为默认值应用到未单独配置变比的点位。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meter_type: Option<String>,

    /// 设备级 PT 变比默认值（None = 不应用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[validate(custom(function = "validate_ratio"))]
    pub pt_ratio: Option<f64>,

    /// 设备级 CT 变比默认值（None = 不应用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[validate(custom(function = "validate_ratio"))]
    pub ct_ratio: Option<f64>,
}

/// 把设备级 PT / CT 变比默认值应用到未单独配置变比的点位（仅「电表」计量类型生效）。
///
/// 模板展开点位在 `expand_device` 中已按同一优先级处理；这里补足直配点位
/// （`cfg.points` 且 `device_id` 指向设备）的变比继承，保证热重载与启动路径同口径。
pub fn apply_device_ratio_defaults(points: &mut [PointConfig], devices: &[DeviceConfig]) {
    if devices.is_empty() {
        return;
    }
    let by_id: HashMap<&str, &DeviceConfig> = devices
        .iter()
        .filter(|d| !d.id.is_empty())
        .map(|d| (d.id.as_str(), d))
        .collect();
    for p in points.iter_mut() {
        let Some(dev) = p.device_id.as_deref().and_then(|id| by_id.get(id).copied()) else {
            continue;
        };
        if dev.meter_type.as_deref() != Some("电表") {
            continue;
        }
        if p.ct_ratio.is_none() {
            p.ct_ratio = dev.ct_ratio;
        }
        if p.pt_ratio.is_none() {
            p.pt_ratio = dev.pt_ratio;
        }
    }
}

/// 聚合窗口上限（秒，30 天）。
///
/// 运行期用 `window * 1000` 换算毫秒并转 `i64`；无上限时超大值会在 debug 构建
/// 乘法溢出 panic、release 构建回绕成负数，导致聚合窗口对齐/补齐逻辑失效。
pub const MAX_AGGREGATION_WINDOW_SECS: u64 = 2_592_000;

/// 聚合配置（§3.6）
#[derive(
    Debug, Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS,
)]
#[ts(export)]
pub struct AggregationConfig {
    /// 聚合窗口（秒，1~2592000；0 会让窗口永不闭合，过大导致毫秒换算溢出）
    #[validate(range(min = 1, max = 2592000))]
    #[ts(type = "number")]
    pub window: u64,

    /// 聚合函数
    pub function: AggFn,
}

/// 点位配置（§3.7，核心）
#[derive(
    Debug, Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS,
)]
#[ts(export)]
pub struct PointConfig {
    /// 点位唯一标识
    pub id: String,

    /// 中文名（显示用）
    pub name: Option<String>,

    /// 所属设备 ID（用于按设备分组上送报文；为空时回退到 bus 名）
    #[serde(default)]
    pub device_id: Option<String>,

    /// 总线名
    pub bus: String,

    /// 协议
    #[validate(custom(function = "validate_protocol"))]
    pub protocol: String,

    /// 地址（Modbus=slave_id字符串 / DLT645=BCD地址 / 其他协议见协议地址约定）
    pub address: String,

    /// Modbus 从站地址 1~247
    pub slave_id: Option<u8>,

    /// Modbus 寄存器地址
    pub address_num: Option<u16>,

    /// DLT645/CJT188 数据标识
    #[serde(default)]
    pub data_id: Option<String>,

    /// 功能码（语义随协议而变）
    ///
    /// - Modbus：3=保持寄存器 / 4=输入寄存器 / 1,2=线圈 / 5,6,15,16=写
    /// - DLT645：0x04=写数据 / 0x0C=写通信地址 / 0x0F=写密码
    /// - CJT188：0x04=写数据 / 0x15=写通信地址
    ///
    /// 校验必须按协议分流（见 [`allowed_function_codes`]），字段级校验拿不到
    /// protocol，只能放到结构级（`gate.rs`）做。
    pub function_code: Option<u8>,

    /// 数据类型
    #[serde(default)]
    pub data_type: Option<String>,

    /// 字节序 ABCD/DCBA/CDAB/BADC，默认 ABCD
    ///
    /// 不挂字段级校验：`byte_order` 只对数值解码族（modbus/mc/dlt645/cjt188）
    /// 有意义，字段级校验拿不到 `protocol`，会把 iec104/s7comm/opcua 点位的
    /// 历史遗留值误判为非法。实际校验见 `validate::gate::validate_extended`。
    #[serde(default)]
    pub byte_order: Option<String>,

    /// 占用寄存器数
    pub register_count: Option<u16>,

    /// 采集周期（秒，>=1）
    #[validate(custom(function = "validate_non_zero_interval"))]
    #[ts(type = "number")]
    pub interval: u64,

    /// 单点读超时（ms，1~600000）；None = 沿用总线 `timeout_ms`
    ///
    /// ROI-11：慢设备可单独放大，避免为了它把整条总线的超时全调大。
    /// 串口物理帧传输时间仍是下限，配置过小不会低于该值。
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[validate(custom(function = "validate_optional_point_timeout"))]
    #[ts(optional)]
    #[ts(type = "number")]
    pub timeout_ms: Option<u64>,

    /// 倍率（formula 为空时使用）
    #[serde(default = "default_scale")]
    #[validate(custom(function = "validate_scale"))]
    pub scale: f64,

    /// 偏移
    #[serde(default = "default_offset")]
    pub offset: f64,

    /// 公式（优先于 scale+offset）
    pub formula: Option<String>,

    /// CT 变比（电流互感器，如 150/5=30），None=不应用
    /// 二次侧工程量 × ct_ratio = 一次侧真实电流值（仅电流/功率/电量类单位生效）
    #[serde(default)]
    #[validate(custom(function = "validate_ratio"))]
    pub ct_ratio: Option<f64>,

    /// PT 变比（电压互感器，如 10000/100=100），None=不应用
    /// 二次侧工程量 × pt_ratio = 一次侧真实电压值（仅电压/功率/电量类单位生效）
    #[serde(default)]
    #[validate(custom(function = "validate_ratio"))]
    pub pt_ratio: Option<f64>,

    /// 死区阈值
    #[serde(default = "default_deadband")]
    pub deadband: f64,

    /// 变化才上传
    #[serde(default)]
    pub on_change: bool,

    pub unit: Option<String>,

    /// 报警高限（值超过此阈值触发报警），None=不启用高限报警
    #[serde(default)]
    pub alarm_high: Option<f64>,

    /// 报警低限（值低于此阈值触发报警），None=不启用低限报警
    #[serde(default)]
    pub alarm_low: Option<f64>,

    /// 聚合配置，None=不聚合
    pub aggregation: Option<AggregationConfig>,

    /// Modbus 北向寄存器地址（显式指定，None=自动分配）
    #[serde(default)]
    pub modbus_register: Option<u16>,

    /// S11: 写入白名单标记。
    ///
    /// 仅当该点为 `true` 时才允许通过 API / 远程控制下发写入（默认 `false` = 拒绝）。
    /// 工业现场默认拒绝写入，避免未授权的任意寄存器被误写。
    #[serde(default)]
    pub writable: bool,

    /// 只写标记（前端「只写」权限语义）：配合 `writable=true` 表示该点位只写不读，
    /// 不参与可取值的转发 / 报警规则；缺省 `false`（读写/只读由 `writable` 决定）。
    ///
    /// `skip_serializing_if = "is_false"`：缺省不落盘，存量配置与导出文件不会凭空
    /// 多出该键，行为零变化。
    #[serde(default, skip_serializing_if = "is_false")]
    pub write_only: bool,

    /// ROI-06（W-1）：写入下限（含），None=不限制。
    ///
    /// 仅对 `writable=true` 的点位生效：写入值小于下限时按 `WRITE_OUT_OF_RANGE`
    /// 拒绝，**不会下发到设备**。用于防止上位机手滑把设定值写到物理不可行区间。
    #[serde(default)]
    #[ts(optional)]
    pub write_min: Option<f64>,

    /// ROI-06（W-1）：写入上限（含），None=不限制。
    #[serde(default)]
    #[ts(optional)]
    pub write_max: Option<f64>,

    /// 点位描述 / 备注（界面展示与点表备注用；可选，旧配置缺省 None）。
    ///
    /// `skip_serializing_if`：缺省时不落盘，存量配置与既有导出文件不会凭空多出该键。
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "string | null")]
    pub description: Option<String>,

    /// 是否启用采集（缺省 true = 启用；false = 停用：保留在配置/点表中，但不进入采集调度与入队）。
    ///
    /// `skip_serializing_if = "is_true"`：启用状态不落盘，保持旧配置输出与原行为完全一致；
    /// 仅停用点位显式写 `"enabled": false`。
    #[serde(default = "default_enabled", skip_serializing_if = "is_true")]
    #[ts(type = "boolean")]
    pub enabled: bool,
}

impl PointConfig {
    /// ROI-06（W-1）：校验写入值是否落在 `[write_min, write_max]` 内。
    ///
    /// 返回 `None` 表示通过；返回 `Some(原因)` 表示必须拒绝写入。
    /// 上下限均为闭区间，未配置的一侧不限制；值必须是有限数值。
    ///
    /// 为什么不限幅：限幅会悄悄改写用户意图（写 3000 实际写 1000），
    /// 现场表现为「我明明写了却没生效」，比直接报错更难排查。
    pub fn write_range_error(&self, value: f64) -> Option<String> {
        if !value.is_finite() {
            return Some(format!("写入值 {value} 非法：必须是有限数值"));
        }
        if let Some(min) = self.write_min {
            if value < min {
                return Some(format!(
                    "写入值 {value} 低于点位 {} 允许下限 {min}{}",
                    self.id,
                    self.write_max
                        .map(|max| format!("（允许范围 [{min}, {max}]）"))
                        .unwrap_or_default()
                ));
            }
        }
        if let Some(max) = self.write_max {
            if value > max {
                return Some(format!(
                    "写入值 {value} 高于点位 {} 允许上限 {max}{}",
                    self.id,
                    self.write_min
                        .map(|min| format!("（允许范围 [{min}, {max}]）"))
                        .unwrap_or_default()
                ));
            }
        }
        None
    }
}

/// 点位回收站条目（软删除）。
///
/// 已删点位**不留在** `GatewayConfig::points` 中，而是整体搬到这里，
/// 使采集引擎 / 配额统计 / 配置导出等 `cfg.points` 消费方无需任何过滤逻辑。
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct PointTrashEntry {
    /// 被删除的完整点位配置（恢复时原样放回 `points`）
    pub point: PointConfig,

    /// 删除时间（Unix 毫秒），前端用 new Date(ms) 渲染
    #[ts(type = "number")]
    pub deleted_at_ms: i64,
}

/// Bug 227: 手写 `Default`，与 serde 的缺省值对齐。
///
/// 原 `#[derive(Default)]` 由字段类型推导默认值，`f64` 字段一律取 `0.0`，
/// 而 serde 侧 `scale` 的缺省值是 `1.0`（`#[serde(default = "default_scale")]`）。
/// 两者不一致带来的是**静默数据错误**而非编译错误：
/// - 读路径 `raw * point.scale + point.offset`（`convert_value`）在 scale=0.0 时
///   恒等于 offset，采集明明成功、质量 Good，上报值却一律为 0；
/// - 写路径 `reverse_convert` 又把 0.0 当作"不做缩放"直接透传，同一份配置两种语义。
///
/// 由 JSON 加载的点位走 serde 路径不受影响，但**任何用代码构造点位**的地方
/// （模板展开、`..Default::default()` 的测试与工具代码、后续新增的构造入口）都会踩中，
/// 且症状（值恒为 0）与"设备没数据"难以区分。
impl Default for PointConfig {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: None,
            device_id: None,
            bus: String::new(),
            protocol: String::new(),
            address: String::new(),
            slave_id: None,
            address_num: None,
            data_id: None,
            function_code: None,
            data_type: None,
            byte_order: None,
            register_count: None,
            // 与 JSON 一致：interval 无 serde 缺省值（必填，且校验要求 >= 1），
            // 此处保留 0 以暴露"未显式赋值"，不擅自给合法值掩盖配置缺失。
            interval: 0,
            timeout_ms: None,
            // 关键修复：缺省倍率必须为 1.0（原 derive 得到 0.0，会把采集值归零）
            scale: default_scale(),
            offset: default_offset(),
            formula: None,
            ct_ratio: None,
            pt_ratio: None,
            deadband: default_deadband(),
            on_change: false,
            unit: None,
            alarm_high: None,
            alarm_low: None,
            aggregation: None,
            modbus_register: None,
            writable: false,
            write_only: false,
            write_min: None,
            write_max: None,
            description: None,
            enabled: true,
        }
    }
}

/// 解析数据类型字符串（唯一解析点）。
///
/// 除配置里的规范写法（`u16`/`i16`/…）外，同时接受界面/模板沿用的别名：
/// `uint16`/`int16`/`uint32`/`int32`/`uint64`/`int64`/`float`/`float32`/`double`/`float64`。
///
/// 修复背景：点位创建向导（QuickSetup/Wizard）写入的是 `int16`/`uint16`/`float` 等别名，
/// 旧实现只认 `u16`/`f32` 等规范写法，别名一律落进 `_ => None`，采集时静默按 u16 解码
/// （32 位/浮点值被读成乱码，有符号值被当成无符号）。因此这里必须逐别名兼容，
/// 非法值由 `validate_all` 显式报错，而不是运行时静默回退。
pub(crate) fn parse_data_type(s: &str) -> Option<PointDataType> {
    match s.trim().to_ascii_lowercase().as_str() {
        "u16" | "uint16" => Some(PointDataType::U16),
        "i16" | "int16" => Some(PointDataType::I16),
        "u32" | "uint32" => Some(PointDataType::U32),
        "i32" | "int32" => Some(PointDataType::I32),
        "u64" | "uint64" => Some(PointDataType::U64),
        "i64" | "int64" => Some(PointDataType::I64),
        "f32" | "float" | "float32" => Some(PointDataType::F32),
        "f64" | "double" | "float64" => Some(PointDataType::F64),
        _ => None,
    }
}

/// 解析字节序字符串（唯一解析点），与 [`super::VALID_BYTE_ORDERS`] 保持同步。
///
/// 除了大写四字码，还接受模板字段沿用的长写法（`big-endian` 等）。
/// 旧实现只认大写四字码，`little-endian` 会落进 `_ => Abcd`——小端设备被按大端解码，
/// 值恒为错；这里补全长写法，非法值由 `validate_all` 显式报错。
/// 点位 data_type 是否对指定协议合法。
///
/// 统一数值解码族的别名由 [`parse_data_type`] 判定；CJT188 额外支持独有
/// `"datetime"`（BCD 日期时间解码，见 `south::protocol::cjt188::decode_cjt_value`）。
pub(crate) fn is_valid_point_data_type(protocol: &str, raw: &str) -> bool {
    parse_data_type(raw).is_some()
        || (protocol.eq_ignore_ascii_case("cjt188") && raw.trim().eq_ignore_ascii_case("datetime"))
}

pub(crate) fn parse_byte_order(s: &str) -> Option<ByteOrder> {
    match s.trim().to_ascii_lowercase().as_str() {
        "abcd" | "big-endian" => Some(ByteOrder::Abcd),
        "dcba" | "little-endian" => Some(ByteOrder::Dcba),
        "cdab" | "big-endian-byte-swapped" => Some(ByteOrder::Cdab),
        "badc" | "little-endian-byte-swapped" => Some(ByteOrder::Badc),
        _ => None,
    }
}

impl PointConfig {
    /// 返回数据类型枚举
    pub fn data_type_enum(&self) -> Option<PointDataType> {
        self.data_type.as_deref().and_then(parse_data_type)
    }

    /// 返回字节序枚举（未配置/非法值回退 ABCD；非法值在保存期已被校验拦截）
    pub fn byte_order_enum(&self) -> ByteOrder {
        self.byte_order
            .as_deref()
            .and_then(parse_byte_order)
            .unwrap_or(ByteOrder::Abcd)
    }
}

/// 各协议允许的功能码集合（`None` = 该协议的功能码无需校验）
///
/// 功能码在不同协议下语义完全不同，不能共用一份白名单：
/// - **Modbus**：功能码直接决定读/写哪一类寄存器
///   （1/2 读离散、3 读保持、4 读输入、5/6 写单点、15 写多线圈、16 写多寄存器），
///   取值错误会长期采不到值或写错寄存器，必须严格校验
/// - **DLT645**：只作「写控制码」路由——0x04 写数据、0x0C(12) 写通信地址、
///   0x0F(15) 写密码；其余取值会落到「写数据」分支，不会写错设备
/// - **CJT188**：只作「写控制码」路由——0x04 写数据、0x15(21) 写通信地址
/// - **其它协议**：不使用功能码
///
/// 历史实现用 Modbus 的白名单（1~6/15/16）校验所有协议，导致 DLT645 的
/// 写通信地址(0x0C)、写密码(0x0F) 与 CJT188 的写通信地址(0x15) 根本存不进配置。
pub fn allowed_function_codes(protocol: &str) -> Option<&'static [u8]> {
    match protocol.trim().to_ascii_lowercase().as_str() {
        "modbus" => Some(&[1, 2, 3, 4, 5, 6, 15, 16]),
        _ => None,
    }
}

/// 由功能码 + 0 基寄存器偏移生成 Modbus 5 位展示地址。
///
/// 与前端 `modbusAddressOf`（`gateway-web/js/model.js`）同一套区段规则：
/// 线圈 0xxxx / 离散输入 1xxxx / 输入寄存器 3xxxx / 保持寄存器 4xxxx，
/// 后四位是 1 基地址。此前 FC3/FC4 的区号写反，界面会出现
/// 「保持寄存器(4xxxx) + 地址 30001」这类自相矛盾的展示。
/// 偏移超过 9998 时返回 `None`（5 位串装不下），由调用方兜底，避免编造错地址。
///
/// 模板展开、点位地址偏移与查找替换共用本函数，避免展示地址与实际
/// `address_num` 寻址口径漂移。
pub fn modbus_display_address(
    function_code: Option<u8>,
    address_num: Option<u16>,
) -> Option<String> {
    let offset = u32::from(address_num?) + 1;
    if offset > 9999 {
        return None;
    }
    let head = match function_code {
        Some(1) | Some(5) | Some(15) => '0',
        Some(2) => '1',
        // 输入寄存器（FC4）是 3xxxx 区；保持寄存器（FC3/6/16）是 4xxxx 区。
        // 未指定功能码时按最常见的保持寄存器处理。
        Some(4) => '3',
        _ => '4',
    };
    Some(format!("{}{:04}", head, offset))
}

/// 解析 Modbus 5 位展示地址（如 `40001`）为 0 基 `address_num` 偏移。
///
/// 只接受 5 位纯数字且后四位为 0001..=9999；首位区号不参与数值换算
/// （实际寻址由 `address_num + function_code` 决定，调用方可用
/// [`modbus_display_address`] 重建与功能码自洽的展示串）。非法返回 `None`。
pub fn parse_modbus_display_address(address: &str) -> Option<u16> {
    let a = address.trim();
    if a.len() != 5 || !a.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let one_based: u32 = a[1..].parse().ok()?;
    if !(1..=9999).contains(&one_based) {
        return None;
    }
    Some((one_based - 1) as u16)
}

// ===== CT/PT 变比适用范围 =====

/// CT/PT 变比适用范围（按点位单位判定）
///
/// 变比只对「二次侧 → 一次侧」有物理意义的量生效：
/// - 电压（V/kV/mV）：只乘 PT
/// - 电流（A/kA/mA）：只乘 CT
/// - 功率/电量（W/kW/var/kWh/kVarh…）：CT × PT（P = U × I）
/// - 功率因数（PF/cosφ…）：无量纲，两者都不乘
/// - 单位为空或不在上述清单：两者都乘（兼容改造前的无条件连乘）
///
/// 判定放在配置层：解码（`convert_value` / `reverse_convert`）与 Web 体检
/// 必须共用同一张单位表，各自复制一份必然漂移。
/// 前端 `useRatio.ts::ratioScopeOf` 使用同一套判定，改动需两边同步。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RatioScope {
    /// 只乘 CT（电流类）
    Ct,
    /// 只乘 PT（电压类）
    Pt,
    /// CT × PT（功率/电量/未知单位）
    Both,
    /// 都不乘（功率因数等无量纲量）
    None,
}

pub(crate) fn ratio_scope(unit: Option<&str>) -> RatioScope {
    // 用 Unicode 小写而不是 ASCII 小写："COSΦ" 只有转成 "cosφ" 才认得出来
    let unit = unit.unwrap_or("").trim().to_lowercase();
    match unit.as_str() {
        "" => RatioScope::Both,
        "v" | "kv" | "mv" => RatioScope::Pt,
        "a" | "ka" | "ma" => RatioScope::Ct,
        "pf" | "cos" | "cosφ" | "cosphi" | "功率因数" => RatioScope::None,
        _ => RatioScope::Both,
    }
}

impl PointConfig {
    /// 本点位的变比适用范围（由 `unit` 决定）。
    pub(crate) fn ratio_scope(&self) -> RatioScope {
        ratio_scope(self.unit.as_deref())
    }
}

// ===== 默认值函数 =====

fn default_scale() -> f64 {
    1.0
}
fn default_offset() -> f64 {
    0.0
}
fn default_deadband() -> f64 {
    0.0
}
fn default_enabled() -> bool {
    true
}
fn is_true(v: &bool) -> bool {
    *v
}
fn is_false(v: &bool) -> bool {
    !*v
}

#[cfg(test)]
mod tests;
