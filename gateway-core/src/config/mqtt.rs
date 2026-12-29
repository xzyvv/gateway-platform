//! MQTT 上传配置

use serde::{Deserialize, Serialize};
use validator::Validate;

use super::{
    validate_mqtt_topic, validate_non_zero_interval, validate_qos, PayloadOptFields,
    ReconnectBackoffConfig,
};

/// MQTT 配置（§3.3）
/// Bug 2.4 修复：MQTT TLS 客户端配置（企业内网自建 broker 支持）
///
/// 旧实现：BrokerScheme::Tls + 无 client_cert 路径走 rumqttc::Transport::tls_with_default_config()，
///         仅信任 WebPKI + 系统 CA 证书池；内网自签或私有 CA 签发的 broker 必失败。
/// 新增：ca_cert_path 显式指定 PEM/DER 格式 CA bundle。
/// 注意：insecure_skip_verify 是**保留字段**——rumqttc 无法真正关闭服务器证书校验，
///         配置为 true 会在配置校验阶段直接被拒绝（见 validate/gate.rs），
///         现场请改用 ca_cert_path 指定自签/私有 CA。
#[derive(
    Debug, Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS,
)]
#[ts(export)]
pub struct MqttTlsConfig {
    /// 自定义 CA 证书路径（PEM 格式，可含多个证书）
    #[serde(default)]
    pub ca_cert_path: Option<String>,

    /// 跳过服务器证书验证（**未实现**：rumqttc 无法关闭证书校验；配置为 true 会被
    /// 配置校验直接拒绝，保留字段只为给出明确错误，避免静默忽略）
    #[serde(default)]
    pub insecure_skip_verify: bool,

    /// TLS 双向认证客户端证书路径（PEM）；仅「TLS 双向」时使用
    #[serde(default)]
    pub client_cert_path: Option<String>,

    /// TLS 双向认证客户端私钥路径（PEM）；仅「TLS 双向」时使用
    #[serde(default)]
    pub client_key_path: Option<String>,
}

