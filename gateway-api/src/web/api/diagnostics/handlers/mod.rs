//! 诊断 handler 聚合
//!
//! 路由：
//! - GET  /api/diagnostics/bus-load                -> list_bus_loads
//! - GET  /api/diagnostics/stats                   -> get_stats_report
//! - GET  /api/diagnostics/gateway                 -> get_gateway_diag
//! - GET  /api/diagnostics/logs/download           -> download_logs
//! - GET  /api/diagnostics/logs/archives           -> list_log_archives
//!
//! 第 3 批冗余收口：schedule-optimize / schedule-timeline 只读观测接口已删除。
//! 抓包已统一到 `/api/protocol-tools/packet-capture/*`（单一实现，含结构化解析、
//! 设备归属、配对与真正的清空）；原 `/api/diagnostics/capture/*` 双实现已删除。

pub mod bus_load;
pub mod gateway_diag;
pub mod log_download;
pub mod stats;
pub mod trend;

pub(crate) use bus_load::*;
pub(crate) use gateway_diag::*;
pub(crate) use log_download::*;
pub(crate) use stats::*;
pub(crate) use trend::*;
