//! 配置管理（§3 + §4）
//!
//! 顶层配置 `GatewayConfig` 从 `/etc/gateway/config.json` 加载，
//! 启动时 serde 反序列化 + validator 校验，失败则备份并生成默认配置。

use serde::{Deserialize, Serialize};
use validator::Validate;

mod alarm;
mod backoff;
mod bus;
mod expanded;
mod legacy_reporting;
mod loader;
mod logging;
mod migrate;
mod mqtt;
mod north_targets;
mod ntp;
mod payload_format;
pub(crate) mod point;
mod reload_scope;
mod report_policy;
mod schema;
mod self_heal;
mod shard;
mod telemetry;
mod template;
mod unit;
mod validate;
mod web;
mod webhook;

mod queue;
mod virtual_point;

// S6: 配置向后兼容回归（crate 内单测，随 `cargo test --lib` 门禁）
#[cfg(test)]
mod compat;

#[cfg(test)]
mod north_targets_send_tests;

pub use alarm::{validate_alarm_rules, AlarmRuleConfig, ALARM_ACTIONS, ALARM_CONDS, ALARM_LEVELS};
pub(crate) use backoff::next_reconnect_backoff;
pub use backoff::ReconnectBackoffConfig;
pub use bus::{BusConfig, OpcUaClientConfig};
pub use expanded::{
    expand_and_validate_config_points, expand_and_validate_config_points_with_template_override,
    expand_config_points_raw,
};
pub use loader::ConfigLoader;
pub use logging::{LoggingConfig, VALID_LOG_LEVELS};
pub use mqtt::{
    MqttCommandConfig, MqttConfig, MAX_MQTT_EXTRA_TOPICS, MQTT_COMMAND_MAX_OPERATORS,
    MQTT_COMMAND_MAX_WRITES_DEFAULT, MQTT_COMMAND_MAX_WRITES_MAX, MQTT_COMMAND_MAX_WRITES_MIN,
    MQTT_COMMAND_OPERATOR_MAX_LEN, MQTT_COMMAND_TTL_DEFAULT_MS, MQTT_COMMAND_TTL_MAX_MS,
    MQTT_COMMAND_TTL_MIN_MS,
};
pub use north_targets::{
    apply_effective_north_targets, validate_north_presets, validate_north_targets,
    NorthPresetConfig, NorthTargetConfig, MAX_NORTH_PRESETS, MAX_NORTH_TARGETS,
    NORTH_OPTS_SECRET_POINTERS,
};
pub use ntp::NtpConfig;
pub use payload_format::PayloadOptFields;
pub use point::{
    allowed_function_codes, apply_device_ratio_defaults, modbus_display_address,
    parse_modbus_display_address, DeviceConfig, PointConfig, PointTrashEntry,
};
pub use queue::{
    estimate_history_capacity, max_aggregated_rows_errors, HistoryCapacityEstimate, QueueConfig,
    DEFAULT_AGGREGATED_RETENTION_DAYS, DEFAULT_RAW_RETENTION_DAYS, MAX_RETENTION_DAYS,
    MIN_RETENTION_DAYS,
};
pub use reload_scope::{reload_scope, ReloadScope};
pub use report_policy::{
    ReportPolicy, ReportStrategy, ReportingConfig, MAX_AGGREGATION_WINDOW_SECS,
};
pub use self_heal::SelfHealConfig;
pub use shard::expand_includes;
pub use telemetry::TelemetryConfig;
pub use template::{
    is_legacy_empty_template_name, legacy_empty_template_protocol, DeviceTemplate, TemplateManager,
    MAX_TEMPLATE_POINTS,
};
pub use unit::{is_recommended as is_recommended_unit, validate_unit, RECOMMENDED_UNITS};
pub use validate::{
    cjt188_di_len_for_bus, find_data_id_conflict, find_increased_data_id_conflicts,
    increased_data_id_keys, meter_addressing_changed, meter_data_id_format_error,
    normalize_meter_data_id, point_address_num_error, point_byte_order_error,
    point_data_type_error, point_function_code_error, point_interval_error, point_ratio_error,
    point_register_count_error, point_scale_error, point_semantic_errors, point_timeout_error,
    ConfigValidationIssue, MeterDataIdConflict, PointRuleContext, DATA_TYPE_NAMES,
    POINT_DATA_ID_DUP, VALID_BYTE_ORDERS,
};
pub(crate) use validate::{uses_numeric_decode, validate_protocol};
pub use virtual_point::{VirtualPoint, MAX_VIRTUAL_POINT_DECIMALS};
pub use web::{
    default_realtime_max_subscribers, default_session_abs_secs, default_session_idle_secs,
    UserRole, WebConfig, WebUser, REALTIME_MAX_SUBSCRIBERS_MAX, REALTIME_MAX_SUBSCRIBERS_MIN,
    SESSION_ABS_SECS_MAX, SESSION_ABS_SECS_MIN, SESSION_IDLE_SECS_MAX, SESSION_IDLE_SECS_MIN,
};
pub use webhook::WebhookConfig;
// 校验函数移至 validate.rs，重新导出以兼容子模块 `use super::{validate_*}` 引用
pub use schema::{export_to_file, validate_value};
pub(crate) use validate::*;
// exposed for gateway-api (web) pre-submit collection validation
pub use validate::{
    validate_collection_config, validate_expanded_addressing, validate_expanded_points,
    validate_virtual_point_id_collisions,
};