/// MQTT 反向控制（下行指令）配置。
///
/// 主题分离：网关只订阅 `topic`（指令），只向 `response_topic` 发布响应；
/// 数据/报警/状态/补传主题保持原有语义，且不得与指令/响应主题冲突。
/// 缺省 `enabled=false`，旧配置零迁移。
#[derive(
    Debug, Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS,
)]
#[ts(export)]
pub struct MqttCommandConfig {
    #[serde(default)]
    pub enabled: bool,
    /// 指令订阅主题；留空 = `gateway/<gwId>/cmd/write`
    #[serde(default)]
    pub topic: String,
    /// 响应发布主题；留空 = `gateway/<gwId>/cmd/response`
    #[serde(default)]
    pub response_topic: String,
    /// 指令/响应 QoS（0 / 1 / 2，默认 1）
    #[serde(default = "default_qos")]
    #[validate(custom(function = "validate_qos"))]
    pub qos: u8,
    /// 指令默认有效期（毫秒）
    #[serde(default = "default_command_ttl_ms")]
    #[ts(type = "number")]
    pub default_ttl_ms: u64,
    /// 单条指令最多允许写入点位数
    #[serde(default = "default_command_max_writes")]
    pub max_writes: usize,
    /// 操作员白名单；空 = 不限制
    #[serde(default)]
    pub allowed_operators: Vec<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct MqttConfig {
    #[serde(default)]
    pub enabled: bool,

    #[serde(default = "default_broker")]
    pub broker: String,

    #[serde(default = "default_topic")]
    #[validate(custom(function = "validate_mqtt_topic"))]
    pub topic: String,

    /// 同一 Broker 上的附加发布主题（同 Broker 多主题扇出）：同一批数据、同一个 seq 同时发往
    /// 主主题与这些附加主题。最多 `MAX_MQTT_EXTRA_TOPICS` 个，去重且忽略空串 / 与主主题重复项；
    /// 持久化与校验在 `north_targets` 中按前端「附加发布主题」列表完成。
    #[serde(default)]
    pub extra_topics: Vec<String>,

    /// 批量上传周期（秒，>=1）
    #[serde(default = "default_publish_interval")]
    #[validate(custom(function = "validate_non_zero_interval"))]
    #[ts(type = "number")]
    pub publish_interval: u64,

    /// QoS 等级（0 / 1 / 2，默认 1）。
    /// - 0：最多一次，发布成功即视为送达，不写 outbox，断线可能丢失；
    /// - 1：至少一次，PubAck 确认 + outbox 续传（默认）；
    /// - 2：恰好一次，PubRec/PubRel/PubComp 握手，PubComp 到达才确认。
    #[serde(default = "default_qos")]
    #[validate(custom(function = "validate_qos"))]
    pub qos: u8,

    /// 心跳间隔（秒）
    #[serde(default = "default_keep_alive")]
    #[ts(type = "number")]
    pub keep_alive: Option<u64>,

    /// PubAck 等待超时（秒）：QoS1 消息发布后等待 broker 确认的最长时间，
    /// 超时后释放 in_flight 让数据可重传。None=使用默认值 10 秒。
    #[serde(default)]
    #[ts(type = "number")]
    pub ack_timeout_secs: Option<u64>,

    /// MQTT broker 登录用户名（可选）。为空表示匿名连接。
    /// 支持以 `enc:` 前缀的密文形式落盘，启动时由 decrypt_config_secrets 解密。
    #[serde(default)]
    pub username: Option<String>,

    /// MQTT broker 登录密码（可选）。
    /// 支持以 `enc:` 前缀的密文形式落盘，避免明文密码写入 config.json。
    /// 启动时由 decrypt_config_secrets 解密；解密失败保留原值并告警。
    #[serde(default)]
    pub password: Option<String>,

    #[serde(default)]
    pub compression: Option<String>,

    #[serde(default)]
    pub compression_threshold: Option<usize>,

    /// 上行限速（条/秒），对**全部上行**生效，不只是断网恢复后的补发。
    ///
    /// None / 0 = 不限速（默认）：按 `publish_interval` 与积压量自然满发。
    /// 令牌桶的长期平均速率就是本值，故一旦设置**必须 ≥ 现场写入速率**
    /// （≈ 点位数 ÷ 最短采集周期）；设小了上行长期慢于采集，队列持续积压
    /// 直至触发容量淘汰，表现为「部分数据静默丢失」。
    /// 取值前请按现场规模换算，容量档位见 `docs/容量规划.md` §2.1。
    #[serde(default)]
    pub resume_rate_limit: Option<usize>,

    /// TLS 客户端配置（企业内网自建 broker 需配置 ca_cert_path 指向自签/私有 CA 证书）
    #[serde(default)]
    pub tls: Option<MqttTlsConfig>,

    /// 重连退避参数（默认序列 2/4/8/16/32/60 秒 + 40% 抖动，与历史硬编码一致）。
    #[serde(default = "default_reconnect_backoff")]
    #[validate(nested)]
    pub reconnect_backoff: ReconnectBackoffConfig,

    /// 上送报文的网关标识（`gwId`），来自北向目标页「网关标识」；为空时回落 `gateway`。
    #[serde(default)]
    pub gateway_id: String,

    /// MQTT 协议 ClientId 覆盖值（来自目标页「MQTT 客户端 ID」，选填）。
    /// 为空时连接层按 `gateway_<hostname>_<pid>_<ts>` 自动生成；broker 按 ClientId 做 ACL 时填写。
    #[serde(default)]
    pub client_id: Option<String>,

    /// 断点续传/重放专用主题：补传批次发到该主题，实时数据仍走 topic / extra_topics。
    /// 为空表示补传沿用原数据主题，仅靠 payload.latest=false 区分。
    #[serde(default)]
    pub replay_topic: Option<String>,

    /// 点位报警专用主题（系统磁盘告警为 `<alarm_topic>/system/alarm`）。
    /// 为空时沿用 `<topic>/alarm`。
    #[serde(default)]
    pub alarm_topic: Option<String>,

    /// MQTT 协议版本："3.1.1"（默认）或 "5.0"。
    /// 5.0 走独立的 rumqttc::v5 连接与事件循环（Clean Start 对应 clean_session）。
    #[serde(default = "default_protocol_version")]
    pub protocol_version: String,

    /// Clean Session（3.1.1）/ Clean Start（5.0），默认 true。关闭后 broker 保留会话状态
    /// （QoS1/2 未完成握手可续）；注意：发布端仍以本地 outbox + DataQueue 作为可靠投递主路径。
    #[serde(default = "default_true")]
    pub clean_session: bool,

    /// MQTT 5.0 会话过期时间（秒，Session Expiry Interval，0 ~ 4294967295）。
    /// 仅 5.0 生效：Clean Start=false 时 broker 保留会话的时长，0（默认）表示断线即清除。
    /// 3.1.1 下忽略该字段。
    #[serde(default)]
    #[ts(type = "number | null")]
    pub session_expiry_secs: Option<u64>,

    /// 自定义遗嘱主题（留空 = `<topic>/status`）；填写后在线状态也发到该主题
    #[serde(default)]
    pub will_topic: Option<String>,

    /// 自定义遗嘱离线负载（留空 = 默认 `{"state":"offline"}`）
    #[serde(default)]
    pub will_payload: Option<String>,

    /// 断点续传（outbox）开关：默认开启；关闭后不写 outbox，不做 outbox 重放
    #[serde(default = "default_true")]
    pub outbox_enabled: bool,

    /// outbox 缓存位置：「本地文件（断电保持）」或「内存」（重启丢失）
    #[serde(default = "default_outbox_store")]
    pub outbox_store: String,

    /// outbox pending 行上限（条）
    #[serde(default = "default_outbox_max_pending")]
    pub outbox_max_pending: u64,

    /// outbox 写满策略：「覆盖最旧」或「拒绝新数据」
    #[serde(default = "default_outbox_overflow")]
    pub outbox_overflow: String,

    /// JSON 报文可选字段开关（数据格式页勾选，默认全部输出）。
    #[serde(default)]
    pub opt_fields: PayloadOptFields,

    /// 反向控制（下行指令）配置；缺省关闭。
    #[serde(default)]
    #[validate(nested)]
    pub command: MqttCommandConfig,
}

/// 同 Broker 多主题扇出允许的最大附加主题数（主主题另算）。
pub const MAX_MQTT_EXTRA_TOPICS: usize = 8;

/// 反向控制默认有效期（毫秒）与允许范围。
pub const MQTT_COMMAND_TTL_DEFAULT_MS: u64 = 5_000;
pub const MQTT_COMMAND_TTL_MIN_MS: u64 = 100;
pub const MQTT_COMMAND_TTL_MAX_MS: u64 = 600_000;
/// 反向控制单条指令点位数上限与允许范围。
pub const MQTT_COMMAND_MAX_WRITES_DEFAULT: usize = 16;
pub const MQTT_COMMAND_MAX_WRITES_MIN: usize = 1;
pub const MQTT_COMMAND_MAX_WRITES_MAX: usize = 64;
/// 操作员白名单上限与单项长度上限。
pub const MQTT_COMMAND_MAX_OPERATORS: usize = 32;
pub const MQTT_COMMAND_OPERATOR_MAX_LEN: usize = 64;

impl MqttConfig {
    /// 附加发布主题的启停期校验。
    ///
    /// 主主题走字段级 `#[validate]`，但 `Vec<String>` 的元素不参与 validator
    /// 嵌套校验：直接编辑 `config.json` 写入 `a/#`、含空格或 `$` 前缀的主题时，
    /// 会一路带到运行时发布，broker 按 MQTT 规范会拒绝/断链。此处与
    /// `north_targets` 的「附加发布主题」入口共用同一套规则。
    pub fn extra_topic_errors(&self) -> Vec<String> {
        let mut errs = Vec::new();
        if self.extra_topics.len() > MAX_MQTT_EXTRA_TOPICS {
            errs.push(format!(
                "mqtt.extra_topics: 最多 {} 个，当前 {}（超出的会被静默截断）",
                MAX_MQTT_EXTRA_TOPICS,
                self.extra_topics.len()
            ));
        }
        for (i, topic) in self.extra_topics.iter().enumerate() {
            if let Err(e) = validate_mqtt_topic(topic) {
                errs.push(format!(
                    "mqtt.extra_topics[{i}]: {}（\"{}\"）",
                    e.message.unwrap_or(e.code),
                    topic
                ));
            }
        }
        errs
    }

