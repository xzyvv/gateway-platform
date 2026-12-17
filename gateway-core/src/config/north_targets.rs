//! 北向多目标配置（`/api/north/targets`、`/api/north/presets`）
//!
//! 前端「北向配置」页的完整目标模型（`fwTargets`）与场景预设（`fwPresets` 自定义项）
//! 原样持久化在配置中；运行时按「先落盘 + 单目标生效」策略：取第一条启用的 MQTT
//! 目标与第一条启用的 Webhook 目标映射到现有 `mqtt` / `webhook` 运行配置节，
//! 其余目标仅保存不运行（前端页面标注实际生效目标）。

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// 前端目标端口可能是字符串或数字：统一按字符串接收
fn de_stringish<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Option::<Value>::deserialize(deserializer)?;
    Ok(match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s,
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    })
}

fn de_host<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    de_stringish(deserializer)
}

/// 北向上送目标（字段与前端 fwTargets 对象对齐）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct NorthTargetConfig {
    #[serde(default)]
    pub name: String,
    /// MQTT / Webhook
    #[serde(default)]
    pub proto: String,
    #[serde(default, deserialize_with = "de_host")]
    pub host: String,
    #[serde(default, deserialize_with = "de_stringish")]
    pub port: String,
    #[serde(default)]
    pub on: bool,
    /// 展示状态（连接态由运行时另行上报，此字段仅保留前端模型形状）
    #[serde(default)]
    pub state: String,
    /// 协议参数：{ MQTT: {...}, Webhook: {...} }
    #[serde(default)]
    #[ts(type = "Record<string, unknown>")]
    pub opts: Value,
    /// 发送参数（超时 / 重试 / 测点节奏）
    #[serde(default)]
    #[ts(type = "Record<string, unknown>")]
    pub send: Value,
    /// 上送规则列表（数据点规则 / 报警事件规则）
    #[serde(default)]
    #[ts(type = "unknown[]")]
    pub rules: Vec<Value>,
}

impl Default for NorthTargetConfig {
    fn default() -> Self {
        Self {
            name: String::new(),
            proto: "MQTT".to_string(),
            host: String::new(),
            port: String::new(),
            on: false,
            state: "待连接".to_string(),
            opts: Value::Object(Default::default()),
            send: Value::Object(Default::default()),
            rules: Vec::new(),
        }
    }
}

/// 北向场景预设（前端自定义预设持久化；内置预设仍随前端代码版本走）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct NorthPresetConfig {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub proto: String,
    #[serde(default, deserialize_with = "de_host")]
    pub host: String,
    #[serde(default, deserialize_with = "de_stringish")]
    pub port: String,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    #[ts(type = "Record<string, unknown>")]
    pub opts: Value,
    #[serde(default)]
    #[ts(type = "Record<string, unknown>")]
    pub send: Value,
}

impl Default for NorthPresetConfig {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            proto: "MQTT".to_string(),
            host: String::new(),
            port: String::new(),
            builtin: false,
            note: String::new(),
            opts: Value::Object(Default::default()),
            send: Value::Object(Default::default()),
        }
    }
}

/// 北向目标 / 预设数量上限（防御异常大配置拖慢热重载）
pub const MAX_NORTH_TARGETS: usize = 32;
pub const MAX_NORTH_PRESETS: usize = 64;

fn valid_port(port: &str) -> bool {
    !port.trim().is_empty() && port.trim().parse::<u16>().map(|p| p > 0).unwrap_or(false)
}