/// 敏感配置字段相对路径清单（相对配置根，JSON Pointer 形式，含前导 `/`）。
///
/// **唯一来源**：GET 响应脱敏（gateway-api `redact_config_secrets`）与保存回写还原
/// （gateway-api `restore_redacted_secrets`）都必须以此为准。历史上两处各维护一份
/// 字段表，新增含密字段时漏改一边，会让前端回传的 `"********"` 占位串被当作真实
/// 密文落盘，永久覆盖密钥。
///
/// 匹配语义是**路径完全相等**（无前缀匹配 / 通配 / 数组下标）：调用方逐项按路径
/// 精确取值。`webhook.headers` 是动态键的 Map，无法用静态路径表达，另见
/// [`SENSITIVE_SECRET_HEADERS_PATH`]。
pub fn sensitive_field_paths() -> &'static [&'static str] {
    &[
        "/web/api_token",
        "/web/password_hash",
        "/mqtt/username",
        "/mqtt/password",
    ]
}

/// 动态键敏感 Map 的路径（相对配置根）：`webhook.headers` 的值常装 Authorization
/// 等凭据，需逐键脱敏/还原，不能作为静态字段路径列出。
pub const SENSITIVE_SECRET_HEADERS_PATH: &str = "/webhook/headers";

/// 持有凭据的配置结构体的 `Debug` 实现：先序列化为 JSON，再把敏感键的值替换为
/// `<redacted>` 后输出。
///
/// `derive(Debug)` 会把 `api_token` / `password` 等字段原样打印，任何
/// `tracing::debug!("{:?}", cfg)` 或 `anyhow!("{cfg:?}")` 都会把明文凭据写进日志。
/// 日志排查需要看配置时，用本函数代替默认实现。
///
/// 说明：落盘序列化（`serde_json::to_string(&cfg)`）仍保留明文/密文原值，
/// 加密由 `crypto::encrypt_config_secrets` 负责，与本函数无关。
pub(crate) fn fmt_redacted_debug<T: serde::Serialize>(
    value: &T,
    f: &mut std::fmt::Formatter<'_>,
) -> std::fmt::Result {
    match serde_json::to_value(value) {
        Ok(mut v) => {
            redact_debug_value(&mut v);
            match serde_json::to_string(&v) {
                Ok(s) => f.write_str(&s),
                Err(_) => f.write_str("<redacted>"),
            }
        }
        // 序列化失败时宁可不输出，也不能回退到明文 Debug
        Err(_) => f.write_str("<redacted>"),
    }
}

/// 递归脱敏：按**键名**识别凭据字段，兼容 `webhook.headers` 这类动态键。
fn redact_debug_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, v) in map.iter_mut() {
                let key_lc = key.to_ascii_lowercase();
                let is_secret = matches!(
                    key_lc.as_str(),
                    "password"
                        | "password_hash"
                        | "pass"
                        | "api_token"
                        | "pin"
                        | "secret"
                        | "token"
                        // 北向 opts 里的 user / header 常含账号与 Authorization 等凭据
                        | "user"
                        | "header"
                        // 与 `sensitive_field_paths()` 保持一致：mqtt 的
                        // username 常是账号/邮箱，Debug 里一并隐去（宁多勿漏）。
                        | "username"
                );
                if is_secret && v.is_string() {
                    *v = serde_json::Value::String("<redacted>".to_string());
                } else if key_lc == "headers" {
                    // HTTP 头键名不可枚举（Authorization / X-Api-Key / Cookie …），整体脱敏值
                    if let serde_json::Value::Object(headers) = v {
                        for hv in headers.values_mut() {
                            if hv.is_string() {
                                *hv = serde_json::Value::String("<redacted>".to_string());
                            }
                        }
                    }
                } else {
                    redact_debug_value(v);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items.iter_mut() {
                redact_debug_value(item);
            }
        }
        _ => {}
    }
}

