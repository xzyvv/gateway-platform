//! `OpcUaCollector` 的写入实现：推断目标标量类型 → 构造同类型 Variant → 经 Write 服务下发。
//!
//! OPC UA 服务端按节点 DataType 严格校验写入值，类型不符直接返回 BadTypeMismatch。
//! 类型推断按优先级：
//! 1. 节点当前 Value 可读 → 取其 Variant 类型（常规节点最快路径）；
//! 2. Value 不可读（如写-only 节点，AccessLevel 无 CURRENT_READ）→ 读 `DataType` 属性；
//! 3. 仍无法读取 → 回退点位配置的 `data_type`（写-only 节点应显式配置）。
//!
//! 写请求已下发后的传输层失败 / Uncertain 状态统一映射为 `WriteUncertain`
//! （禁止自动重试）并计入 `gateway_bus_write_uncertain_total`。

use opcua::client::Session;
use opcua::types::{
    AttributeId, DataTypeId, DataValue, Identifier, NodeId, NumericRange, QualifiedName,
    ReadValueId, StatusCode, TimestampsToReturn, Variant, WriteValue,
};

use crate::config::PointConfig;
use crate::south::protocol::{
    mark_write_uncertain_with, reverse_convert, write_not_sent_error, Collector, CollectorError,
    CollectorResult,
};

use super::frames::parse_node_id;
use super::OpcUaCollector;

/// 写入目标标量类型（由节点当前值、节点 DataType 或点位配置推断得出）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WriteType {
    Boolean,
    SByte,
    Byte,
    Int16,
    UInt16,
    Int32,
    UInt32,
    Int64,
    UInt64,
    Float,
    Double,
    String,
}

impl WriteType {
    pub(crate) fn label(self) -> &'static str {
        match self {
            WriteType::Boolean => "Boolean",
            WriteType::SByte => "SByte",
            WriteType::Byte => "Byte",
            WriteType::Int16 => "Int16",
            WriteType::UInt16 => "UInt16",
            WriteType::Int32 => "Int32",
            WriteType::UInt32 => "UInt32",
            WriteType::Int64 => "Int64",
            WriteType::UInt64 => "UInt64",
            WriteType::Float => "Float",
            WriteType::Double => "Double",
            WriteType::String => "String",
        }
    }
}

/// 由 Variant 推断写入标量类型；不支持的类型返回 None。
pub(crate) fn write_type_of_variant(v: &Variant) -> Option<WriteType> {
    match v {
        Variant::Boolean(_) => Some(WriteType::Boolean),
        Variant::SByte(_) => Some(WriteType::SByte),
        Variant::Byte(_) => Some(WriteType::Byte),
        Variant::Int16(_) => Some(WriteType::Int16),
        Variant::UInt16(_) => Some(WriteType::UInt16),
        Variant::Int32(_) => Some(WriteType::Int32),
        Variant::UInt32(_) => Some(WriteType::UInt32),
        Variant::Int64(_) => Some(WriteType::Int64),
        Variant::UInt64(_) => Some(WriteType::UInt64),
        Variant::Float(_) => Some(WriteType::Float),
        Variant::Double(_) => Some(WriteType::Double),
        Variant::String(_) => Some(WriteType::String),
        _ => None,
    }
}

/// 由 OPC UA 内建 DataType 数值 ID 映射标量类型（仅 ns=0 的标准标量类型）。
pub(crate) fn write_type_of_data_type_id(id: u32) -> Option<WriteType> {
    match id {
        x if x == DataTypeId::Boolean as u32 => Some(WriteType::Boolean),
        x if x == DataTypeId::SByte as u32 => Some(WriteType::SByte),
        x if x == DataTypeId::Byte as u32 => Some(WriteType::Byte),
        x if x == DataTypeId::Int16 as u32 => Some(WriteType::Int16),
        x if x == DataTypeId::UInt16 as u32 => Some(WriteType::UInt16),
        x if x == DataTypeId::Int32 as u32 => Some(WriteType::Int32),
        x if x == DataTypeId::UInt32 as u32 => Some(WriteType::UInt32),
        x if x == DataTypeId::Int64 as u32 => Some(WriteType::Int64),
        x if x == DataTypeId::UInt64 as u32 => Some(WriteType::UInt64),
        x if x == DataTypeId::Float as u32 => Some(WriteType::Float),
        x if x == DataTypeId::Double as u32 => Some(WriteType::Double),
        x if x == DataTypeId::String as u32 => Some(WriteType::String),
        _ => None,
    }
}

