//! API System handlers

// 重新导出父模块（system）的导入，供子 handler 通过 use super::* 引用
pub(crate) use super::*;

pub mod certificates;
pub mod config;
pub mod connectivity;
pub mod mqtt_command;
pub mod north_targets;
pub mod ota_ntp;
pub mod settings;
pub mod status;
pub mod watchdog;

// 将 config/status 子模块的 handler 函数提升到 handlers 命名空间
pub(crate) use certificates::*;
pub(crate) use config::*;
pub(crate) use connectivity::*;
pub(crate) use mqtt_command::*;
pub(crate) use north_targets::*;
pub(crate) use ota_ntp::*;
pub(crate) use settings::*;
pub(crate) use status::*;
pub(crate) use watchdog::*;
