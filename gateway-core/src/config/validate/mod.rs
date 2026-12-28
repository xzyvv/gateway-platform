//! 配置校验（§3.1）—— 按职责拆分为三个子模块：
//!
//! - [`field`]：字段级校验器（波特率 / MQTT topic / QoS / 字节序 / 功能码 / 对端地址等），
//!   供各配置结构体的 `#[validate(...)]` 属性直接引用；
//! - [`gate`]：启停期门禁 `GatewayConfig::validate_all` 及其交叉规则，
//!   失败即 fail-fast，阻止无效配置启动；
//! - [`report`]：Web `POST /api/config/validate` 的完整校验报告（只读检查，不阻断启动）。
//!
//! 对外路径保持不变：`config/mod.rs` 通过 `pub(crate) use validate::*;` 继续把
//! `validate_*` 函数暴露给 `bus` / `mqtt` / `point` 等子模块，调用方无需改动。

mod field;
mod gate;
mod meter_di;
mod point_rules;
mod report;

pub use gate::{
    validate_collection_config, validate_expanded_addressing, validate_expanded_points,
    validate_virtual_point_id_collisions,
};
pub(crate) use meter_di::{cjt188_di_digits_len, is_meter_protocol, meter_point_addressing_errors};
pub use meter_di::{
    find_data_id_conflict, find_increased_data_id_conflicts, increased_data_id_keys,
    meter_addressing_changed, meter_data_id_format_error, modbus_addressing_key,
    normalize_meter_data_id, MeterDataIdConflict, POINT_DATA_ID_DUP,
};
pub use point_rules::{cjt188_di_len_for_bus, point_semantic_errors, PointRuleContext};
pub use report::ConfigValidationIssue;
// 字段合法值清单对外公开：Web `GET /api/point-fields` 直接下发，前端不再自维护一份
pub use field::{
    point_address_num_error, point_byte_order_error, point_data_type_error,
    point_function_code_error, point_interval_error, point_ratio_error, point_register_count_error,
    point_scale_error, point_timeout_error, DATA_TYPE_NAMES, VALID_BYTE_ORDERS,
};

#[allow(unused_imports)]
pub(crate) use field::*;