/// 由节点 `DataType` 属性（NodeId）推断标量类型；仅识别命名空间 0 的标准标量类型。
pub(crate) fn write_type_of_node_id(nid: &NodeId) -> Option<WriteType> {
    if nid.namespace != 0 {
        return None;
    }
    match nid.identifier {
        Identifier::Numeric(id) => write_type_of_data_type_id(id),
        _ => None,
    }
}

/// 由点位配置的 `data_type` 字符串推断标量类型（兼容前端缩写与 OPC UA 类型名）。
pub(crate) fn write_type_of_point_data_type(raw: &str) -> Option<WriteType> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "boolean" | "bool" => Some(WriteType::Boolean),
        "sbyte" | "int8" => Some(WriteType::SByte),
        "byte" | "uint8" => Some(WriteType::Byte),
        "int16" | "i16" => Some(WriteType::Int16),
        "uint16" | "u16" | "word" => Some(WriteType::UInt16),
        "int32" | "i32" | "dint" => Some(WriteType::Int32),
        "uint32" | "u32" | "dword" => Some(WriteType::UInt32),
        "int64" | "i64" => Some(WriteType::Int64),
        "uint64" | "u64" => Some(WriteType::UInt64),
        "float" | "f32" | "float32" | "real" => Some(WriteType::Float),
        "double" | "f64" | "float64" => Some(WriteType::Double),
        "string" => Some(WriteType::String),
        _ => None,
    }
}

/// 写入前的点位反向换算：一次侧/工程量 → 原始值，并拒绝换算后非有限值。
pub(crate) fn prepare_write_raw_value(point: &PointConfig, value: f64) -> CollectorResult<f64> {
    let raw = reverse_convert(point, value);
    if !raw.is_finite() {
        return Err(CollectorError::InvalidConfig(format!(
            "OPC UA write value {} converted to non-finite raw value",
            value
        )));
    }
    Ok(raw)
}

