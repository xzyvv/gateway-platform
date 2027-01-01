//! 北向 JSON 报文字段口径（与前端「数据格式」页的可选字段勾选一一对应）
//!
//! 报文分必需 / 可选两类：
//! - 必需字段（`version/gateway_id/device_id/msg_type/seq/sent_at_ms` 与测点
//!   `point_id/point_value/point_status/sampled_at_ms`）始终输出，不可关闭；
//! - 可选字段由 [`PayloadOptFields`] 控制是否输出；其中可读 ISO 时间
//!   `sent_at_iso` / `sampled_at_iso` 默认关闭，其余默认开启。
//!
//! 北向目标页把勾选状态保存在 `north_targets[].opts[proto].optFields`，
//! 由 [`super::north_targets::apply_effective_north_targets`] 映射到
//! `mqtt.opt_fields` / `webhook.opt_fields` 运行配置，上送时按此开关裁剪字段。

use serde::{Deserialize, Serialize};
use serde_json::Value;

fn default_true() -> bool {
    true
}

/// 北向数据报文可选字段开关（可读 ISO 时间默认关闭，其余默认输出）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct PayloadOptFields {
    /// 顶层 `device_name`（设备名）
    #[serde(default = "default_true")]
    pub dev_name: bool,
    /// 顶层 `latest`（实时值 / 补传标记）
    #[serde(default = "default_true")]
    pub latest: bool,
    /// 顶层 `sent_at_iso`（可读发送时间，默认关闭）
    #[serde(default)]
    pub send_ts: bool,
    /// 测点 `point_name`（测点名）
    #[serde(default = "default_true")]
    pub point_name: bool,
    /// 测点 `unit`（单位）
    #[serde(default = "default_true")]
    pub unit: bool,
    /// 测点 `sampled_at_iso`（可读采集时间，默认关闭）
    #[serde(default)]
    pub sample_ts: bool,
    /// 测点 `quality` / `quality_reason`（质量戳随 quality 同进同出）
    #[serde(default = "default_true")]
    pub quality: bool,
}

impl Default for PayloadOptFields {
    fn default() -> Self {
        Self {
            dev_name: true,
            latest: true,
            send_ts: false,
            point_name: true,
            unit: true,
            sample_ts: false,
            quality: true,
        }
    }
}

impl PayloadOptFields {
    /// 从北向目标的 `opts[proto].optFields` 解析（前端配置键）。
    ///
    /// 缺省或缺失的键按默认值处理：可读 ISO 时间默认关闭，其余默认开启，
    /// 与前端 `fwOptFields` 的默认口径一致。
    pub fn from_target_value(v: Option<&Value>) -> Self {
        let mut out = Self::default();
        let Some(obj) = v.and_then(Value::as_object) else {
            return out;
        };
        let read = |key: &str| obj.get(key).and_then(Value::as_bool);
        if let Some(b) = read("devName") {
            out.dev_name = b;
        }
        if let Some(b) = read("latest") {
            out.latest = b;
        }
        if let Some(b) = read("sendTs") {
            out.send_ts = b;
        }
        if let Some(b) = read("pointName") {
            out.point_name = b;
        }
        if let Some(b) = read("unit") {
            out.unit = b;
        }
        if let Some(b) = read("sampleTs") {
            out.sample_ts = b;
        }
        if let Some(b) = read("quality") {
            out.quality = b;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_opt_fields_uses_defaults() {
        assert_eq!(
            PayloadOptFields::from_target_value(None),
            PayloadOptFields::default()
        );
        let parsed = PayloadOptFields::from_target_value(Some(&json!({})));
        assert_eq!(parsed, PayloadOptFields::default());
    }

    #[test]
    fn parses_target_flags_and_applies_defaults_for_missing_keys() {
        let parsed = PayloadOptFields::from_target_value(Some(&json!({
            "devName": false,
            "latest": false,
            "sendTs": false,
            "pointName": false,
            "unit": false,
            "sampleTs": false,
            "quality": false
        })));
        assert_eq!(
            parsed,
            PayloadOptFields {
                dev_name: false,
                latest: false,
                send_ts: false,
                point_name: false,
                unit: false,
                sample_ts: false,
                quality: false,
            }
        );

        let partial = PayloadOptFields::from_target_value(Some(&json!({"unit": false})));
        assert!(!partial.unit);
        assert!(partial.dev_name && partial.point_name && partial.quality);
        assert!(
            !partial.send_ts && !partial.sample_ts,
            "可读 ISO 时间默认关闭"
        );
    }
}
