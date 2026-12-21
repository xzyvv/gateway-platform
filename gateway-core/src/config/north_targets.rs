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

/// 北向目标 / 预设 `opts` 中的凭据路径（JSON Pointer，相对 `opts` 对象）。
///
/// **唯一来源**：落盘加密/解密（`crypto::secret`）、GET 响应脱敏
/// （`redact_config_secrets`）与保存还原（`restore_redacted_secrets`）三处
/// 必须共用本清单，新增凭据键时只改这里，避免三处漂移导致密文被占位串覆盖
/// 或明文回传。
/// 除 `pass` / `token` 外，`user` 与自定义 `header`（常含 `Authorization` /
/// `X-Api-Key`）同样属于凭据，必须与 `webhook.headers` 同口径加密/脱敏。
pub const NORTH_OPTS_SECRET_POINTERS: &[&str] = &[
    "/MQTT/pass",
    "/MQTT/user",
    "/Webhook/token",
    "/Webhook/header",
];

/// 北向上送目标（字段与前端 fwTargets 对象对齐）
#[derive(Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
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

/// `opts` 里的 `pass` / `token` / `user` / `header` 不得随 `{:?}` 进入日志。
impl std::fmt::Debug for NorthTargetConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        crate::config::fmt_redacted_debug(self, f)
    }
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
#[derive(Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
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

/// 同 [`NorthTargetConfig`]：预设 `opts` 同样可能含凭据。
impl std::fmt::Debug for NorthPresetConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        crate::config::fmt_redacted_debug(self, f)
    }
}

