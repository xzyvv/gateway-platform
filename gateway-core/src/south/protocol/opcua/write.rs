//! `OpcUaCollector` 的写入实现：按节点当前值类型构造同类型 Variant，经 Write 服务下发。
//!
//! OPC UA 服务端按节点 DataType 严格校验写入值，类型不符直接返回 BadTypeMismatch。
//! 因此写前先读一次节点当前 Value 推断目标类型（与读路径的类型集合一致），
//! 整型写入先按位宽校验，拒绝越界/小数截断后再下发。

use opcua::types::{
    AttributeId, DataValue, NumericRange, QualifiedName, ReadValueId, StatusCode,
    TimestampsToReturn, Variant, WriteValue,
};

use crate::config::PointConfig;
use crate::south::protocol::{Collector, CollectorError, CollectorResult};

use super::frames::parse_node_id;
use super::OpcUaCollector;

/// 把 f64 转换成与节点当前值同类型的 Variant（纯函数，便于单测）。
///
/// - 数值类型按位宽转换，整型要求 `value` 为整数且不越界（拒绝静默截断）；
/// - Boolean 按 `!= 0` 转换；String 用十进制文本；
/// - 电流值缺失或类型不在支持列表内返回错误，绝不猜测类型硬写。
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
    let check_int = |min: f64, max: f64, ty: &str| -> CollectorResult<()> {
        if value.fract() != 0.0 || value < min || value > max {
            return Err(CollectorError::InvalidConfig(format!(
                "write value {value} out of range for OPC UA {ty}"
            )));
        }
        Ok(())
    };
    Ok(match v {
        Variant::Boolean(_) => Variant::Boolean(value != 0.0),
        Variant::SByte(_) => {
            check_int(i8::MIN as f64, i8::MAX as f64, "SByte")?;
            Variant::SByte(value as i8)
        }
        Variant::Byte(_) => {
            check_int(0.0, u8::MAX as f64, "Byte")?;
            Variant::Byte(value as u8)
        }
        Variant::Int16(_) => {
            check_int(i16::MIN as f64, i16::MAX as f64, "Int16")?;
            Variant::Int16(value as i16)
        }
        Variant::UInt16(_) => {
            check_int(0.0, u16::MAX as f64, "UInt16")?;
            Variant::UInt16(value as u16)
        }
        Variant::Int32(_) => {
            check_int(i32::MIN as f64, i32::MAX as f64, "Int32")?;
            Variant::Int32(value as i32)
        }
        Variant::UInt32(_) => {
            check_int(0.0, u32::MAX as f64, "UInt32")?;
            Variant::UInt32(value as u32)
        }
        Variant::Int64(_) => {
            check_int(i64::MIN as f64, i64::MAX as f64, "Int64")?;
            Variant::Int64(value as i64)
        }
        Variant::UInt64(_) => {
            check_int(0.0, u64::MAX as f64, "UInt64")?;
            Variant::UInt64(value as u64)
        }
        Variant::Float(_) => Variant::Float(value as f32),
        Variant::Double(_) => Variant::Double(value),
        Variant::String(_) => Variant::String(opcua::types::UAString::from(value.to_string())),
        other => {
            return Err(CollectorError::Unsupported(format!(
                "unsupported OPC UA write variant type: {:?}",
                other.type_id()
            )))
        }
    })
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

impl OpcUaCollector {
    /// 写入单个点位：惰性建链 → 读当前值推断类型 → Write。
    ///
    /// 返回 Ok 仅当服务端对该节点返回 Good；服务端明确拒绝（非 Good 状态码）
    /// 属明确失败（`DeviceRejected` / `InvalidConfig`），不会误报“结果未知”。
    pub(crate) async fn write_point(&self, point: &PointConfig, value: f64) -> CollectorResult<()> {
        let node_id = parse_node_id(&point.address)?;
        if !value.is_finite() {
            return Err(CollectorError::InvalidConfig(format!(
                "OPC UA write value {value} is not finite"
            )));
        }
        // C-11: 与 read 入口同口径，写前惰性建链
        if !self.is_connected() {
            self.connect().await?;
        }

        let guard = self.session.lock().await;
        let Some(session) = guard.as_ref() else {
            return Err(CollectorError::IoError(
                "OPC UA session not connected".into(),
            ));
        };

        let read_id = ReadValueId {
            node_id: node_id.clone(),
            attribute_id: AttributeId::Value as u32,
            index_range: NumericRange::default(),
            data_encoding: QualifiedName::null(),
        };
        let current = session
            .read(&[read_id], TimestampsToReturn::Neither, 0.0)
            .await
            .map_err(|e| CollectorError::IoError(format!("OPC UA write pre-read failed: {e}")))?;
        let current_dv = current.first().ok_or_else(|| {
            CollectorError::InvalidFrame("OPC UA write pre-read returned no result".into())
        })?;
        if let Some(code) = current_dv.status {
            if !code.is_good() {
                return Err(CollectorError::DeviceRejected(format!(
                    "OPC UA node cannot be read before write: {code}"
                )));
            }
        }

        let variant = encode_write_variant(current_dv, value)?;
        let write_value = WriteValue {
            node_id,
            attribute_id: AttributeId::Value as u32,
            index_range: NumericRange::default(),
            value: DataValue {
                value: Some(variant),
                ..Default::default()
            },
        };
        let statuses = session
            .write(&[write_value])
            .await
            .map_err(|e| CollectorError::IoError(format!("OPC UA write request failed: {e}")))?;
        let status = statuses.first().copied().ok_or_else(|| {
            CollectorError::InvalidFrame("OPC UA write returned no status code".into())
        })?;
        if status.is_good() {
            Ok(())
        } else {
            Err(write_status_error(status))
        }
    }
}