/// 校验北向目标（空列表表示合法）。
pub fn validate_north_targets(targets: &[NorthTargetConfig]) -> Vec<String> {
    let mut errors = Vec::new();
    if targets.len() > MAX_NORTH_TARGETS {
        errors.push(format!(
            "north_targets 最多 {MAX_NORTH_TARGETS} 个目标，当前 {}",
            targets.len()
        ));
    }
    let mut seen = std::collections::HashSet::new();
    for (i, t) in targets.iter().enumerate() {
        let tag = if t.name.trim().is_empty() {
            format!("north_targets[{i}]")
        } else {
            format!("north_targets[{i}] (\"{}\")", t.name)
        };
        if t.name.trim().is_empty() {
            errors.push(format!("{tag}.name 不能为空"));
        } else if !seen.insert(t.name.trim().to_string()) {
            errors.push(format!("{tag}.name 重复：目标名称必须唯一"));
        }
        if t.proto != "MQTT" && t.proto != "Webhook" {
            errors.push(format!(
                "{tag}.proto 必须是 MQTT 或 Webhook，当前 \"{}\"",
                t.proto
            ));
            continue;
        }
        if t.on {
            if t.host.trim().is_empty() {
                errors.push(format!("{tag}.host 启用时不能为空"));
            }
            if !valid_port(&t.port) {
                errors.push(format!("{tag}.port 启用时必须是 1~65535 的端口号"));
            }
            if t.proto == "MQTT" {
                let topic = t
                    .opts
                    .get("MQTT")
                    .and_then(|o| o.get("topic"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if topic.trim().is_empty() {
                    errors.push(format!("{tag} 启用时 MQTT 发布主题不能为空"));
                } else if topic.contains('#') || topic.contains('+') {
                    errors.push(format!("{tag} 的 MQTT 发布主题不能包含通配符 # 或 +"));
                }
            } else {
                let path = t
                    .opts
                    .get("Webhook")
                    .and_then(|o| o.get("path"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !path.starts_with('/') {
                    errors.push(format!("{tag} 启用时 Webhook 回调路径必须以 / 开头"));
                }
            }
        }
    }
    errors
}

/// 校验北向场景预设（空列表表示合法）。
pub fn validate_north_presets(presets: &[NorthPresetConfig]) -> Vec<String> {
    let mut errors = Vec::new();
    if presets.len() > MAX_NORTH_PRESETS {
        errors.push(format!(
            "north_presets 最多 {MAX_NORTH_PRESETS} 个预设，当前 {}",
            presets.len()
        ));
    }
    let mut seen_id = std::collections::HashSet::new();
    let mut seen_name = std::collections::HashSet::new();
    for (i, p) in presets.iter().enumerate() {
        let tag = if p.id.trim().is_empty() {
            format!("north_presets[{i}]")
        } else {
            format!("north_presets[{i}] (\"{}\")", p.id)
        };
        if p.id.trim().is_empty() {
            errors.push(format!("{tag}.id 不能为空"));
        } else if !seen_id.insert(p.id.trim().to_string()) {
            errors.push(format!("{tag}.id 重复"));
        }
        if p.name.trim().is_empty() {
            errors.push(format!("{tag}.name 不能为空"));
        } else if !seen_name.insert(p.name.trim().to_string()) {
            errors.push(format!("{tag}.name 重复：预设名称必须唯一"));
        }
        if p.proto != "MQTT" && p.proto != "Webhook" {
            errors.push(format!("{tag}.proto 必须是 MQTT 或 Webhook"));
        }
    }
    errors
}

fn b64(input: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn opt_str<'a>(t: &'a NorthTargetConfig, proto: &str, key: &str) -> &'a str {
    t.opts
        .get(proto)
        .and_then(|o| o.get(key))
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// 把北向多目标映射到现有「单 MQTT + 单 Webhook」运行配置节。
///
/// 只映射第一条启用目标；没有启用的对应协议目标时停用该运行通道。
/// 未映射的字段（压缩、快照模式、payload 模板等）保留原 `mqtt` 配置值。
pub fn apply_effective_north_targets(cfg: &mut crate::config::GatewayConfig) {
    let targets = cfg.north_targets.clone();
    let mqtt_target = targets.iter().find(|t| t.on && t.proto == "MQTT");
    let webhook_target = targets.iter().find(|t| t.on && t.proto == "Webhook");

    // ===== MQTT =====
    match mqtt_target {
        Some(t) => {
            let tls_label = opt_str(t, "MQTT", "tls");
            let tls_on = tls_label.contains("TLS");
            let port = t.port.trim();
            let scheme = if tls_on { "mqtts" } else { "tcp" };
            cfg.mqtt.enabled = true;
            cfg.mqtt.broker = format!("{scheme}://{}:{port}", t.host.trim());
            let topic = opt_str(t, "MQTT", "topic").trim();
            if !topic.is_empty() {
                cfg.mqtt.topic = topic.to_string();
            }
            // 后端仅支持 QoS1（validate_qos 强制 1），与目标页 QoS 选择保持兼容
            cfg.mqtt.qos = 1;
            cfg.mqtt.keep_alive = opt_str(t, "MQTT", "keep")
                .trim()
                .parse::<u64>()
                .ok()
                .filter(|v| *v > 0);
            let auth = opt_str(t, "MQTT", "auth");
            if auth == "用户名 / 密码" {
                let user = opt_str(t, "MQTT", "user").trim();
                let pass = opt_str(t, "MQTT", "pass");
                cfg.mqtt.username = (!user.is_empty()).then(|| user.to_string());
                cfg.mqtt.password = (!pass.is_empty()).then(|| pass.to_string());
            } else {
                cfg.mqtt.username = None;
                cfg.mqtt.password = None;
            }
            if tls_on {
                let ca = opt_str(t, "MQTT", "caCert").trim();
                cfg.mqtt.tls = Some(crate::config::mqtt::MqttTlsConfig {
                    ca_cert_path: (!ca.is_empty()).then(|| ca.to_string()),
                    insecure_skip_verify: false,
                });
            } else {
                cfg.mqtt.tls = None;
            }
        }
        None => {
            cfg.mqtt.enabled = false;
        }
    }

    // ===== Webhook =====
    match webhook_target {
        Some(t) => {
            let path = {
                let p = opt_str(t, "Webhook", "path").trim();
                if p.starts_with('/') {
                    p.to_string()
                } else {
                    format!("/{p}")
                }
            };
            let tls_label = opt_str(t, "Webhook", "tls");
            let https = tls_label.starts_with("HTTPS");
            let scheme = if https { "https" } else { "http" };
            let port = t.port.trim();
            let url = if port.is_empty() {
                format!("{scheme}://{}{}", t.host.trim(), path)
            } else {
                format!("{scheme}://{}:{port}{}", t.host.trim(), path)
            };
            let mut headers = std::collections::HashMap::new();
            for line in opt_str(t, "Webhook", "header")
                .split(['\n', ';'])
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Some((k, v)) = line.split_once(':') {
                    let k = k.trim();
                    let v = v.trim();
                    if !k.is_empty() && !v.is_empty() {
                        headers.insert(k.to_string(), v.to_string());
                    }
                }
            }
            let token = opt_str(t, "Webhook", "token").trim();
            let auth = opt_str(t, "Webhook", "auth");
            if auth == "Basic" && token.contains(':') {
                headers.insert("Authorization".to_string(), format!("Basic {}", b64(token)));
            } else if auth == "Token" && !token.is_empty() {
                headers.insert("Authorization".to_string(), format!("Bearer {token}"));
            }
            let resp_timeout = match t.send.get("timeout") {
                Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
                Some(Value::Number(n)) => n.as_u64(),
                _ => None,
            }
            .map(|ms| (ms / 1000).max(1))
            .unwrap_or(10);
            let retries = t
                .send
                .get("retry")
                .and_then(|v| match v {
                    Value::Number(n) => n.as_u64().map(|x| x as u32),
                    Value::String(s) => s.trim().parse::<u32>().ok(),
                    _ => None,
                })
                .unwrap_or(8);
            let old = cfg.webhook.clone().unwrap_or_default();
            cfg.webhook = Some(crate::config::WebhookConfig {
                enabled: true,
                url,
                headers,
                timeout_secs: resp_timeout,
                batch_size: old.batch_size.max(1),
                interval_ms: old.interval_ms.max(1),
                max_retries: retries,
            });
        }
        None => {
            if let Some(w) = cfg.webhook.as_mut() {
                w.enabled = false;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GatewayConfig;

    fn target(name: &str, proto: &str, on: bool) -> NorthTargetConfig {
        let opts = if proto == "MQTT" {
            serde_json::json!({"MQTT": {"topic": "factory/data", "auth": "用户名 / 密码", "user": "u", "pass": "p", "qos": "0", "tls": "不加密", "keep": "30"}})
        } else {
            serde_json::json!({"Webhook": {"path": "/hook", "auth": "Token", "token": "tok", "header": "X-Src: gw\nY: z"}})
        };
        NorthTargetConfig {
            name: name.into(),
            proto: proto.into(),
            host: "10.0.0.5".into(),
            port: if proto == "MQTT" { "1883" } else { "8080" }.into(),
            on,
            opts,
            send: serde_json::json!({"timeout": "5000", "retry": "2"}),
            ..Default::default()
        }
    }

    #[test]
    fn validation_rejects_enabled_target_without_host_or_topic() {
        let mut t = target("t1", "MQTT", true);
        t.host = String::new();
        assert!(!validate_north_targets(&[t]).is_empty());

        let mut t = target("t2", "MQTT", true);
        t.opts = serde_json::json!({"MQTT": {"topic": ""}});
        assert!(!validate_north_targets(&[t]).is_empty());

        let mut t = target("t3", "Webhook", true);
        t.port = "abc".into();
        assert!(!validate_north_targets(&[t]).is_empty());

        assert!(validate_north_targets(&[target("ok", "MQTT", true)]).is_empty());
    }

    #[test]
    fn first_enabled_mqtt_and_webhook_are_mapped_to_runtime() {
        let mut cfg = GatewayConfig {
            north_targets: vec![
                target("off-mqtt", "MQTT", false),
                target("on-mqtt", "MQTT", true),
                target("on-hook", "Webhook", true),
            ],
            ..Default::default()
        };
        apply_effective_north_targets(&mut cfg);
        assert!(cfg.mqtt.enabled);
        assert_eq!(cfg.mqtt.broker, "tcp://10.0.0.5:1883");
        assert_eq!(cfg.mqtt.topic, "factory/data");
        assert_eq!(cfg.mqtt.qos, 1);
        assert_eq!(cfg.mqtt.username.as_deref(), Some("u"));
        let wh = cfg.webhook.as_ref().expect("webhook mapped");
        assert!(wh.enabled);
        assert_eq!(wh.url, "http://10.0.0.5:8080/hook");
        assert_eq!(wh.headers.get("X-Src").map(String::as_str), Some("gw"));
        assert_eq!(
            wh.headers.get("Authorization").map(String::as_str),
            Some("Bearer tok")
        );
        assert_eq!(wh.timeout_secs, 5);
        assert_eq!(wh.max_retries, 2);
    }

    #[test]
    fn no_enabled_target_disables_runtime_channels() {
        let mut cfg = GatewayConfig::default();
        cfg.mqtt.enabled = true;
        cfg.webhook = Some(crate::config::WebhookConfig {
            enabled: true,
            url: "http://x".into(),
            ..Default::default()
        });
        cfg.north_targets = vec![target("off", "MQTT", false)];
        apply_effective_north_targets(&mut cfg);
        assert!(!cfg.mqtt.enabled);
        assert!(!cfg.webhook.as_ref().unwrap().enabled);
    }
}