    /// 协议版本是否为 MQTT 5.0（非法值按 3.1.1 兜底，校验侧会拦截）。
    pub fn is_mqtt_v5(&self) -> bool {
        self.protocol_version.trim() == "5.0"
    }

    /// 协议版本启停期校验：仅允许 3.1.1 / 5.0（留空按默认 3.1.1）。
    pub fn protocol_version_errors(&self) -> Vec<String> {
        let v = self.protocol_version.trim();
        if v.is_empty() || v == "3.1.1" || v == "5.0" {
            Vec::new()
        } else {
            vec![format!(
                "mqtt.protocol_version: 仅支持 3.1.1 或 5.0，当前 \"{}\"",
                self.protocol_version
            )]
        }
    }

    /// MQTT 5.0 会话过期时间校验：必须落在 4 字节无符号整数范围（0 ~ 4294967295）。
    pub fn session_expiry_errors(&self) -> Vec<String> {
        match self.session_expiry_secs {
            Some(v) if v > u32::MAX as u64 => vec![format!(
                "mqtt.session_expiry_secs: 超出 MQTT 5.0 会话过期时间上限 4294967295，当前 {v}"
            )],
            _ => Vec::new(),
        }
    }

    /// 实际发布主题列表：主主题在前，附加主题去重、去空并按上限截断。
    ///
    /// 仅在配置了附加主题时返回多条；旧配置 / 未配置时恒为单元素 `[topic]`，保持原行为。
    /// outbox 实际打开路径：关闭断点续传返回 None；内存模式返回 `:memory:`；否则用默认持久化路径。
    pub fn outbox_path(&self, default_path: &str) -> Option<String> {
        if !self.outbox_enabled {
            return None;
        }
        if self.outbox_store.trim() == "内存" {
            Some(":memory:".to_string())
        } else {
            Some(default_path.to_string())
        }
    }

