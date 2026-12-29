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

// ===== 目标字段范围/默认值的唯一来源 =====
//
// validate_north_targets（保存/加载校验）与 apply_effective_north_targets
// （运行时映射）必须引用同一组常量，禁止在任一侧再写范围字面量。

const MQTT_KEEP_MIN: u64 = 5;
const MQTT_KEEP_MAX: u64 = 3600;
const MQTT_KEEP_RANGE: std::ops::RangeInclusive<u64> = MQTT_KEEP_MIN..=MQTT_KEEP_MAX;
/// QoS 确认超时（秒），映射 `mqtt.ack_timeout_secs`；留空用后端默认 10s。
const MQTT_ACK_TIMEOUT_MIN: u64 = 1;
const MQTT_ACK_TIMEOUT_MAX: u64 = 300;
const MQTT_ACK_TIMEOUT_RANGE: std::ops::RangeInclusive<u64> =
    MQTT_ACK_TIMEOUT_MIN..=MQTT_ACK_TIMEOUT_MAX;
/// MQTT 5.0 会话过期时间上限（4 字节无符号整数秒）。
const MQTT_SESSION_EXPIRY_MAX: u64 = u32::MAX as u64;
const MQTT_PT_CYCLE_MIN: u64 = 1;
const MQTT_PT_CYCLE_MAX: u64 = 86_400;
const MQTT_PT_CYCLE_RANGE: std::ops::RangeInclusive<u64> = MQTT_PT_CYCLE_MIN..=MQTT_PT_CYCLE_MAX;
const WEBHOOK_TIMEOUT_MAX_MS: u64 = 300_000;
const WEBHOOK_TIMEOUT_DEFAULT_SECS: u64 = 10;
const WEBHOOK_RETRY_MAX: u64 = 100;
/// 单报文最多测点数上限（映射 `webhook.batch_size`，与 WebhookConfig 校验范围一致）。
const WEBHOOK_BATCH_SIZE_MAX: u64 = 1000;
const WEBHOOK_RETRY_DEFAULT: u32 = 8;

fn valid_port(port: &str) -> bool {
    !port.trim().is_empty() && port.trim().parse::<u16>().map(|p| p > 0).unwrap_or(false)
}

fn opt_str<'a>(t: &'a NorthTargetConfig, proto: &str, key: &str) -> &'a str {
    t.opts
        .get(proto)
        .and_then(|o| o.get(key))
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// 读取 `send` 中的非负整数字段：兼容前端保存的字符串与数字两种 JSON 形态。
fn send_u64(t: &NorthTargetConfig, key: &str) -> Option<u64> {
    match t.send.get(key) {
        Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
        Some(Value::Number(n)) => n.as_u64(),
        _ => None,
    }
}

/// 读取 `send` 中的浮点字段：兼容字符串与数字两种 JSON 形态。
fn send_f64(t: &NorthTargetConfig, key: &str) -> Option<f64> {
    match t.send.get(key) {
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        Some(Value::Number(n)) => n.as_f64(),
        _ => None,
    }
}