/// 按目标类型把 f64 编码成 Variant；整型越界/小数在组包前拒绝（不静默截断）。
pub(crate) fn encode_write_variant_for_type(ty: WriteType, value: f64) -> CollectorResult<Variant> {
    if !value.is_finite() {
        return Err(CollectorError::InvalidConfig(format!(
            "OPC UA write value {value} is not finite"
        )));
    }
    let check_int = |min: f64, max: f64, label: &str| -> CollectorResult<()> {
        if value.fract() != 0.0 || value < min || value > max {
            return Err(CollectorError::InvalidConfig(format!(
                "write value {value} out of range for OPC UA {label}"
            )));
        }
        Ok(())
    };
    Ok(match ty {
        WriteType::Boolean => Variant::Boolean(value != 0.0),
        WriteType::SByte => {
            check_int(i8::MIN as f64, i8::MAX as f64, ty.label())?;
            Variant::SByte(value as i8)
        }
        WriteType::Byte => {
            check_int(0.0, u8::MAX as f64, ty.label())?;
            Variant::Byte(value as u8)
        }
        WriteType::Int16 => {
            check_int(i16::MIN as f64, i16::MAX as f64, ty.label())?;
            Variant::Int16(value as i16)
        }
        WriteType::UInt16 => {
            check_int(0.0, u16::MAX as f64, ty.label())?;
            Variant::UInt16(value as u16)
        }
        WriteType::Int32 => {
            check_int(i32::MIN as f64, i32::MAX as f64, ty.label())?;
            Variant::Int32(value as i32)
        }
        WriteType::UInt32 => {
            check_int(0.0, u32::MAX as f64, ty.label())?;
            Variant::UInt32(value as u32)
        }
        WriteType::Int64 => {
            // i64::MAX as f64 会向上舍入到 2^63，直接拿它做上界会让 2^63 通过校验，
            // 再被 `as i64` 饱和成 i64::MAX 静默写错值。这里用精确的 2^63 开区间。
            const I64_MIN_F: f64 = -9_223_372_036_854_775_808.0; // -2^63
            const I64_MAX_EXCL_F: f64 = 9_223_372_036_854_775_808.0; // 2^63
            if value.fract() != 0.0 || value < I64_MIN_F || value >= I64_MAX_EXCL_F {
                return Err(CollectorError::InvalidConfig(format!(
                    "write value {value} out of range for OPC UA {}",
                    ty.label()
                )));
            }
            Variant::Int64(value as i64)
        }
        WriteType::UInt64 => {
            // 同理：u64::MAX as f64 舍入到 2^64，必须用 [0, 2^64) 开区间拒绝 2^64。
            const U64_MAX_EXCL_F: f64 = 18_446_744_073_709_551_616.0; // 2^64
            if value.fract() != 0.0 || value < 0.0 || value >= U64_MAX_EXCL_F {
                return Err(CollectorError::InvalidConfig(format!(
                    "write value {value} out of range for OPC UA {}",
                    ty.label()
                )));
            }
            Variant::UInt64(value as u64)
        }
        WriteType::Float => Variant::Float(value as f32),
        WriteType::Double => Variant::Double(value),
        WriteType::String => Variant::String(opcua::types::UAString::from(value.to_string())),
    })
}

/// 写类型缓存键：节点地址 + 点位配置的 `data_type`。
///
/// 仅按地址缓存时，同一节点被多个点位以不同 `data_type` 配置（典型是写-only
/// 节点走配置回退）会串用彼此的类型；加入 data_type 后两种配置各自缓存、互不干扰。
pub(crate) fn write_cache_key(point: &PointConfig) -> String {
    format!(
        "{}\u{0}{}",
        point.address,
        point.data_type.as_deref().unwrap_or("")
    )
}

/// 把 f64 转换成与节点当前值同类型的 Variant（纯函数，便于单测）。
///
/// - 数值类型按位宽转换，整型要求 `value` 为整数且不越界（拒绝静默截断）；
/// - Boolean 按 `!= 0` 转换；String 用十进制文本；
/// - 当前值缺失或类型不在支持列表内返回错误，绝不猜测类型硬写。
#[cfg(test)]
pub(crate) fn encode_write_variant(current: &DataValue, value: f64) -> CollectorResult<Variant> {
    if !value.is_finite() {
        return Err(CollectorError::InvalidConfig(format!(
            "OPC UA write value {value} is not finite"
        )));
    }
    let Some(v) = current.value.as_ref() else {
        return Err(CollectorError::Unsupported(
            "cannot determine OPC UA node data type: current value is empty".into(),
        ));
    };
    let ty = write_type_of_variant(v).ok_or_else(|| {
        CollectorError::Unsupported(format!(
            "unsupported OPC UA write variant type: {:?}",
            v.type_id()
        ))
    })?;
    encode_write_variant_for_type(ty, value)
}

/// 把 Write 服务返回的非 Good StatusCode 映射为明确失败（设备已回话且拒绝写入）。
pub(crate) fn write_status_error(code: StatusCode) -> CollectorError {
    match code {
        StatusCode::BadNodeIdUnknown => {
            CollectorError::InvalidConfig(format!("OPC UA node not found: {code}"))
        }
        StatusCode::BadTypeMismatch => {
            CollectorError::InvalidConfig(format!("OPC UA write type mismatch: {code}"))
        }
        other => CollectorError::DeviceRejected(format!("OPC UA write rejected: {other}")),
    }
}

