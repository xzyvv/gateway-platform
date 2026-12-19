//! 核心基础设施模块
//!
//! 汇聚日志、指标、错误类型等跨模块共享的基础设施；监控与可观测性见 `monitor` 子模块。

pub mod alarm;
pub mod alarm_rules;
pub mod audit;
pub mod bus;
pub mod codec;
pub mod error;
pub mod formula;
pub mod history;
pub mod logging;
pub mod metrics;
pub mod model;
pub mod monitor;
pub mod ports;
pub mod priority;
pub mod quality_rule_port;
pub mod shutdown;
pub mod supervision;
pub mod write;

/// 重新导出 Diagnostics 便于外部使用
pub use monitor::remote_diag::Diagnostics;

/// 历史 / 趋势查询的共享数据类型（上提至 engine 中立层，供 web/api 白名单引用）
pub use history::{HistoryQueryResult, HistorySample, TrendBucket};