/// 当前配置 Schema 版本号
///
/// 每次结构性变更（新增必填字段、语义变更）时递增，
/// 旧配置通过 `migrate()` 逐步升级到当前版本。
pub const CURRENT_SCHEMA_VERSION: u32 = 2;

/// 顶层配置（§3.1）
#[derive(Debug, Clone, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct GatewayConfig {
    /// 配置 Schema 版本号，用于版本迁移。
    /// 旧配置（无此字段）反序列化为 0，由 migrate() 升级。
    #[serde(default)]
    pub schema_version: u32,

    /// 总线配置列表（嵌套校验：每条 bus 的 baud_rate 必须合法）
    #[validate(nested)]
    pub buses: Vec<BusConfig>,

    /// 逐点模式点位列表（嵌套校验：每个 point 的 interval >= 1）
    #[validate(nested)]
    pub points: Vec<PointConfig>,

    /// 点位回收站（软删除）。为空时不落盘，存量配置零影响。
    /// `ts(optional)`：与 `skip_serializing_if` 的「None 时省略键」行为对齐，
    /// 让生成的 TS 类型把该字段标为可选（ts-rs 不解析 skip_serializing_if）。
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub point_trash: Option<Vec<PointTrashEntry>>,

    /// 模板模式设备列表（与 points 二选一）
    #[serde(default)]
    pub devices: Option<Vec<DeviceConfig>>,

    /// MQTT 上传配置（嵌套校验：topic/qos/publish_interval）
    #[validate(nested)]
    pub mqtt: MqttConfig,

    /// NTP 配置，None=用默认值
    #[serde(default = "ntp::default_ntp")]
    pub ntp: Option<NtpConfig>,

    /// Web 服务配置（鉴权等）
    #[serde(default)]
    pub web: Option<WebConfig>,

    /// HTTP Webhook 北向上报配置（默认不启用）
    #[serde(default)]
    pub webhook: Option<WebhookConfig>,

    /// 虚拟点位列表（持久化，公式派生）
    #[serde(default)]
    pub virtual_points: Option<Vec<VirtualPoint>>,

    /// OTel 遥测配置（默认不启用，§2.3）
    #[serde(default)]
    pub telemetry: Option<TelemetryConfig>,

    /// 自愈执行器配置（默认不启用：opt-in，存量部署零影响）
    #[serde(default)]
    #[validate(nested)]
    pub self_heal: Option<SelfHealConfig>,

    /// 队列容量配置（缺省即默认上限；`#[serde(default)]` 保证旧配置零迁移）
    #[serde(default)]
    pub queue: QueueConfig,

    /// 运行日志配置（级别可在线调整；缺省 info）
    #[serde(default)]
    pub logging: LoggingConfig,

    /// 报警规则表（`/api/alarm-rules` 与报警规则引擎共用）
    #[serde(default)]
    pub alarm_rules: Vec<AlarmRuleConfig>,

    /// 北向多目标配置（`/api/north/targets`；运行时按「单 MQTT + 单 Webhook」生效）
    #[serde(default)]
    pub north_targets: Vec<NorthTargetConfig>,

    /// 北向场景预设（自定义项持久化，`/api/north/presets`）
    #[serde(default)]
    pub north_presets: Vec<NorthPresetConfig>,

    /// 数据点上报全局默认配置（点位未显式配置 `report_policy` 时继承）
    #[serde(default)]
    pub reporting: ReportingConfig,
}

impl GatewayConfig {
    /// 队列表行数硬上限（换算成队列内核使用的 `i64` 口径）。
    pub fn max_queue_rows(&self) -> i64 {
        self.queue.max_rows as i64
    }
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            buses: Vec::new(),
            points: Vec::new(),
            point_trash: None,
            devices: None,
            mqtt: MqttConfig::default(),
            ntp: Some(NtpConfig::default()),
            web: None,
            webhook: None,
            virtual_points: None,
            telemetry: None,
            self_heal: None,
            queue: QueueConfig::default(),
            logging: LoggingConfig::default(),
            alarm_rules: Vec::new(),
            north_targets: Vec::new(),
            north_presets: Vec::new(),
            reporting: ReportingConfig::default(),
        }
    }
}