/// 北向目标 / 预设数量上限（防御异常大配置拖慢重载）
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
                let main_topic = topic.trim();
                if main_topic.is_empty() {
                    errors.push(format!("{tag} 启用时 MQTT 发布主题不能为空"));
                } else if main_topic.contains('#') || main_topic.contains('+') {
                    errors.push(format!("{tag} 的 MQTT 发布主题不能包含通配符 # 或 +"));
                } else if crate::config::validate_mqtt_topic(main_topic).is_err() {
                    // 与 mqtt.topic 共用同一校验（空格/控制字符/$ 前缀等）：
                    // 否则这里放行、保存映射后再被 validate_all 以 mqtt.topic 报错。
                    errors.push(format!(
                        "{tag} 的 MQTT 发布主题非法：不能含空格或控制字符、不能以 $ 开头"
                    ));
                }
                let extras = extra_topics_from_target(t);
                if extras.len() > super::MAX_MQTT_EXTRA_TOPICS {
                    errors.push(format!(
                        "{tag} 的 MQTT 附加发布主题最多 {} 个，当前 {}",
                        super::MAX_MQTT_EXTRA_TOPICS,
                        extras.len()
                    ));
                }
                let mut seen_topics = std::collections::HashSet::new();
                if !main_topic.is_empty() {
                    seen_topics.insert(main_topic);
                }
                for (j, extra) in extras.iter().enumerate() {
                    let label = format!("{tag} 的 MQTT 附加主题[{}]", j + 1);
                    if extra.chars().any(char::is_whitespace) {
                        errors.push(format!("{label} 不能包含空格"));
                    } else if !extra.is_ascii() {
                        errors.push(format!("{label} 只能用英文、数字和符号，不能包含中文"));
                    } else if extra.contains('#') || extra.contains('+') {
                        errors.push(format!("{label} 不能包含通配符 # 或 +"));
                    } else if extra.starts_with('$') {
                        errors.push(format!("{label} 不能以 $ 开头（broker 系统保留前缀）"));
                    } else if !seen_topics.insert(extra.as_str()) {
                        if extra == main_topic {
                            errors.push(format!("{label} 不能与主发布主题相同"));
                        } else {
                            errors.push(format!("{label} 重复：{extra}"));
                        }
                    }
                }
                // keep 映射到 `mqtt.keep_alive`（见 apply_effective_north_targets），
                // 必须在此按同一范围 [5, 3600] 校验，否则报错会指向用户没编辑过的
                // `mqtt.keep_alive` 字段。
                match t.opts.get("MQTT").and_then(|o| o.get("keep")) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => {
                        match s.trim().parse::<u64>() {
                            Ok(v) if !(5..=3600).contains(&v) => errors
                                .push(format!("{tag} 的 MQTT keep={} 秒超出范围 [5, 3600]", v)),
                            Ok(_) => {}
                            Err(_) => errors
                                .push(format!("{tag} 的 MQTT keep 必须是整数秒，当前 \"{}\"", s)),
                        }
                    }
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if !(5..=3600).contains(&v) => {
                            errors.push(format!("{tag} 的 MQTT keep={} 秒超出范围 [5, 3600]", v))
                        }
                        Some(_) => {}
                        None => errors.push(format!("{tag} 的 MQTT keep 必须是整数秒")),
                    },
                    Some(_) => errors.push(format!("{tag} 的 MQTT keep 必须是整数秒")),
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
                // Basic 认证令牌缺冒号时 apply_effective_north_targets 会静默不加
                // Authorization 头，目标看似启用实际裸奔，必须在这里明确拒绝。
                let auth = t
                    .opts
                    .get("Webhook")
                    .and_then(|o| o.get("auth"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let token = t
                    .opts
                    .get("Webhook")
                    .and_then(|o| o.get("token"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if auth == "Basic" && !token.contains(':') {
                    errors.push(format!(
                        "{tag} 的 Webhook Basic 认证令牌格式应为 用户名:密码（当前缺少冒号）"
                    ));
                }
                // 发送参数映射到 `webhook.timeout_secs` / `webhook.max_retries`
                // （见 [`apply_effective_north_targets`]），必须在此按同一范围校验：
                // 否则保存会在 `validate_all` 的 `webhook.*` 规则处报出与用户编辑位置
                // 无关的错误，或超大数值被 `as u32` 截断。
                match t.send.get("timeout") {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(0) => errors.push(format!(
                            "{tag}.send.timeout 必须大于 0 毫秒（0 会让每个请求立即超时）"
                        )),
                        Ok(ms) if ms > 300_000 => errors.push(format!(
                            "{tag}.send.timeout {} 毫秒超出上限 300000 毫秒（300 秒）",
                            ms
                        )),
                        Ok(_) => {}
                        Err(_) => errors.push(format!(
                            "{tag}.send.timeout 必须是毫秒数（整数），当前 \"{}\"",
                            s
                        )),
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(0) => errors.push(format!(
                            "{tag}.send.timeout 必须大于 0 毫秒（0 会让每个请求立即超时）"
                        )),
                        Some(ms) if ms > 300_000 => errors.push(format!(
                            "{tag}.send.timeout {} 毫秒超出上限 300000 毫秒（300 秒）",
                            ms
                        )),
                        Some(_) => {}
                        None => errors.push(format!("{tag}.send.timeout 必须是非负整数（毫秒）")),
                    },
                    Some(_) => errors.push(format!("{tag}.send.timeout 必须是毫秒数（整数）")),
                }
                match t.send.get("retry") {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if v > 100 => errors.push(format!(
                            "{tag}.send.retry {} 超出上限 100（会长期占用重试队列）",
                            v
                        )),
                        Ok(_) => {}
                        Err(_) => {
                            errors.push(format!("{tag}.send.retry 必须是非负整数，当前 \"{}\"", s))
                        }
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if v > 100 => errors.push(format!(
                            "{tag}.send.retry {} 超出上限 100（会长期占用重试队列）",
                            v
                        )),
                        Some(_) => {}
                        None => errors.push(format!("{tag}.send.retry 必须是非负整数")),
                    },
                    Some(_) => errors.push(format!("{tag}.send.retry 必须是非负整数")),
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

/// 读取目标 `opts.MQTT.extraTopics`（前端附加发布主题列表）：数组为主，兼容换行 / 逗号分隔字符串。
/// 返回去首尾空白后的原始条目（保留重复项，供校验阶段报错；运行时映射再统一去重截断）。
fn extra_topics_from_target(t: &NorthTargetConfig) -> Vec<String> {
    let raw = t.opts.get("MQTT").and_then(|o| o.get("extraTopics"));
    match raw {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect(),
        Some(Value::String(s)) => s
            .split(['\n', ',', ';'])
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .map(ToString::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

/// 读取目标 `opts[proto].optFields`（前端「数据格式」可选字段勾选）；
/// 旧配置缺失时返回全开默认值。
fn opt_fields(t: &NorthTargetConfig, proto: &str) -> super::PayloadOptFields {
    super::PayloadOptFields::from_target_value(t.opts.get(proto).and_then(|o| o.get("optFields")))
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
            // 同 Broker 多主题扇出：主主题之外再发往附加主题（去空、去重、按上限截断；
            // 数据格式与 seq 完全一致，共用同一 MQTT 连接与 QoS1）
            let mut extra: Vec<String> = extra_topics_from_target(t);
            extra.retain(|x| x != topic);
            let mut seen_extra = std::collections::HashSet::new();
            extra.retain(|x| seen_extra.insert(x.clone()));
            extra.truncate(super::MAX_MQTT_EXTRA_TOPICS);
            cfg.mqtt.extra_topics = extra;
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
            // 客户端 ID 作为上送报文 gwId；可选字段开关控制 JSON 报文裁剪
            cfg.mqtt.gateway_id = opt_str(t, "MQTT", "clientId").trim().to_string();
            cfg.mqtt.opt_fields = opt_fields(t, "MQTT");
        }
        None => {
            cfg.mqtt.enabled = false;
            cfg.mqtt.extra_topics.clear();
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
            // Webhook 目标没有客户端 ID 字段：网关标识沿用启用的 MQTT 目标（客户端 ID），
            // 保证两条上送通道的 gwId 一致；可选字段开关按 Webhook 自己的勾选独立生效。
            let explicit_gw = opt_str(t, "Webhook", "clientId").trim();
            let gateway_id = if !explicit_gw.is_empty() {
                explicit_gw.to_string()
            } else {
                cfg.mqtt.gateway_id.clone()
            };
            cfg.webhook = Some(crate::config::WebhookConfig {
                enabled: true,
                url,
                headers,
                timeout_secs: resp_timeout,
                batch_size: old.batch_size.max(1),
                interval_ms: old.interval_ms.max(1),
                max_retries: retries,
                gateway_id,
                opt_fields: opt_fields(t, "Webhook"),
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

    /// 主主题必须复用 mqtt.topic 的同一规则（空格/控制字符/$ 前缀），
    /// 附加主题同样拒绝 `$` 前缀，避免体检放行、保存映射后才报 mqtt.topic 错误。
    #[test]
    fn validation_rejects_mqtt_topic_that_mqtt_section_would_reject() {
        for bad in ["factory data", "factory\n/data", "$SYS/factory"] {
            let mut t = target("mqtt", "MQTT", true);
            t.opts = serde_json::json!({"MQTT": {
                "topic": bad,
                "auth": "不认证",
                "tls": "不加密"
            }});
            let errs = validate_north_targets(&[t]);
            assert!(
                errs.iter().any(|e| e.contains("发布主题")),
                "topic={bad:?} 应被拒: {errs:?}"
            );
        }

        let mut t = target("mqtt", "MQTT", true);
        t.opts = serde_json::json!({"MQTT": {
            "topic": "factory/data",
            "auth": "不认证",
            "tls": "不加密",
            "extraTopics": "$SYS/factory"
        }});
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.iter().any(|e| e.contains("$")),
            "附加主题 $ 前缀应被拒: {errs:?}"
        );
    }

    #[test]
    fn validation_rejects_out_of_range_keep_and_basic_token_without_colon() {
        // MQTT keep 映射到 mqtt.keep_alive，必须在目标侧同范围校验
        for bad in ["4", "3601", "abc", "0"] {
            let mut t = target("mqtt", "MQTT", true);
            t.opts = serde_json::json!({"MQTT": {
                "topic": "factory/data",
                "auth": "用户名 / 密码",
                "user": "u",
                "pass": "p",
                "tls": "不加密",
                "keep": bad
            }});
            let errs = validate_north_targets(&[t]);
            assert!(
                errs.iter().any(|e| e.contains("keep")),
                "keep={bad} 应被拒: {errs:?}"
            );
        }
        for ok in ["5", "30", "3600"] {
            let mut t = target("mqtt", "MQTT", true);
            t.opts = serde_json::json!({"MQTT": {
                "topic": "factory/data",
                "auth": "不认证",
                "tls": "不加密",
                "keep": ok
            }});
            assert!(validate_north_targets(&[t]).is_empty(), "keep={ok} 应放行");
        }

        // Webhook Basic 令牌缺冒号：apply 会静默不加 Authorization，必须拒绝
        let mut t = target("hook", "Webhook", true);
        t.opts =
            serde_json::json!({"Webhook": {"path": "/hook", "auth": "Basic", "token": "no-colon"}});
        let errs = validate_north_targets(&[t]);
        assert!(
            errs.iter().any(|e| e.contains("Basic")),
            "Basic 缺冒号应被拒: {errs:?}"
        );

        let mut ok = target("hook-ok", "Webhook", true);
        ok.opts = serde_json::json!({"Webhook": {"path": "/hook", "auth": "Basic", "token": "user:pass"}});
        assert!(validate_north_targets(&[ok]).is_empty());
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
        // 未配置 optFields 时默认全开（保持全量字段）
        assert_eq!(
            cfg.mqtt.opt_fields,
            crate::config::PayloadOptFields::default()
        );
        assert_eq!(wh.opt_fields, crate::config::PayloadOptFields::default());
    }

    #[test]
    fn opt_fields_and_client_id_are_mapped_from_targets() {
        let mut mqtt = target("mqtt", "MQTT", true);
        mqtt.opts["MQTT"]["clientId"] = serde_json::json!("gw_line1");
        mqtt.opts["MQTT"]["optFields"] = serde_json::json!({
            "devName": false,
            "latest": false,
            "sendTs": false,
            "pointName": false,
            "unit": false,
            "sampleTs": false,
            "quality": false
        });
        let mut hook = target("hook", "Webhook", true);
        hook.opts["Webhook"]["optFields"] = serde_json::json!({"unit": false, "quality": false});
        let mut cfg = GatewayConfig {
            north_targets: vec![mqtt, hook],
            ..Default::default()
        };
        apply_effective_north_targets(&mut cfg);
        assert_eq!(cfg.mqtt.gateway_id, "gw_line1");
        assert_eq!(
            cfg.mqtt.opt_fields,
            crate::config::PayloadOptFields {
                dev_name: false,
                latest: false,
                send_ts: false,
                point_name: false,
                unit: false,
                sample_ts: false,
                quality: false,
            }
        );
        let wh = cfg.webhook.as_ref().expect("webhook mapped");
        // Webhook 网关标识沿用 MQTT 目标客户端 ID
        assert_eq!(wh.gateway_id, "gw_line1");
        // Webhook 勾选独立生效，未选中的项保持默认 true
        assert!(!wh.opt_fields.unit);
        assert!(!wh.opt_fields.quality);
        assert!(wh.opt_fields.dev_name && wh.opt_fields.point_name);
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
    #[test]
    fn extra_topics_are_validated_and_mapped_to_runtime() {
        let mut t = target("fanout", "MQTT", true);
        t.opts = serde_json::json!({"MQTT": {
            "topic": "factory/data",
            "extraTopics": ["factory/data", "backup/data", "backup/data", "warehouse/data", ""]
        }});
        // 主主题重复 / 列表内重复必须被校验拦截
        let errs = validate_north_targets(std::slice::from_ref(&t));
        assert!(!errs.is_empty(), "重复的附加主题应被拒绝: {errs:?}");

        // 合法配置映射到运行时 MqttConfig（允许旧字符串格式并按换行拆分）
        let mut ok = target("fanout-ok", "MQTT", true);
        ok.opts = serde_json::json!({"MQTT": {
            "topic": "factory/data",
            "extraTopics": ["backup/data", "warehouse/data", "backup/data"]
        }});
        // 上面带一个重复项，校验仍应失败；改成无重复后再验证通过并映射
        assert!(!validate_north_targets(std::slice::from_ref(&ok)).is_empty());
        ok.opts = serde_json::json!({"MQTT": {
            "topic": "factory/data",
            "extraTopics": [" main", "backup/data", "warehouse/data"]
        }});
        ok.opts["MQTT"]["extraTopics"] = serde_json::json!(["backup/data", "warehouse/data"]);
        assert!(validate_north_targets(std::slice::from_ref(&ok)).is_empty());
        let mut cfg = GatewayConfig {
            north_targets: vec![ok],
            ..Default::default()
        };
        apply_effective_north_targets(&mut cfg);
        assert_eq!(
            cfg.mqtt.extra_topics,
            vec!["backup/data".to_string(), "warehouse/data".to_string()]
        );

        // 通配符 / 中文 / 超过上限应被拒绝
        let mut bad = target("bad", "MQTT", true);
        bad.opts = serde_json::json!({"MQTT": {"topic": "t/1", "extraTopics": ["t/#"]}});
        assert!(!validate_north_targets(&[bad]).is_empty());
        let mut legacy_str = target("str", "MQTT", true);
        legacy_str.opts = serde_json::json!({"MQTT": {"topic": "t/1", "extraTopics": "t/2
t/3"}});
        assert!(validate_north_targets(&[legacy_str.clone()]).is_empty());
        let mut cfg = GatewayConfig {
            north_targets: vec![legacy_str],
            ..Default::default()
        };
        apply_effective_north_targets(&mut cfg);
        assert_eq!(
            cfg.mqtt.extra_topics,
            vec!["t/2".to_string(), "t/3".to_string()]
        );
    }

    /// send.timeout / send.retry 必须按映射后的 webhook 范围校验（第 6 项）：
    /// 此前不校验，保存时会在 `validate_all` 的 webhook.* 规则处报出与用户编辑
    /// 位置无关的错误，或超大数值被 `as u32` 截断。
    #[test]
    fn webhook_target_send_timeout_and_retry_are_validated() {
        for (timeout, retry, should_err) in [
            (serde_json::json!("0"), serde_json::json!("2"), true),
            (serde_json::json!("301000"), serde_json::json!("2"), true),
            (serde_json::json!(5000), serde_json::json!("101"), true),
            (serde_json::json!("abc"), serde_json::json!("2"), true),
            (serde_json::json!(5000), serde_json::json!("2"), false),
        ] {
            let mut t = target("wh", "Webhook", true);
            t.send = serde_json::json!({ "timeout": timeout, "retry": retry });
            let errs = validate_north_targets(std::slice::from_ref(&t));
            assert_eq!(
                !errs.is_empty(),
                should_err,
                "timeout={timeout} retry={retry} errs={errs:?}"
            );
            if should_err {
                assert!(
                    errs.iter()
                        .any(|e| e.contains("send.timeout") || e.contains("send.retry")),
                    "错误应指向 send.* 字段而非 webhook.*: {errs:?}"
                );
            }
        }

        // 合法值映射到 webhook 运行配置后必须能通过 validate_all（口径一致）
        let mut ok = target("wh-ok", "Webhook", true);
        ok.send = serde_json::json!({"timeout": 300000, "retry": "100"});
        let mut cfg = GatewayConfig {
            north_targets: vec![ok],
            ..Default::default()
        };
        apply_effective_north_targets(&mut cfg);
        let errs = cfg.validate_all().err().unwrap_or_default();
        assert!(
            !errs.iter().any(|e| e.contains("webhook.")),
            "边界值经映射后不应被 webhook 规则拒绝: {errs:?}"
        );
    }
}