/// 解析北向目标 `send` 中的上报策略（北向配置页「目标与参数」唯一配置入口）。
///
/// 字段：`reportStrategy`（五选一枚举）、`reportWindow` / `reportFunc`（仅窗口聚合）、
/// `deadband`、`heartbeat`。未配置 `reportStrategy` 时返回 `Ok(None)`（保持既有全局策略）。
/// 校验与运行时映射共用本函数，避免两侧口径漂移。
pub(crate) fn send_report_policy(
    t: &NorthTargetConfig,
) -> Result<Option<crate::config::ReportPolicy>, String> {
    // 未显式配置策略时保持既有全局策略；但若同时配置了 deadband/heartbeat，
    // 不能静默忽略，按 full_detail 解析并校验，避免校验通过却运行时不生效。
    let has_extra = ["deadband", "heartbeat"]
        .iter()
        .any(|key| match t.send.get(*key) {
            None | Some(Value::Null) => false,
            Some(Value::String(s)) => !s.trim().is_empty(),
            Some(_) => true,
        });
    let raw = match t.send.get("reportStrategy") {
        None | Some(Value::Null) => {
            if !has_extra {
                return Ok(None);
            }
            "full_detail".to_string()
        }
        Some(Value::String(s)) if s.trim().is_empty() => {
            if !has_extra {
                return Ok(None);
            }
            "full_detail".to_string()
        }
        Some(Value::String(s)) => s.trim().to_string(),
        Some(other) => return Err(format!("send.reportStrategy 必须是字符串，当前 {other}")),
    };
    let strategy: crate::config::ReportStrategy = serde_json::from_value(Value::String(raw))
        .map_err(|_| {
            "send.reportStrategy 取值非法（仅支持 full_detail / latest_snapshot / window_aggregate / immediate / coalesced）".to_string()
        })?;
    let deadband = match t.send.get("deadband") {
        None | Some(Value::Null) => 0.0,
        Some(Value::String(s)) if s.trim().is_empty() => 0.0,
        Some(_) => {
            send_f64(t, "deadband").ok_or_else(|| "send.deadband 必须是非负数值".to_string())?
        }
    };
    let heartbeat_secs = match t.send.get("heartbeat") {
        None | Some(Value::Null) => 0,
        Some(Value::String(s)) if s.trim().is_empty() => 0,
        Some(_) => send_u64(t, "heartbeat")
            .ok_or_else(|| "send.heartbeat 必须是非负整数秒（0 = 关闭）".to_string())?,
    };
    let mut policy = crate::config::ReportPolicy {
        strategy,
        window_secs: None,
        function: None,
        deadband,
        heartbeat_secs,
    };
    if strategy == crate::config::ReportStrategy::WindowAggregate {
        let window = match t.send.get("reportWindow") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.trim().is_empty() => None,
            Some(_) => Some(
                send_u64(t, "reportWindow")
                    .ok_or_else(|| "send.reportWindow 必须是整数秒".to_string())?,
            ),
        };
        policy.window_secs = window;
        let func_raw = match t.send.get("reportFunc") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.trim().is_empty() => None,
            Some(Value::String(s)) => Some(s.trim().to_string()),
            Some(other) => {
                return Err(format!("send.reportFunc 必须是字符串，当前 {other}"));
            }
        };
        if let Some(f) = func_raw {
            let func: crate::engine::model::AggFn = serde_json::from_value(Value::String(f))
                .map_err(|_| {
                    "send.reportFunc 取值非法（仅支持 last / avg / max / min / sum）".to_string()
                })?;
            policy.function = Some(func);
        } else {
            policy.function = Some(crate::engine::model::AggFn::Last);
        }
    }
    let errs = policy.semantic_errors(&format!("north_targets.send({})", t.name));
    if errs.is_empty() {
        Ok(Some(policy))
    } else {
        Err(errs.join("; "))
    }
}

/// 北向目标 host 基本格式校验：禁止空白/控制字符/URL 分隔符与非法裸 IPv6；
/// 带方括号的 IPv6 字面量（如 `[::1]`）允许。
fn validate_target_host(host: &str) -> Result<(), String> {
    if host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("不能包含空白或控制字符".to_string());
    }
    if host.contains("://")
        || host.contains('/')
        || host.contains('\\')
        || host.contains('?')
        || host.contains('#')
        || host.contains('@')
    {
        return Err("不能包含 scheme://、路径或 @ 等字符（只填主机名/IP）".to_string());
    }
    // 只要出现方括号就必须是合法的 [IPv6]：避免 [abc]、foo[bar] 等无冒号值绕过校验。
    if host.contains('[') || host.contains(']') {
        let bracket_ok = host.starts_with('[')
            && host.ends_with(']')
            && host.len() > 2
            && host[1..host.len() - 1]
                .parse::<std::net::Ipv6Addr>()
                .is_ok();
        if !bracket_ok {
            return Err(
                "IPv6 请用 [地址] 形式（方括号内必须是合法 IPv6），端口填在 port".to_string(),
            );
        }
        return Ok(());
    }
    if host.contains(':') {
        return Err("不支持在 host 中写端口；IPv6 请用 [地址] 形式，端口填在 port".to_string());
    }
    Ok(())
}

fn mqtt_tls_label_allowed(label: &str) -> bool {
    // 单向/双向认证均已接入（双向需同时提供客户端证书与私钥路径）
    label.is_empty() || matches!(label, "不加密" | "关闭" | "TLS" | "TLS 单向" | "TLS 双向")
}

fn webhook_tls_label_allowed(label: &str) -> bool {
    // 系统 CA / 自定义 CA / 双向认证均已接入（跳过校验不安全，不再放行）。
    label.is_empty()
        || matches!(
            label,
            "不加密"
                | "关闭"
                | "HTTP"
                | "HTTP（不加密）"
                | "HTTPS"
                | "HTTPS · 校验证书"
                | "HTTPS · 自定义 CA"
                | "HTTPS · 双向认证"
        )
}

/// 自定义 header 条目切分：
/// - 按行切分（兼容 CRLF）；
/// - 冒号分号混写的旧格式（`X-A: 1; X-B: 2`）只有当每个分号段都含 `:` 时才按 `;` 展开，
///   避免把 `Cookie: a=1; b=2`、`Accept: text/html;q=0.9` 等合法头值截断。
fn header_entries(raw: &str) -> Vec<&str> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if line.contains(';') {
            let segs: Vec<&str> = line
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if segs.len() > 1 && segs.iter().all(|s| s.contains(':')) {
                out.extend(segs);
                continue;
            }
        }
        out.push(line);
    }
    out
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

mod apply;
mod command;
mod validate;
pub use apply::apply_effective_north_targets;
pub use validate::{validate_north_presets, validate_north_targets};

#[cfg(test)]
mod tests;