/// 把 Write 服务返回的节点状态码映射为写结果：
/// - Good → Ok；
/// - Uncertain → `WriteUncertain`（设备可能已执行，禁止自动重试）；
/// - Bad → 明确失败（`DeviceRejected` / `InvalidConfig`）。
pub(crate) fn map_write_status(code: StatusCode) -> CollectorResult<()> {
    if code.is_good() {
        Ok(())
    } else if code.is_uncertain() {
        Err(CollectorError::WriteUncertain(format!(
            "OPC UA write returned uncertain status: {code}"
        )))
    } else {
        Err(write_status_error(code))
    }
}

/// 读取单节点指定属性，返回首个 DataValue（无结果返回 None）。
async fn read_attribute(
    session: &Session,
    node_id: &NodeId,
    attribute_id: AttributeId,
) -> Result<Option<DataValue>, opcua::types::Error> {
    let read_id = ReadValueId {
        node_id: node_id.clone(),
        attribute_id: attribute_id as u32,
        index_range: NumericRange::default(),
        data_encoding: QualifiedName::null(),
    };
    let values = session
        .read(&[read_id], TimestampsToReturn::Neither, 0.0)
        .await?;
    Ok(values.into_iter().next())
}

/// 推断写入目标类型：Value 类型 → DataType 属性 → 点位 `data_type` 配置。
async fn infer_write_type(
    session: &Session,
    node_id: &NodeId,
    point: &PointConfig,
) -> CollectorResult<WriteType> {
    // 1. 当前 Value 可读：直接按 Variant 类型（常规节点）
    let read_err = match read_attribute(session, node_id, AttributeId::Value).await {
        Ok(Some(dv)) => {
            let status_good = dv.status.is_none_or(|c| c.is_good());
            if status_good {
                if let Some(v) = dv.value.as_ref() {
                    if let Some(ty) = write_type_of_variant(v) {
                        return Ok(ty);
                    }
                }
            }
            // 记录首轮失败原因，后续若无法推断时如实回报
            match dv.status {
                Some(code) if !code.is_good() => Some(CollectorError::DeviceRejected(format!(
                    "OPC UA node cannot be read before write: {code}"
                ))),
                _ => Some(CollectorError::Unsupported(
                    "cannot determine OPC UA node data type from current value".into(),
                )),
            }
        }
        Ok(None) => Some(CollectorError::InvalidFrame(
            "OPC UA write pre-read returned no result".into(),
        )),
        // 传输层失败说明会话/链路异常，直接上报（写请求尚未下发）
        Err(e) => {
            return Err(CollectorError::IoError(format!(
                "OPC UA write pre-read failed: {e}"
            )))
        }
    };

    // 2. Value 不可读（典型：写-only 节点）：读节点声明的 DataType 属性
    if let Ok(Some(dv)) = read_attribute(session, node_id, AttributeId::DataType).await {
        if dv.status.is_none_or(|c| c.is_good()) {
            if let Some(Variant::NodeId(nid)) = dv.value.as_ref() {
                if let Some(ty) = write_type_of_node_id(nid) {
                    return Ok(ty);
                }
            }
        }
    }

    // 3. 回退点位配置的 data_type（写-only 节点应显式配置类型）
    if let Some(ty) = point
        .data_type
        .as_deref()
        .and_then(write_type_of_point_data_type)
    {
        return Ok(ty);
    }

    Err(read_err.unwrap_or_else(|| {
        CollectorError::Unsupported(
            "cannot determine OPC UA node data type: set point data_type for write-only nodes"
                .into(),
        )
    }))
}

impl OpcUaCollector {
    /// 写请求已下发后的错误统一转「结果未知」并计数（gateway_bus_write_uncertain_total）。
    ///
    /// 传输层/解析类错误由 `mark_write_uncertain_with` 转换并计数；已经是
    /// `WriteUncertain`（如服务端返回 Uncertain 状态码）时直接由本方法计数，
    /// 避免 `classify_write_uncertain` 不识别该变体导致漏计。
    pub(super) fn mark_uncertain(&self, e: CollectorError) -> CollectorError {
        match e {
            CollectorError::WriteUncertain(_) => {
                if let Some(m) = self.metrics.as_deref() {
                    m.inc_write_uncertain();
                }
                e
            }
            other => mark_write_uncertain_with(self.metrics.as_deref(), other),
        }
    }

