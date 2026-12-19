//! HTTP Webhook 北向上报配置
//!
//! 工业网关除 MQTT 外，支持通过 HTTP POST 将采集数据推送到第三方平台。
//! 适用于无 MQTT broker、直接对接企业 API 的场景。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::PayloadOptFields;

/// HTTP Webhook 上报配置
#[derive(Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct WebhookConfig {
    /// 是否启用 Webhook 上报
    #[serde(default)]
    pub enabled: bool,

    /// 上报目标 URL（支持 http/https）
    pub url: String,

    /// 自定义请求头（如 Authorization、X-Gateway-Id 等）
    #[serde(default)]
    pub headers: HashMap<String, String>,

    /// 请求超时时间（秒），默认 10
    #[serde(default = "default_timeout")]
    #[ts(type = "number")]
    pub timeout_secs: u64,

    /// 单次上报最大数据条数，默认 100
    #[serde(default = "default_batch_size")]
    pub batch_size: usize,

    /// 上报间隔（毫秒），默认 1000
    #[serde(default = "default_interval")]
    #[ts(type = "number")]
    pub interval_ms: u64,

    /// 单条消息最大重试次数，默认 8。
    ///
    /// r15-WH2：历史实现忽略本字段、硬编码 8；默认值保持 8 以确保升级后
    /// 行为不变，但现已真正生效——配置 3 就只重试 3 次。
    #[serde(default = "default_retries")]
    pub max_retries: u32,

    /// 上送报文的网关标识（`gwId`），默认与启用的 MQTT 目标客户端 ID 保持一致。
    #[serde(default)]
    pub gateway_id: String,

    /// JSON 报文可选字段开关（数据格式页勾选，默认全部输出）。
    #[serde(default)]
    pub opt_fields: PayloadOptFields,
}

fn default_timeout() -> u64 {
    10
}
fn default_batch_size() -> usize {
    100
}
fn default_interval() -> u64 {
    1000
}
fn default_retries() -> u32 {
    8
}

/// `headers` 常装 Authorization 等凭据，不得随 `{:?}` 进入日志。
impl std::fmt::Debug for WebhookConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        crate::config::fmt_redacted_debug(self, f)
    }
}

impl Default for WebhookConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            url: String::new(),
            headers: HashMap::new(),
            timeout_secs: default_timeout(),
            batch_size: default_batch_size(),
            interval_ms: default_interval(),
            max_retries: default_retries(),
            gateway_id: String::new(),
            opt_fields: PayloadOptFields::default(),
        }
    }
}
