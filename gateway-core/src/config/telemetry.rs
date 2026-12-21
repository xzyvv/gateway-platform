//! 可观测性/遥测配置（§2.3 OTel 全栈接入）
//!
//! 配置 OTLP trace + metrics 远程导出。
//! 所有字段可选，不启用时零开销——编译期 feature gate 控制是否引入 OTel SDK。
//! 环境变量 OTEL_* 仍可覆盖 config 值，优先级：env > config > default。

use serde::{Deserialize, Serialize};
use validator::Validate;

/// 遥测配置（§2.3 OTel 全栈接入）
///
/// 不启用时（None 或 enabled=false）仅走本地 JSON 日志 + Prometheus /api/metrics，
/// 不影响现有行为。启用后叠加 OTLP 远程导出（trace + metrics）。
///
/// 配置示例：
/// ```json
/// "telemetry": {
///   "enabled": true,
///   "otlp_endpoint": "http://collector:4317",
///   "service_name": "gateway-01",
///   "sample_ratio": 0.5,
///   "metrics_interval_secs": 15
/// }
/// ```
#[derive(
    Debug, Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS,
)]
#[ts(export)]
pub struct TelemetryConfig {
    /// 是否启用 OTLP 远程导出
    #[serde(default)]
    pub enabled: bool,

    /// OTLP gRPC 端点（如 "http://localhost:4317"）
    #[serde(default = "default_otlp_endpoint")]
    pub otlp_endpoint: String,

    /// 服务名（出现在 Jaeger/Tempo 的 service 列）
    #[serde(default = "default_service_name")]
    pub service_name: String,

    /// 采样率（0.0~1.0，1.0=全量采样）
    #[serde(default = "default_sample_ratio")]
    #[ts(type = "number")]
    pub sample_ratio: f64,

    /// OTLP metrics 导出间隔（秒）
    #[serde(default = "default_metrics_interval")]
    #[ts(type = "number")]
    pub metrics_interval_secs: u64,
}

fn default_otlp_endpoint() -> String {
    "http://localhost:4317".into()
}

fn default_service_name() -> String {
    "gateway-core".into()
}

fn default_sample_ratio() -> f64 {
    1.0
}

fn default_metrics_interval() -> u64 {
    15
}

impl Default for TelemetryConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            otlp_endpoint: default_otlp_endpoint(),
            service_name: default_service_name(),
            sample_ratio: default_sample_ratio(),
            metrics_interval_secs: default_metrics_interval(),
        }
    }
}

impl TelemetryConfig {
    /// 启停期语义校验（仅启用时生效，避免未启用的历史配置被误拦）。
    ///
    /// `metrics_interval_secs` 运行期虽 clamp 到 1..=3600，但配置期也应提示/拒绝
    /// 明显错误值；端点与 service_name 也需基本合法性，避免启动后 OTel 静默降级。
    pub fn semantic_errors(&self) -> Vec<String> {
        if !self.enabled {
            return Vec::new();
        }
        let mut errs = Vec::new();
        let endpoint = self.otlp_endpoint.trim();
        if endpoint.is_empty() {
            errs.push("telemetry.otlp_endpoint 启用时不能为空".to_string());
        } else if endpoint
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        {
            errs.push(format!(
                "telemetry.otlp_endpoint 不能包含空白或控制字符，当前 \"{}\"",
                self.otlp_endpoint
            ));
        } else if !(endpoint.starts_with("http://") || endpoint.starts_with("https://")) {
            errs.push(format!(
                "telemetry.otlp_endpoint 必须以 http:// 或 https:// 开头，当前 \"{}\"",
                self.otlp_endpoint
            ));
        }
        if self.service_name.trim().is_empty() {
            errs.push("telemetry.service_name 启用时不能为空".to_string());
        }
        if !(1..=3600).contains(&self.metrics_interval_secs) {
            errs.push(format!(
                "telemetry.metrics_interval_secs 必须在 1..=3600 之间，当前 {}",
                self.metrics_interval_secs
            ));
        }
        errs
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semantic_errors_validate_enabled_telemetry_fields() {
        let mut cfg = TelemetryConfig {
            enabled: true,
            ..Default::default()
        };
        assert!(
            cfg.semantic_errors().is_empty(),
            "{:?}",
            cfg.semantic_errors()
        );

        cfg.otlp_endpoint = "collector:4317".into();
        cfg.service_name = "   ".into();
        cfg.metrics_interval_secs = 0;
        let errs = cfg.semantic_errors();
        assert!(errs.iter().any(|e| e.contains("otlp_endpoint")), "{errs:?}");
        assert!(errs.iter().any(|e| e.contains("service_name")), "{errs:?}");
        assert!(
            errs.iter().any(|e| e.contains("metrics_interval_secs")),
            "{errs:?}"
        );

        // 未启用时不拦历史脏值
        cfg.enabled = false;
        assert!(cfg.semantic_errors().is_empty());
    }
}
