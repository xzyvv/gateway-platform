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

    /// 报警回调地址（完整 URL，来自北向目标「报警回调路径」）；为空时复用 `url`。
    /// 报警事件走独立 outbox 队列（protocol='http_alarm'），与数据面互不干扰。
    #[serde(default)]
    pub alarm_url: Option<String>,

    /// HTTP 请求方法（POST / PUT），默认 POST
    #[serde(default = "default_method")]
    pub method: String,

    /// HTTPS 自定义 CA 证书路径（PEM/DER）；仅 TLS 标签为「HTTPS · 自定义 CA」时生效
    #[serde(default)]
    pub tls_ca_cert_path: Option<String>,

    /// TLS 双向认证客户端证书路径（PEM）；仅「HTTPS · 双向认证」时使用
    #[serde(default)]
    pub client_cert_path: Option<String>,

    /// TLS 双向认证客户端私钥路径（PEM）；仅「HTTPS · 双向认证」时使用
    #[serde(default)]
    pub client_key_path: Option<String>,

    /// 成功响应体判定（`字段==值`，如 `code==0`）：2xx 后进一步校验 JSON 响应体；
    /// 为空时仅按 HTTP 2xx 判定成功
    #[serde(default)]
    pub success_body_match: Option<String>,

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

    /// 单条消息最大发送尝试次数（含首次），默认 8。
    ///
    /// r15-WH2：历史实现忽略本字段、硬编码 8；默认值保持 8 以确保升级后
    /// 行为不变，但现已真正生效——配置 3 表示最多尝试 3 次（含首次）。
    /// 配置 0 表示不重试，但仍执行首次发送（内部按至少 1 次尝试处理）。
    #[serde(default = "default_retries")]
    pub max_retries: u32,

    /// 上送报文的网关标识（`gwId`），默认与启用的 MQTT 目标客户端 ID 保持一致。
    #[serde(default)]
    pub gateway_id: String,

    /// JSON 报文可选字段开关（数据格式页勾选，默认全部输出）。
    #[serde(default)]
    pub opt_fields: PayloadOptFields,
}

impl WebhookConfig {
    /// 启停期语义校验（仅 `enabled` 时生效）。
    ///
    /// 此前整个分节没有任何校验：`timeout_secs=0` 会让每个请求立即超时、
    /// 上报全部失败并在重试耗尽后删除 outbox 行（静默丢数）；`batch_size=0`
    /// 与 `interval_ms=0` 只靠运行时 clamp 兜底，行为与配置不符；`max_retries`
    /// 无上限则可能让单条消息长期占用重试队列。此处与运行时 clamp 对齐，
    /// 在落盘/启动前给出可读错误。
    pub fn semantic_errors(&self) -> Vec<String> {
        if !self.enabled {
            return Vec::new();
        }
        let mut errs = Vec::new();
        let url = self.url.trim();
        if url.is_empty() {
            errs.push("webhook.url: 启用 Webhook 时不能为空".to_string());
        } else if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
            errs.push(format!(
                "webhook.url: 不能包含空白或控制字符，当前 \"{url}\""
            ));
        } else if !(url.starts_with("http://") || url.starts_with("https://")) {
            errs.push(format!(
                "webhook.url: 必须以 http:// 或 https:// 开头，当前 \"{url}\""
            ));
        } else if url.len() > 2048 {
            errs.push("webhook.url: 长度不能超过 2048".to_string());
        }
        if !(1..=300).contains(&self.timeout_secs) {
            errs.push(format!(
                "webhook.timeout_secs: 必须在 1..=300 秒，当前 {}",
                self.timeout_secs
            ));
        }
        if !(1..=1000).contains(&self.batch_size) {
            errs.push(format!(
                "webhook.batch_size: 必须在 1..=1000，当前 {}",
                self.batch_size
            ));
        }
        if !(1..=600_000).contains(&self.interval_ms) {
            errs.push(format!(
                "webhook.interval_ms: 必须在 1..=600000 毫秒，当前 {}",
                self.interval_ms
            ));
        }
        if self.max_retries > 100 {
            errs.push(format!(
                "webhook.max_retries: 不能超过 100，当前 {}",
                self.max_retries
            ));
        }
        if let Some(alarm_url) = self
            .alarm_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if alarm_url
                .chars()
                .any(|c| c.is_whitespace() || c.is_control())
            {
                errs.push(format!(
                    "webhook.alarm_url: 不能包含空白或控制字符，当前 \"{alarm_url}\""
                ));
            } else if !(alarm_url.starts_with("http://") || alarm_url.starts_with("https://")) {
                errs.push(format!(
                    "webhook.alarm_url: 必须以 http:// 或 https:// 开头，当前 \"{alarm_url}\""
                ));
            } else if alarm_url.len() > 2048 {
                errs.push("webhook.alarm_url: 长度不能超过 2048".to_string());
            }
        }
        let cert = self
            .client_cert_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let key = self
            .client_key_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if cert.is_some() != key.is_some() {
            errs.push(
                "webhook.client_cert_path/client_key_path: TLS 双向认证必须同时填写客户端证书与私钥路径"
                    .to_string(),
            );
        }
        if self.method != "POST" && self.method != "PUT" {
            errs.push(format!(
                "webhook.method: 仅支持 POST / PUT，当前 \"{}\"",
                self.method
            ));
        }
        if let Some(expr) = self.success_body_match.as_deref() {
            let expr = expr.trim();
            if !expr.is_empty() {
                let valid = expr
                    .split_once("==")
                    .is_some_and(|(field, val)| !field.trim().is_empty() && !val.trim().is_empty());
                if !valid {
                    errs.push(format!(
                        "webhook.success_body_match: 格式应为「字段==值」，当前 \"{expr}\""
                    ));
                }
            }
        }
        errs
    }
}

fn default_timeout() -> u64 {
    10
}

fn default_method() -> String {
    "POST".to_string()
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
            alarm_url: None,
            method: default_method(),
            tls_ca_cert_path: None,
            client_cert_path: None,
            client_key_path: None,
            success_body_match: None,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_url_rejects_whitespace_and_control_chars() {
        let mut cfg = WebhookConfig {
            enabled: true,
            url: "http://example.com/hook".into(),
            ..Default::default()
        };
        assert!(
            cfg.semantic_errors().is_empty(),
            "{:?}",
            cfg.semantic_errors()
        );

        cfg.url = "http://example.com/a b".into();
        assert!(
            cfg.semantic_errors()
                .iter()
                .any(|e| e.contains("空白或控制字符")),
            "{:?}",
            cfg.semantic_errors()
        );
        cfg.url = "http://example.com/a\nb".into();
        assert!(cfg
            .semantic_errors()
            .iter()
            .any(|e| e.contains("空白或控制字符")));
    }
}