    /// outbox 写满策略是否为拒绝新数据（false = 覆盖最旧）。
    pub fn outbox_reject_new(&self) -> bool {
        self.outbox_overflow.trim() == "拒绝新数据"
    }

    /// 生效网关标识（报文 `gwId` 与默认指令主题共用）。
    pub fn effective_gateway_id(&self) -> &str {
        let g = self.gateway_id.trim();
        if g.is_empty() {
            "gateway"
        } else {
            g
        }
    }

    /// 实际指令订阅主题：留空按 `gateway/<gwId>/cmd/write` 派生。
    pub fn command_topic(&self) -> String {
        let t = self.command.topic.trim();
        if t.is_empty() {
            format!("gateway/{}/cmd/write", self.effective_gateway_id())
        } else {
            t.to_string()
        }
    }

    /// 实际指令响应主题：留空按 `gateway/<gwId>/cmd/response` 派生。
    pub fn command_response_topic(&self) -> String {
        let t = self.command.response_topic.trim();
        if t.is_empty() {
            format!("gateway/{}/cmd/response", self.effective_gateway_id())
        } else {
            t.to_string()
        }
    }

    /// 反向控制配置的启停期语义校验（字段级校验之外的跨字段规则）。
    pub fn command_errors(&self) -> Vec<String> {
        let mut errs = Vec::new();
        let cmd = &self.command;
        if !cmd.enabled {
            return errs;
        }
        if !self.enabled {
            errs.push("mqtt.command.enabled 需要先启用 MQTT 上报（mqtt.enabled=true）".to_string());
        }
        if cmd.qos > 2 {
            errs.push(format!(
                "mqtt.command.qos={} 非法（仅支持 0 / 1 / 2）",
                cmd.qos
            ));
        }
        if !(MQTT_COMMAND_TTL_MIN_MS..=MQTT_COMMAND_TTL_MAX_MS).contains(&cmd.default_ttl_ms) {
            errs.push(format!(
                "mqtt.command.default_ttl_ms={} 超出范围 [{} , {}]",
                cmd.default_ttl_ms, MQTT_COMMAND_TTL_MIN_MS, MQTT_COMMAND_TTL_MAX_MS
            ));
        }
        if !(MQTT_COMMAND_MAX_WRITES_MIN..=MQTT_COMMAND_MAX_WRITES_MAX).contains(&cmd.max_writes) {
            errs.push(format!(
                "mqtt.command.max_writes={} 超出范围 [{}, {}]",
                cmd.max_writes, MQTT_COMMAND_MAX_WRITES_MIN, MQTT_COMMAND_MAX_WRITES_MAX
            ));
        }
        if cmd.allowed_operators.len() > MQTT_COMMAND_MAX_OPERATORS {
            errs.push(format!(
                "mqtt.command.allowed_operators 最多 {} 个，当前 {}",
                MQTT_COMMAND_MAX_OPERATORS,
                cmd.allowed_operators.len()
            ));
        }
        for (i, op) in cmd.allowed_operators.iter().enumerate() {
            let t = op.trim();
            if t.is_empty() {
                errs.push(format!(
                    "mqtt.command.allowed_operators[{i}] 不能为空（留空列表表示不限制）"
                ));
            } else if t.chars().count() > MQTT_COMMAND_OPERATOR_MAX_LEN
                || t.chars().any(|c| c.is_control())
            {
                errs.push(format!(
                    "mqtt.command.allowed_operators[{i}] 长度不能超过 {MQTT_COMMAND_OPERATOR_MAX_LEN} 且不能含控制字符"
                ));
            }
        }
        let cmd_topic = self.command_topic();
        let resp_topic = self.command_response_topic();
        if let Err(e) = validate_mqtt_topic(&cmd_topic) {
            errs.push(format!(
                "mqtt.command.topic 非法（\"{}\"）：{}",
                cmd_topic,
                e.message.unwrap_or_else(|| "需显式填写合法主题".into())
            ));
        }
        if let Err(e) = validate_mqtt_topic(&resp_topic) {
            errs.push(format!(
                "mqtt.command.response_topic 非法（\"{}\"）：{}",
                resp_topic,
                e.message.unwrap_or_else(|| "需显式填写合法主题".into())
            ));
        }
        if cmd_topic == resp_topic {
            errs.push("mqtt.command.topic 与 response_topic 不能相同（须主题分离）".to_string());
        }
        let mut reserved: Vec<String> = self.data_topics();
        if let Some(r) = self
            .replay_topic
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            reserved.push(r.to_string());
        }
        if let Some(a) = self
            .alarm_topic
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            reserved.push(a.to_string());
        } else if !self.topic.trim().is_empty() {
            reserved.push(format!("{}/alarm", self.topic.trim().trim_end_matches('/')));
        }
        if let Some(w) = self
            .will_topic
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            reserved.push(w.to_string());
        } else if !self.topic.trim().is_empty() {
            reserved.push(format!(
                "{}/status",
                self.topic.trim().trim_end_matches('/')
            ));
        }
        for r in &reserved {
            if r == &cmd_topic {
                errs.push(format!(
                    "mqtt.command.topic \"{cmd_topic}\" 与数据/报警/状态/补传主题冲突"
                ));
            }
            if r == &resp_topic {
                errs.push(format!(
                    "mqtt.command.response_topic \"{resp_topic}\" 与数据/报警/状态/补传主题冲突"
                ));
            }
        }
        errs
    }

    pub fn data_topics(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let main = self.topic.trim();
        if !main.is_empty() {
            out.push(main.to_string());
        }
        let mut extra_count = 0usize;
        for t in &self.extra_topics {
            let t = t.trim();
            if t.is_empty() || out.iter().any(|x| x == t) {
                continue;
            }
            if extra_count >= MAX_MQTT_EXTRA_TOPICS {
                break;
            }
            out.push(t.to_string());
            extra_count += 1;
        }
        out
    }
}

