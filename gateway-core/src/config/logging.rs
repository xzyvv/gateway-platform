//! 运行日志配置（§系统配置）
//!
//! 仅包含可在运行期调整的日志级别；文件路径 / 输出端仍由环境变量控制
//! （`RUST_LOG` / `GATEWAY_LOG_STDERR`）。配置保存后由配置热更路径调用
//! [`crate::engine::logging::set_log_level`] 实时生效，无需重启。

use serde::{Deserialize, Serialize};

/// 允许的日志级别（小写归一后比较）
pub const VALID_LOG_LEVELS: &[&str] = &["trace", "debug", "info", "warn", "error"];

pub fn default_log_level() -> String {
    "info".to_string()
}

/// 日志分节
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct LoggingConfig {
    /// 运行日志级别：trace / debug / info / warn / error
    #[serde(default = "default_log_level")]
    pub level: String,
}

impl Default for LoggingConfig {
    fn default() -> Self {
        Self {
            level: default_log_level(),
        }
    }
}

impl LoggingConfig {
    /// 语义校验：仅允许已知级别（大小写不敏感）。
    pub fn semantic_errors(&self) -> Vec<String> {
        let lv = self.level.trim().to_ascii_lowercase();
        if VALID_LOG_LEVELS.contains(&lv.as_str()) {
            Vec::new()
        } else {
            vec![format!(
                "logging.level 必须是 {} 之一，当前 \"{}\"",
                VALID_LOG_LEVELS.join(" / "),
                self.level
            )]
        }
    }
}