impl Default for WebConfig {
    fn default() -> Self {
        Self {
            api_token: String::new(),
            username: web::default_web_username(),
            password_hash: String::new(),
            listen_addr: web::default_listen_addr(),
            allow_anon_read: web::default_allow_anon_read(),
            realtime_buffer: web::default_realtime_buffer(),
            realtime_max_subscribers: web::default_realtime_max_subscribers(),
            cors_origins: None,
            allow_default_token: web::default_allow_default_token(),
            session_idle_secs: web::default_session_idle_secs(),
            session_abs_secs: web::default_session_abs_secs(),
            cookie_secure: None,
            session_persist: false,
            users: Vec::new(),
        }
    }
}

#[cfg(test)]
mod debug_redaction_tests {
    use super::*;

    /// 断言渲染结果既不含任何明文凭据，也确实执行了脱敏（而非靠字段缺失蒙混过关）。
    fn assert_redacted(rendered: &str, secrets: &[&str]) {
        for secret in secrets {
            assert!(
                !rendered.contains(secret),
                "Debug 输出泄露明文凭据 {secret:?}: {rendered}"
            );
        }
        assert!(
            rendered.contains("<redacted>"),
            "应至少出现一个脱敏占位符: {rendered}"
        );
    }

    #[test]
    fn config_debug_never_leaks_plaintext_secrets() {
        const SECRETS: &[&str] = &[
            "TOKEN-PLAINTEXT-123",
            "HASH-PLAINTEXT-456",
            "MQTT-USER-PLAINTEXT",
            "MQTT-PASS-PLAINTEXT",
            "WEBHOOK-AUTH-PLAINTEXT",
            "NORTH-MQTT-USER-PLAINTEXT",
            "NORTH-MQTT-PASS-PLAINTEXT",
            "NORTH-WEBHOOK-TOKEN-PLAINTEXT",
            "NORTH-WEBHOOK-HEADER-PLAINTEXT",
            "PRESET-MQTT-USER-PLAINTEXT",
            "PRESET-MQTT-PASS-PLAINTEXT",
            "PRESET-WEBHOOK-TOKEN-PLAINTEXT",
            "PRESET-WEBHOOK-HEADER-PLAINTEXT",
        ];

        let cfg = GatewayConfig {
            web: Some(WebConfig {
                api_token: "TOKEN-PLAINTEXT-123".into(),
                password_hash: "HASH-PLAINTEXT-456".into(),
                ..Default::default()
            }),
            mqtt: MqttConfig {
                enabled: true,
                username: Some("MQTT-USER-PLAINTEXT".into()),
                password: Some("MQTT-PASS-PLAINTEXT".into()),
                ..Default::default()
            },
            webhook: Some(WebhookConfig {
                url: "https://example.invalid/hook".into(),
                headers: [(
                    "Authorization".to_string(),
                    "WEBHOOK-AUTH-PLAINTEXT".to_string(),
                )]
                .into_iter()
                .collect(),
                ..Default::default()
            }),
            north_targets: vec![NorthTargetConfig {
                name: "t1".into(),
                opts: serde_json::json!({
                    "MQTT": {
                        "user": "NORTH-MQTT-USER-PLAINTEXT",
                        "pass": "NORTH-MQTT-PASS-PLAINTEXT"
                    },
                    "Webhook": {
                        "token": "NORTH-WEBHOOK-TOKEN-PLAINTEXT",
                        "header": "Authorization: Bearer NORTH-WEBHOOK-HEADER-PLAINTEXT"
                    }
                }),
                ..Default::default()
            }],
            north_presets: vec![NorthPresetConfig {
                id: "preset-1".into(),
                opts: serde_json::json!({
                    "MQTT": {
                        "user": "PRESET-MQTT-USER-PLAINTEXT",
                        "pass": "PRESET-MQTT-PASS-PLAINTEXT"
                    },
                    "Webhook": {
                        "token": "PRESET-WEBHOOK-TOKEN-PLAINTEXT",
                        "header": "Authorization: Bearer PRESET-WEBHOOK-HEADER-PLAINTEXT"
                    }
                }),
                ..Default::default()
            }],
            ..Default::default()
        };

        // 顶层整体打印（最常见的排查姿势）
        assert_redacted(&format!("{cfg:?}"), SECRETS);
        // 单拎叶子结构体打印也必须安全
        assert_redacted(&format!("{:?}", cfg.web.as_ref().unwrap()), SECRETS);
        assert_redacted(&format!("{:?}", cfg.mqtt), SECRETS);
        assert_redacted(&format!("{:?}", cfg.webhook.as_ref().unwrap()), SECRETS);
        assert_redacted(&format!("{:?}", cfg.north_targets[0]), SECRETS);
        assert_redacted(&format!("{:?}", cfg.north_presets[0]), SECRETS);
    }
}