    /// 写入单个点位：惰性建链 → 推断目标类型 → Write。
    ///
    /// 北向下发的是工程量/一次侧值，写回前经 [`prepare_write_raw_value`]
    /// 按读路径反向还原（scale/offset/变比），保证读写对称。
    ///
    /// 返回 Ok 仅当服务端对该节点返回 Good；服务端明确拒绝（非 Good 状态码）
    /// 属明确失败（`DeviceRejected` / `InvalidConfig`），Uncertain 属结果未知。
    pub(crate) async fn write_point(&self, point: &PointConfig, value: f64) -> CollectorResult<()> {
        let node_id = parse_node_id(&point.address)?;
        if !value.is_finite() {
            return Err(CollectorError::InvalidConfig(format!(
                "OPC UA write value {value} is not finite"
            )));
        }
        // C-11: 与 read 入口同口径，写前惰性建链
        // 建链失败时写请求尚未发出，属明确失败（不能按 IoError 误判为 WriteUncertain）
        if !self.is_connected() {
            self.connect().await.map_err(write_not_sent_error)?;
        }

        let guard = self.session.lock().await;
        // 未建链时写请求未发出：BusClosed 让写路径判为明确失败
        let Some(session) = guard.as_ref() else {
            return Err(CollectorError::BusClosed);
        };

        // 类型缓存：同一节点第二次起写入不再持锁预读 Value/DataType，降低写延迟
        // 与 session 锁占用；命中缓存直接编码，写失败按类型/节点错误失效重推。
        let cache_key = write_cache_key(point);
        let cached_type = self.write_types.lock().await.get(&cache_key).copied();
        let ty = match cached_type {
            Some(ty) => ty,
            None => {
                // 预读失败时写请求同样尚未下发：按明确失败上报，避免误判 WriteUncertain
                let inferred = infer_write_type(session, &node_id, point)
                    .await
                    .map_err(write_not_sent_error)?;
                let mut cache = self.write_types.lock().await;
                if cache.len() >= 1024 {
                    cache.clear();
                }
                cache.insert(cache_key.clone(), inferred);
                inferred
            }
        };
        let raw_value = prepare_write_raw_value(point, value)?;
        let variant = match encode_write_variant_for_type(ty, raw_value) {
            Ok(variant) => variant,
            Err(e) => {
                // 值域/整数校验失败可能源于缓存的类型已过期：失效缓存，下次重新推断
                self.write_types.lock().await.remove(&cache_key);
                return Err(e);
            }
        };
        let write_value = WriteValue {
            node_id,
            attribute_id: AttributeId::Value as u32,
            index_range: NumericRange::default(),
            value: DataValue {
                value: Some(variant),
                ..Default::default()
            },
        };
        let statuses = session.write(&[write_value]).await.map_err(|e| {
            self.mark_uncertain(CollectorError::IoError(format!(
                "OPC UA write request failed: {e}"
            )))
        })?;
        let status = statuses.first().copied().ok_or_else(|| {
            self.mark_uncertain(CollectorError::InvalidFrame(
                "OPC UA write returned no status code".into(),
            ))
        })?;
        match map_write_status(status) {
            Ok(()) => Ok(()),
            Err(e) => {
                // BadTypeMismatch / BadNodeIdUnknown 等类型或节点级拒绝（显式失败、未生效）：
                // 失效缓存使下次写重新推断，避免陈旧类型持续导致失败。
                if matches!(e, CollectorError::InvalidConfig(_)) {
                    self.write_types.lock().await.remove(&cache_key);
                }
                Err(self.mark_uncertain(e))
            }
        }
    }
}