/// broker 用户名/密码不得随 `{:?}` 进入日志。
impl std::fmt::Debug for MqttConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        crate::config::fmt_redacted_debug(self, f)
    }
}

impl Default for MqttConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            broker: "tcp://localhost:1883".to_string(),
            topic: "factory/line1".to_string(),
            extra_topics: Vec::new(),
            publish_interval: 5,
            qos: 1,
            keep_alive: Some(30),
            ack_timeout_secs: None,
            username: None,
            password: None,
            compression: None,
            compression_threshold: None,
            resume_rate_limit: None,
            tls: None,
            reconnect_backoff: default_reconnect_backoff(),
            gateway_id: String::new(),
            client_id: None,
            replay_topic: None,
            alarm_topic: None,
            protocol_version: default_protocol_version(),
            clean_session: true,
            session_expiry_secs: None,
            will_topic: None,
            will_payload: None,
            outbox_enabled: true,
            outbox_store: default_outbox_store(),
            outbox_max_pending: default_outbox_max_pending(),
            outbox_overflow: default_outbox_overflow(),
            opt_fields: PayloadOptFields::default(),
            command: MqttCommandConfig::default(),
        }
    }
}

impl Default for MqttCommandConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            topic: String::new(),
            response_topic: String::new(),
            qos: default_qos(),
            default_ttl_ms: default_command_ttl_ms(),
            max_writes: default_command_max_writes(),
            allowed_operators: Vec::new(),
        }
    }
}

