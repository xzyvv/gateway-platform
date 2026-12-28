//! 点位级语义校验的单一来源。
//!
//! 手工点位（`GatewayConfig::validate_all`）、模板展开点位
//! （`validate_expanded_points`）、设备模板点位（`template::validate_template`）
//! 与 Web 点位写入口（`gateway-api` 的 `validate_point`）都调用
//! [`point_semantic_errors`]，不再各自维护一份字段阈值、协议分流或文案。
//!
//! 字段级 `validator` 仍负责 `PointConfig::validate()` 可直接触达的
//! `interval >= 1` / `timeout_ms` / `scale` / `ct_ratio` / `pt_ratio`；
//! `include_field_validators=false` 供 `validate_all` 避免与 validator 重复报错，
//! 其余路径（模板展开 / 模板点位 / API）传 `true` 一次补齐。

use crate::config::PointConfig;

use super::field::{
    point_address_num_error, point_byte_order_error, point_data_type_error,
    point_function_code_error, point_interval_error, point_modbus_span_error, point_ratio_error,
    point_register_count_error, point_scale_error, point_timeout_error,
};
use super::meter_di::{is_meter_protocol, meter_point_addressing_messages};

/// 点位规则上下文：只携带无法从 `PointConfig` 自身取得的协议方言信息。
#[derive(Debug, Clone, Copy)]
pub struct PointRuleContext {
    /// CJT188 数据标识位数（按总线方言 4/14）；`None` 表示未知方言（接受 4 或 14 位）。
    pub cjt188_di_digits_len: Option<usize>,
    /// 是否包含字段级 validator 已覆盖的 timeout / scale / ct_ratio / pt_ratio。
    pub include_field_validators: bool,
}

impl Default for PointRuleContext {
    fn default() -> Self {
        Self {
            cjt188_di_digits_len: None,
            include_field_validators: true,
        }
    }
}

/// 按总线方言构造 CJT188 DI 位数上下文（总线按 `port_name.trim()` 匹配）。
pub fn cjt188_di_len_for_bus(
    protocol: &str,
    bus_name: &str,
    buses: &[crate::config::BusConfig],
) -> Option<usize> {
    if !protocol.trim().eq_ignore_ascii_case("cjt188") {
        return None;
    }
    let variant = buses
        .iter()
        .find(|b| b.port_name.trim() == bus_name.trim())
        .and_then(|b| b.effective_variant());
    Some(super::meter_di::cjt188_di_digits_len(variant.as_deref()))
}

/// 返回点位全部语义错误（不含 `point 'id'` 前缀，调用方按上下文加定位）。
///
/// 覆盖：周期、Modbus 寻址/寄存器数/地址区间、数据类型、字节序、功能码、
/// 表计 DI/地址、公式、写入上下限、单位、上报策略，以及（按需）超时/倍率/变比。
pub fn point_semantic_errors(p: &PointConfig, ctx: &PointRuleContext) -> Vec<String> {
    let mut errs = Vec::new();

    if let Some(msg) = point_interval_error(p.interval) {
        errs.push(msg);
    }
    if ctx.include_field_validators {
        if let Some(ms) = p.timeout_ms {
            if let Some(msg) = point_timeout_error(ms) {
                errs.push(msg);
            }
        }
        if let Some(msg) = point_scale_error(p.scale) {
            errs.push(msg);
        }
        for (label, ratio) in [("ct_ratio", p.ct_ratio), ("pt_ratio", p.pt_ratio)] {
            if let Some(r) = ratio {
                if let Some(msg) = point_ratio_error(label, r) {
                    errs.push(msg);
                }
            }
        }
    }
    if let Some(msg) = point_address_num_error(&p.protocol, p.address_num) {
        errs.push(msg);
    }
    if let Some(msg) = point_register_count_error(&p.protocol, p.register_count) {
        errs.push(msg);
    }
    if let Some(msg) = point_modbus_span_error(p) {
        errs.push(msg);
    }
    if let Some(msg) = point_data_type_error(&p.protocol, p.data_type.as_deref()) {
        errs.push(msg);
    }
    if let Some(msg) = point_byte_order_error(&p.protocol, p.byte_order.as_deref()) {
        errs.push(format!(
            "byte_order '{}' 非法：{}",
            p.byte_order.as_deref().unwrap_or("").trim(),
            msg
        ));
    }
    if let Some(msg) = point_function_code_error(&p.protocol, p.function_code) {
        errs.push(msg);
    }
    if p.enabled && is_meter_protocol(&p.protocol) {
        errs.extend(meter_point_addressing_messages(p, ctx.cjt188_di_digits_len));
    }
    if let Some(f) = p
        .formula
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Err(e) = crate::engine::formula::validate_formula_syntax(f) {
            errs.push(format!("formula 非法：{e}"));
        }
    }
    if let (Some(min), Some(max)) = (p.write_min, p.write_max) {
        if !min.is_finite() || !max.is_finite() {
            errs.push("写入上下限必须是有限数值".to_string());
        } else if min > max {
            errs.push(format!(
                "写入范围非法：write_min {} > write_max {}",
                min, max
            ));
        }
    }
    if let Some(unit) = p.unit.as_deref() {
        if let Err(msg) = crate::config::validate_unit(unit) {
            errs.push(format!("unit: {msg}"));
        }
    }
    if let Some(policy) = &p.report_policy {
        errs.extend(policy.semantic_errors(&format!("point '{}' report_policy", p.id)));
    }
    errs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(protocol: &str) -> PointConfig {
        PointConfig {
            id: "p1".into(),
            bus: "b1".into(),
            protocol: protocol.into(),
            address: "1".into(),
            interval: 10,
            scale: 1.0,
            ..Default::default()
        }
    }

    /// 同一非法点位在手工/展开/模板/API 共用的规则函数下得到同一组错误，
    /// 防止某条路径漏掉字段校验（如展开点位此前不查 scale/write 范围）。
    #[test]
    fn shared_point_rules_cover_all_paths() {
        let mut p = point("modbus");
        p.address_num = Some(65535);
        p.data_type = Some("f32".into());
        p.scale = 0.0;
        p.write_min = Some(10.0);
        p.write_max = Some(1.0);
        p.unit = Some(" V ".into());

        let errs = point_semantic_errors(&p, &PointRuleContext::default());
        for needle in ["scale", "越界", "write_min", "unit"] {
            assert!(
                errs.iter().any(|e| e.contains(needle)),
                "缺少 {needle} 规则错误：{errs:?}"
            );
        }

        // validate_all 传 include_field_validators=false，避免与 validator 重复报 scale
        let manual_ctx = PointRuleContext {
            include_field_validators: false,
            ..Default::default()
        };
        let manual_errs = point_semantic_errors(&p, &manual_ctx);
        assert!(!manual_errs.iter().any(|e| e.contains("scale")));
        assert!(manual_errs.iter().any(|e| e.contains("越界")));
    }

    #[test]
    fn cjt188_di_len_uses_effective_bus_variant() {
        let buses = vec![crate::config::BusConfig {
            port_name: "b1".into(),
            protocol: "cjt188".into(),
            variant: Some("2004".into()),
            ..Default::default()
        }];
        assert_eq!(cjt188_di_len_for_bus("cjt188", "b1", &buses), Some(4));
        assert_eq!(cjt188_di_len_for_bus("cjt188", "b2", &buses), Some(14));
        assert_eq!(cjt188_di_len_for_bus("dlt645", "b1", &buses), None);
    }
}