// ===== 默认值函数 =====

fn default_broker() -> String {
    "tcp://localhost:1883".to_string()
}
fn default_topic() -> String {
    "factory/line1".to_string()
}
fn default_publish_interval() -> u64 {
    5
}
fn default_qos() -> u8 {
    1
}
fn default_keep_alive() -> Option<u64> {
    Some(30)
}
fn default_true() -> bool {
    true
}
fn default_protocol_version() -> String {
    "3.1.1".to_string()
}
fn default_outbox_store() -> String {
    "本地文件（断电保持）".to_string()
}
fn default_outbox_max_pending() -> u64 {
    100_000
}
fn default_outbox_overflow() -> String {
    "覆盖最旧".to_string()
}
fn default_command_ttl_ms() -> u64 {
    MQTT_COMMAND_TTL_DEFAULT_MS
}
fn default_command_max_writes() -> usize {
    MQTT_COMMAND_MAX_WRITES_DEFAULT
}

/// MQTT 重连退避默认值：精确复刻历史硬编码序列 2/4/8/16/32/60 秒 + 40% 抖动。
fn default_reconnect_backoff() -> ReconnectBackoffConfig {
    ReconnectBackoffConfig {
        seconds: vec![2, 4, 8, 16, 32, 60],
        jitter_ratio: 0.4,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Bug 2.4: MqttTlsConfig 字段在 JSON 中可选（None=系统 CA only）
    #[test]
    fn test_mqtt_config_without_tls_field() {
        let json = r#"{
            "enabled": true,
            "broker": "mqtt://localhost:1883",
            "topic": "test/topic",
            "publish_interval": 5,
            "qos": 1
        }"#;
        let cfg: MqttConfig = serde_json::from_str(json).expect("parse without tls field");
        assert!(cfg.tls.is_none(), "未配置 tls → None（君道可走系统 CA）");
    }

    /// Bug 2.4: MqttTlsConfig 含 ca_cert_path + insecure_skip_verify 双字段
    /// （后者仅用于在配置期显式报错，不能真正跳过证书校验）
    #[test]
    fn test_mqtt_config_with_tls_custom_ca() {
        let json = r#"{
            "enabled": true,
            "broker": "tls://broker.internal:8883",
            "topic": "factory/line1",
            "publish_interval": 5,
            "qos": 1,
            "tls": {
                "ca_cert_path": "/etc/gateway/ca.pem",
                "insecure_skip_verify": false
            }
        }"#;
        let cfg: MqttConfig = serde_json::from_str(json).expect("parse with tls");
        let tls = cfg.tls.expect("tls is Some");
        assert_eq!(tls.ca_cert_path.as_deref(), Some("/etc/gateway/ca.pem"));
        assert!(!tls.insecure_skip_verify);
    }

    /// Bug 2.4: 默认值与历史一致，未填 tls 字段无破坏性变化
    #[test]
    fn test_mqtt_config_default_has_no_tls() {
        let cfg = MqttConfig::default();
        assert!(cfg.tls.is_none());
    }

    /// r25-VLD1：合法 topic（无通配符 / 无 `$` 前缀）必须通过校验。
    #[test]
    fn validate_mqtt_topic_accepts_normal_topics() {
        for ok in &[
            "factory/line1",
            "data/point/x",
            "a",                          // 单字符
            "tenant-1/zone/2/device/abc", // 多级
            "site$internal/zone/a",       // 内部含 `$` 但非首位
        ] {
            assert!(
                validate_mqtt_topic(ok).is_ok(),
                "合法 topic '{}' 应通过校验",
                ok
            );
        }
    }

    /// r25-VLD1：`+`（单级通配符）在 publish topic 中必须被拒绝——subscribe-only 字面。
    #[test]
    fn validate_mqtt_topic_rejects_plus_wildcard() {
        assert!(validate_mqtt_topic("factory/+/line1").is_err());
        assert!(validate_mqtt_topic("+").is_err());
        // 含 `+` 字符无论位置
        assert!(validate_mqtt_topic("a+/b").is_err());
    }

    /// r25-VLD1：`#`（多级通配符）在 publish topic 中必须被拒绝。
    #[test]
    fn validate_mqtt_topic_rejects_hash_wildcard() {
        assert!(validate_mqtt_topic("factory/#").is_err());
        assert!(validate_mqtt_topic("#").is_err());
        assert!(validate_mqtt_topic("a/b/#").is_err());
    }

    /// r25-VLD1：`$` 开头（broker 系统保留前缀 `$SYS/` 等）必须被拒绝。
    #[test]
    fn validate_mqtt_topic_rejects_system_reserved_prefix() {
        assert!(validate_mqtt_topic("$SYS/broker/info").is_err());
        assert!(validate_mqtt_topic("$share/group/topic").is_err());
        assert!(validate_mqtt_topic("$").is_err());
    }

    /// r25-VLD1：旧有非法字符（空格 / NUL / `\r` / `\n`）仍应被拒绝（回归）。
    #[test]
    fn validate_mqtt_topic_still_rejects_forbidden_chars() {
        assert!(validate_mqtt_topic("").is_err());
        assert!(validate_mqtt_topic("a b").is_err());
        assert!(validate_mqtt_topic("a\0b").is_err());
        assert!(validate_mqtt_topic("a\nb").is_err());
        // MQTT 规范禁止所有控制字符（\t、\x01、\x7F 等），此前只挡了 \0\r\n
        assert!(validate_mqtt_topic("a\tb").is_err());
        assert!(validate_mqtt_topic("a\x01b").is_err());
        assert!(validate_mqtt_topic("a\x7fb").is_err());
    }

    /// QoS 接受 0 / 1 / 2；其它取值必须在配置校验阶段被拒绝，
    /// 而不是静默按 1 发布造成「配置值与 broker 实测不一致」。
    #[test]
    fn qos_accepts_0_1_2_and_rejects_others() {
        use validator::Validate;

        for ok in [0, 1, 2] {
            assert!(validate_qos(ok).is_ok(), "qos={ok} 必须通过");
        }
        for bad in [3, 255] {
            let err = validate_qos(bad).expect_err("0/1/2 之外的 QoS 必须拒绝");
            assert_eq!(err.code, "invalid_qos", "qos={bad} 的错误码应稳定");
        }

        let mut cfg = MqttConfig {
            enabled: true,
            qos: 2,
            ..MqttConfig::default()
        };
        assert!(
            cfg.validate().is_ok(),
            "整配置校验必须放行 qos=2（覆盖 API / 热更新的写入路径）"
        );
        cfg.qos = 3;
        assert!(cfg.validate().is_err(), "qos=3 必须被整配置校验拦住");
    }
    #[test]
    fn command_defaults_topics_and_required_mqtt() {
        let cfg = MqttConfig::default();
        assert!(!cfg.command.enabled && cfg.command_errors().is_empty());
        let mut cfg = MqttConfig {
            enabled: true,
            gateway_id: "gw-01".into(),
            ..Default::default()
        };
        cfg.command.enabled = true;
        assert_eq!(cfg.command_topic(), "gateway/gw-01/cmd/write");
        assert_eq!(cfg.command_response_topic(), "gateway/gw-01/cmd/response");
        assert!(cfg.command_errors().is_empty());
        cfg.gateway_id.clear();
        assert_eq!(cfg.command_topic(), "gateway/gateway/cmd/write");
        cfg.enabled = false;
        assert!(cfg
            .command_errors()
            .iter()
            .any(|e| e.contains("mqtt.enabled")));
    }

    #[test]
    fn command_topics_and_limits_are_validated() {
        let mut cfg = MqttConfig {
            enabled: true,
            topic: "factory/data".into(),
            ..Default::default()
        };
        cfg.command.enabled = true;
        cfg.command.topic = "factory/data".into();
        assert!(cfg.command_errors().iter().any(|e| e.contains("冲突")));
        cfg.command.topic = "factory/cmd/write".into();
        cfg.command.response_topic = "factory/cmd/write".into();
        assert!(cfg.command_errors().iter().any(|e| e.contains("不能相同")));
        cfg.command.response_topic = "factory/data/alarm".into();
        assert!(cfg.command_errors().iter().any(|e| e.contains("冲突")));
        cfg.replay_topic = Some("factory/replay".into());
        cfg.command.response_topic = "factory/replay".into();
        assert!(cfg.command_errors().iter().any(|e| e.contains("冲突")));
        cfg.command.topic = "factory/+/cmd".into();
        cfg.command.response_topic = "factory/cmd/resp".into();
        assert!(cfg.command_errors().iter().any(|e| e.contains("非法")));
        cfg.command.qos = 3;
        cfg.command.default_ttl_ms = 10;
        cfg.command.max_writes = 0;
        cfg.command.allowed_operators = vec![" ".into()];
        let errs = cfg.command_errors();
        for key in ["qos", "default_ttl_ms", "max_writes", "allowed_operators"] {
            assert!(errs.iter().any(|e| e.contains(key)), "缺 {key}: {errs:?}");
        }
    }

    #[test]
    fn data_topics_dedupes_and_caps_extra_topics() {
        let mut cfg = MqttConfig {
            topic: " main/data ".into(),
            extra_topics: vec![
                "".into(),
                "main/data".into(),
                " extra/one ".into(),
                "extra/one".into(),
                "extra/two".into(),
            ],
            ..Default::default()
        };
        assert_eq!(
            cfg.data_topics(),
            vec!["main/data", "extra/one", "extra/two"]
        );

        cfg.topic = String::new();
        cfg.extra_topics = Vec::new();
        assert!(cfg.data_topics().is_empty(), "无任何主题时返回空列表");

        cfg.topic = "main".into();
        cfg.extra_topics = (0..12).map(|i| format!("extra/{i}")).collect();
        let topics = cfg.data_topics();
        assert_eq!(topics.len(), 1 + MAX_MQTT_EXTRA_TOPICS);
    }
}
