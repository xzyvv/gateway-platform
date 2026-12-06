//! Web Server 共享类型
//!
//! 包含 AppState、共享请求/响应类型。
//! 鉴权中间件见 `super::middleware`，错误类型见 `super::error`。

/// 嵌入式 Web UI 兜底页（单文件 HTML，编译进二进制）
///
/// 当 `GATEWAY_WEB_DIR` 指向的目录不存在 `index.html` 时，返回此兜底页面。
/// 完整调试控制台由 CI 把 `gateway-web/dist/` 复制到 `gateway-core/ui-dist/` 后提供。
pub(crate) const WEB_UI_HTML: &str = include_str!("builtin_ui.html");
use std::sync::Arc;

use arc_swap::ArcSwap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use gateway_core::config::ConfigVersionStore;
use gateway_core::config::TemplateManager;
use gateway_core::config::{ConfigLoader, GatewayConfig, WebConfig};
use gateway_core::engine::Diagnostics;
use gateway_core::north::server::NorthServer;
use gateway_core::north::sim_consumer::SimConsumer;
use gateway_core::platform::GpioController;
use gateway_core::platform::NtpManager;

// 兼容 re-export：原有 `crate::web::types::ApiError` / `require_auth` 引用无需改动
pub use super::error::ApiError;
pub(crate) use super::middleware::{
    require_admin_or_exec_scope, require_auth, require_auth_if_anon_disabled,
};
// F-11：调度时序响应体定义在 core 采集层，但 `web/api` handler 层只允许引用
// 白名单模块（见 `gateway-api/tests/arch_deps.rs`），故在 web 契约层统一透出，
// handler 不必直引 `gateway_core::south`。
pub(crate) use gateway_core::south::scheduler::ScheduleTimeline;
// 点位运行态快照（强类型）同 F-11 处理：定义在 core 采集层，此处统一透出，
// `web/api` handler 层不必直引 `gateway_core::south`。
pub(crate) use gateway_core::south::scheduler::DeviceStatus;
// RealtimeBus 的消费端类别与 Lagged 快照定义在 core 编排层（`engine::bus`），
// `web/api` handler 层允许直引 `gateway_core::engine`，此处统一透出契约类型。
pub(crate) use gateway_core::engine::bus::{BusConsumerKind, LaggedCounts};

/// 配置相关依赖聚合：动态配置、加载器、reload 锁、版本库、模板、上行测试历史
///
/// `Clone` 必须**手写**——`ArcSwap<T>` 在其默认 `HybridStrategy` 下不实现
/// `Clone`（`Clone for ArcSwapAny<T, S>` 要求 `S: LockStorage`，而 `DefaultStrategy`
/// 的内部 strategy 未必实现），其它字段全部 `Clone`，手工 clone 仍能收敛到
/// 8 行内，避免每加一个字段都得多处同步。
pub struct ConfigRefs {
    pub config: ArcSwap<GatewayConfig>,
    pub config_loader: ConfigLoader,
    pub config_reload_lock: Arc<tokio::sync::Mutex<()>>,
    pub version_store: Arc<ConfigVersionStore>,
    pub templates: Arc<TemplateManager>,
    pub uplink_test_history: Arc<gateway_core::config::UplinkTestHistoryStore>,
    /// U-4：配置代次。每次成功 `store` 新配置后自增。
    ///
    /// 写路径把它记入审计 detail，用于追溯「这次写是在哪一代配置下发起的」——
    /// 跨 reload 的写被允许（决议 A），但必须可事后归因到配置代次。
    pub generation: Arc<std::sync::atomic::AtomicU64>,
}

impl Clone for ConfigRefs {
    fn clone(&self) -> Self {
        // `ArcSwap::from(load_full())`：克隆内部 Arc，引用计数 +1，语义与
        // `arc_swap::ArcSwap::from(arc_swap::ArcSwap::load_full(...))` 一致。
        Self {
            config: arc_swap::ArcSwap::from(self.config.load_full()),
            config_loader: self.config_loader.clone(),
            config_reload_lock: self.config_reload_lock.clone(),
            version_store: self.version_store.clone(),
            templates: self.templates.clone(),
            uplink_test_history: self.uplink_test_history.clone(),
            generation: self.generation.clone(),
        }
    }
}

/// 北向依赖聚合：MQTT/OTA/证书/网关组件管理器
///
/// 不持有 MQTT 客户端快照：热重载会替换/移除客户端，快照必然过期。
/// 需要 MQTT 客户端时一律走 [`NorthRefs::has_north_consumer`] 所依赖的
/// `gateway.mqtt()`（实时值）。
///
/// 注：`gateway` 字段是 `Arc<dyn GatewayRuntimeTrait>` —— `Arc<T: ?Sized>` 实现 `Clone`
/// 但**不会**复制底层 trait 对象实例，而只是把引用计数 `+1`，与原手写 Clone 行为一致。
#[derive(Clone)]
pub struct NorthRefs {
    pub ota: Arc<dyn crate::web::traits::OtaTrait>,
    pub cert_manager: Arc<gateway_core::crypto::cert::CertManager>,
    pub gateway: Arc<dyn crate::web::traits::GatewayRuntimeTrait>,
    pub north_servers: Vec<Arc<dyn NorthServer>>,
    /// N-7：北向 fan-out 管理器——状态页从这里读各 connector 的真实
    /// `health()` 与实时广播丢帧计数，而不是按配置猜连通性。
    pub north_dispatcher: Arc<gateway_core::north::NorthDispatcher>,
    /// 内置模拟消费者（SimConsumer）：无 MQTT 通道时的兜底消费者。
    ///
    /// **恒为 Some**（即便配置未启用）——它是一个可运行时启停的组件，
    /// 「是否存在消费者」以 `is_running()` 的实际运行态为准，而不是配置意图。
    pub sim_consumer: Arc<SimConsumer>,
    /// 北向专用队列发送端（第 5 层）：`/apin` 从这里读积压/背压计数。
    ///
    /// `None` 仅出现在测试或降级装配（无处理管道）场景，此时不输出相关指标。
    pub north_feed: Option<gateway_core::north::NorthSender>,
    /// 死信队列（Webhook 不可投递批次）。
    ///
    /// 打不开 outbox 库时用 [`crate::web::traits::NoopDeadLetter`] 占位，
    /// 让北向故障不至于把整个 Web 面拖挂——死信查询是运维辅助功能，
    /// 不该成为网关启动的硬依赖。
    pub dead_letter: Arc<dyn crate::web::traits::DeadLetterTrait>,
}

impl NorthRefs {
    /// **「是否存在会消费数据队列的北向消费者」的唯一口径**。
    ///
    /// 队列健康判定（`queue_health`）的 `has_north_consumer` 参数必须取自这里，
    /// 否则同一队列长度会在 `/health/ready`、`/api/health/report`、
    /// `/api/watchdog/services` 与后台积压告警监控之间给出互斥结论。
    ///
    /// 两个消费者，都会真的 dequeue → 处理 → ack：
    /// - MQTT publish 循环：取 `gateway.mqtt()` 的**实时**值（热重载替换客户端后
    ///   立即跟随变化），任何 handler 需要 MQTT 客户端时也必须走这条路径；
    /// - 内置模拟消费者：取 `is_running()` 的**实际运行态**（可运行时启停）。
    ///
    /// 注：MQTT 客户端「存在但未连接」也算有消费者——publish 循环仍在运行，
    /// 只是暂时无法送达；这属于「上行故障」，由 `MQTT_DISCONNECTED` 单独告警，
    /// 不应在这里被误判成「无消费者」。
    pub fn has_north_consumer(&self) -> bool {
        self.gateway.mqtt().is_some() || self.sim_consumer.is_running()
    }
}

/// 南向依赖聚合：调度器、队列、实时总线、透传
#[derive(Clone)]
pub struct SouthRefs {
    pub scheduler: Arc<dyn crate::web::traits::SchedulerTrait>,
    pub queue: Arc<dyn crate::web::traits::DataQueueTrait>,
    pub realtime_bus: Arc<gateway_core::pipeline::RealtimeBus>,
    pub passthrough: Option<Arc<gateway_core::north::server::MqttPacketPassthrough>>,
}

impl ConfigRefs {
    pub fn load_full(&self) -> std::sync::Arc<GatewayConfig> {
        self.config.load_full()
    }
    pub fn load(&self) -> std::sync::Arc<GatewayConfig> {
        self.config.load_full()
    }
    pub fn store(&self, new_cfg: std::sync::Arc<GatewayConfig>) {
        self.config.store(new_cfg);
        // U-4：配置成功生效即进入新代次；写审计据此标注「写入时的配置代次」。
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    /// 当前配置代次（0 为启动时载入的初始配置）。
    pub fn generation(&self) -> u64 {
        self.generation.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// 平台基础设施依赖聚合：GPIO/NTP/蜂窝/诊断/指标/磁盘历史/审计/license
#[derive(Clone)]
pub struct PlatformRefs {
    pub gpio: Arc<Mutex<GpioController>>,
    pub ntp: Arc<NtpManager>,
    pub cellular: Option<Arc<gateway_core::platform::cellular::CellularManager>>,
    pub diagnostics: Arc<Diagnostics>,
    pub metrics: Arc<gateway_core::engine::metrics::Metrics>,
    pub disk_history: Arc<gateway_core::engine::monitor::health::DiskHistoryStore>,
    /// 自愈事件存储（真实执行记录，供 /api/watchdog/events 读取）
    pub heal_events: Arc<crate::web::heal::HealEventStore>,
    /// License 校验器（启动期创建，挂在平台 refs 而非 config refs，
    /// 因为它的存在与配置节独立——未配置 license 节时也照常构造）。
    pub license: Arc<gateway_core::license::LicenseManager>,
    /// 审计日志（跨域横切：config/devices/history/uplink/system 等域均写入，
    /// 故归平台基础设施 refs，而非任一功能域 refs）。
    pub audit: Arc<gateway_core::engine::audit::AuditLog>,
    /// API 限流规则 + 访问日志（SQLite 持久化，中间件在请求路径上执行规则）
    pub rate_rules: Arc<gateway_core::config::RateRuleStore>,
    /// 数据质量规则（SQLite 持久化；启用规则安装到处理管道快照后真实执行）
    pub quality_rule_store: Arc<gateway_core::config::QualityRuleStore>,
    /// 质量规则安装端口（与处理管道共享同一运行时实例）。
    /// DD-14：替代进程级全局 static——写接口经此把规则装到运行时实例上，
    /// `web/api` 无需引用 `gateway_core::pipeline`。
    pub quality_rule_installer:
        Arc<dyn gateway_core::engine::quality_rule_port::QualityRuleInstaller>,
    /// API 密钥（SQLite，仅存哈希与预览；鉴权中间件查表）
    pub api_keys: Arc<gateway_core::config::ApiKeyStore>,
    /// 计划任务（SQLite；调度执行器轮询到期任务并回写执行结果）
    pub sched_tasks: Arc<gateway_core::config::ScheduledTaskStore>,
    /// ROI-09：写请求幂等键缓存（同一 key 的重复提交返回首次结果）。
    pub write_idempotency: Arc<crate::web::write_idempotency::WriteIdempotencyStore>,
}

/// 共享应用状态（按子系统分组：config / north / south / platform）
///
/// Clone 由字段 derive 自动派生：所有字段都是 `Arc<T>` / `ArcSwap<T>` /
/// `Clone` 子结构，对底层状态仅做引用计数 `+1`，语义与原手写 Clone 完全一致。
/// 注意：当字段存在 `WebConfig`（不含 Arc），需要 `WebConfig: Clone`（已具备）。
#[derive(Clone)]
pub struct AppState {
    pub config: ConfigRefs,
    pub north: NorthRefs,
    pub south: SouthRefs,
    pub platform: PlatformRefs,
    pub web: WebConfig,
    /// 全局速率限制状态（每实例独立，避免多 Router 串扰）
    pub rate_limiter: Arc<crate::web::middleware::RateLimiter>,
}

/// `/api/metrics` 的最小依赖面：指标、北向队列/分发器与实时总线。
/// 避免只读导出接口持有 config、OTA、证书等无关能力。
#[derive(Clone)]
pub(crate) struct MetricsApiState {
    pub metrics: Arc<gateway_core::engine::metrics::Metrics>,
    pub north_feed: Option<gateway_core::north::NorthSender>,
    pub north_dispatcher: Arc<gateway_core::north::NorthDispatcher>,
    pub realtime_bus: Arc<gateway_core::pipeline::RealtimeBus>,
}

impl axum::extract::FromRef<Arc<AppState>> for MetricsApiState {
    fn from_ref(state: &Arc<AppState>) -> Self {
        Self {
            metrics: state.platform.metrics.clone(),
            north_feed: state.north.north_feed.clone(),
            north_dispatcher: state.north.north_dispatcher.clone(),
            realtime_bus: state.south.realtime_bus.clone(),
        }
    }
}

/// 版本信息
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub(crate) struct VersionInfo {
    pub(crate) version: &'static str,
    pub(crate) build_time: &'static str,
    pub(crate) git_hash: &'static str,
}

/// 队列健康阈值（行数）。
///
/// BUG-L：前端原本自己写死 `queueWarning=100 / queueError=1000`，而后端唯一口径是
/// `gateway_core::queue::limit` 的 `BACKLOG_WARN_ROWS=10_000` /
/// `BACKPRESSURE_ROWS=100_000`。同一队列长度在「总览告警」与「健康报告」里
/// 会得到完全相反的结论。这里把后端阈值随 `/api/status` 一起下发，前端只消费不猜测。
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub(crate) struct QueueThresholds {
    /// 积压预警阈值（行）：超过即提示「观察是否继续增长」
    pub(crate) warning: i64,
    /// 背压/告警阈值（行）：超过即判定上行消费不及，持续丢数风险
    pub(crate) error: i64,
    /// 容量淘汰线（行）：达到即由存储层物理删除最旧数据（`queue.max_rows` 的 90%）。
    ///
    /// DD-51：前端「断连续传」页曾把本值写死为 100000（那是背压阈值，不是淘汰线），
    /// 与真实淘汰口径不一致。现在由后端与 `capacity_pressure_rows` 同源下发，
    /// 未下发时前端显示「—」，不再猜测。
    #[serde(default)]
    pub(crate) evict: i64,
}

/// 运行状态
///
/// Dashboard 一次性返回的汇总字段：避免前端 N+1 轮询
/// （device 列表 / bus 列表 / 指标猜测表）。
/// `today_alerts` / `collect_today` 由后端 Metrics 的当日滚动计数器提供
/// （UTC 跨日自动清零：告警在 AlarmEngine 触发时累加、采集在 record_collect 时累加）。
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub(crate) struct RunStatus {
    pub(crate) online_devices: usize,
    pub(crate) total_devices: usize,
    pub(crate) total_points: usize,
    pub(crate) bus_count: usize,
    pub(crate) queue_length: usize,
    /// 队列阈值（后端单一来源）；旧版本服务端不带该字段时前端回落到内置默认值
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub(crate) queue_thresholds: Option<QueueThresholds>,
    pub(crate) cpu_usage: f32,
    pub(crate) mem_usage: f32,
    pub(crate) today_alerts: u32,
    pub(crate) collect_today: u32,
    /// **点位粒度**的运行态行（一行 = 一个点位，不是一台设备）。
    ///
    /// 来源 `state.south.scheduler.device_status()`：模板展开后的每个点位都有一行，
    /// 因此 `point_rows.len()` ≥ 设备数（1 台 4 点位的设备会产出 4 行）。
    /// 设备级在线数请看 `online_devices` / `total_devices`（已按 device_id 去重）。
    /// 字段名从 `devices` 更名而来：旧名让消费方误以为是设备粒度
    /// （实测 4 行 / `total_devices`=1）。
    pub(crate) point_rows: Vec<DeviceStatus>,
}

/// IO 控制请求
#[derive(Deserialize)]
pub(crate) struct IoControlRequest {
    pub(crate) action: String,
}

/// OTA 状态
#[derive(Serialize, Default, ts_rs::TS)]
#[ts(export)]
pub(crate) struct OtaStatus {
    pub(crate) progress: u8,
    pub(crate) status: String,
    pub(crate) error: Option<String>,
}

/// 内置模拟消费者（SimConsumer）状态快照
///
/// 字段口径：
///
/// - `enabled` = **配置意图**（`[sim_consumer].enabled`，启动时是否自动拉起）；
/// - `running` = **实际运行态**（run 循环是否在跑）。
///
/// 两者必须同时下发：只看 `enabled` 无法区分「配置开了但被 MQTT 互斥挡住」
/// 与「根本没配」，只看 `running` 又无法解释「为什么没跑」。
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub(crate) struct SimConsumerStatus {
    /// 是否正在运行（实际运行态）。
    pub(crate) running: bool,
    /// 配置意图：启动时是否自动拉起。
    pub(crate) enabled: bool,
    /// 累计成功消费（ack）的数据条数。
    pub(crate) consumed: u64,
    /// 累计成功消费的批次数。
    pub(crate) batches: u64,
    /// 当前队列积压条数（实时读取队列长度）。
    pub(crate) queue_len: usize,
    /// 最近一次消费成功时刻（epoch 毫秒）；尚未消费过时为 null。
    pub(crate) last_consumed_at_ms: Option<u64>,
    /// 本次运行启动时刻（epoch 毫秒）；未运行时为 null。
    pub(crate) started_at_ms: Option<u64>,
    /// 本次运行已持续时长（毫秒）；未运行时为 null。
    pub(crate) uptime_ms: Option<u64>,
    /// 单批出队条数。
    pub(crate) batch_size: usize,
    /// 队列为空时的轮询间隔（毫秒）。
    pub(crate) interval_ms: u64,
    /// 每消费满多少条打一条 INFO 摘要日志（0 = 不打）。
    pub(crate) log_every: usize,
    /// 无法启动的可读原因（如 `mqtt_enabled`）；无阻塞时为 null。
    pub(crate) blocked_reason: Option<String>,
}

/// 历史查询参数
#[derive(Deserialize)]
pub(crate) struct HistoryQuery {
    pub(crate) point_id: String,
    /// 起始时间戳（毫秒）。缺省为 `end` 往前 24 小时
    #[serde(default)]
    pub(crate) start: Option<i64>,
    /// 结束时间戳（毫秒）。缺省为当前时间
    #[serde(default)]
    pub(crate) end: Option<i64>,
    #[serde(default = "default_limit")]
    pub(crate) limit: usize,
    /// 降采样时间桶宽度（秒）。缺省 / 0 = 不降采样（返回原始行）。
    ///
    /// P2-1：桶宽 ≥ 60 且窗口跨过 24 小时时，旧段直接读分钟聚合表
    /// （`data_queue_aggregated`），避免长窗口查询扫原始大表。
    #[serde(default)]
    pub(crate) downsample: Option<u32>,
}

fn default_limit() -> usize {
    1000
}

// ===== 统一响应体 =====

/// Vue axios 友好的统一响应格式
#[derive(Serialize)]
pub struct ApiResponse<T: Serialize> {
    pub code: i32,
    pub message: String,
    pub data: Option<T>,
    /// 失败时：同请求原样重发是否可能成功。
    ///
    /// 客户端不用再自己维护「哪些码能重试」的硬编码表；`WRITE_UNCERTAIN(5102)`
    /// 恒为 false（设备可能已执行，重试会造成重复动作）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    /// 失败分类（client / device / auth / server），告诉调用方「该改什么」。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<&'static str>,
    /// 可选的结构化错误上下文（如 DI 冲突的 reason_code / 点位 ID）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl<T: Serialize> ApiResponse<T> {
    pub fn ok(data: T) -> Self {
        Self {
            code: 0,
            message: "success".into(),
            data: Some(data),
            retryable: None,
            category: None,
            details: None,
        }
    }
    pub fn err(code: i32, msg: impl Into<String>) -> Self {
        Self {
            code,
            message: msg.into(),
            data: None,
            retryable: Some(crate::web::error_codes::retryable(code)),
            category: Some(crate::web::error_codes::category(code)),
            details: None,
        }
    }
}

impl<T: Serialize> axum::response::IntoResponse for ApiResponse<T> {
    fn into_response(self) -> axum::response::Response {
        use axum::response::Json;
        // 业务码 → HTTP 状态的唯一映射入口见 `web::error_codes::http_status`：
        // 4xxx/6xxx → 400、7xxx → 403、8xxx → 401/403、4290 → 429、
        // 5xxx → 500（5003 → 503）、3001 → 504。
        // 这样 handler 只需给业务码，不必重复判断 HTTP 状态。
        let status = crate::web::error_codes::http_status(self.code);
        (
            status,
            Json(serde_json::to_value(&self).unwrap_or_default()),
        )
            .into_response()
    }
}

#[cfg(test)]
mod status_mapping_tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;

    fn err_status(code: i32) -> StatusCode {
        ApiResponse::<()>::err(code, "x").into_response().status()
    }

    #[test]
    fn client_correctable_codes_map_to_400() {
        assert_eq!(err_status(4000), StatusCode::BAD_REQUEST);
        // R3：4004 是「资源不存在」，必须是 404（与 ApiError::not_found 一致），
        // 不能落进 4xxx 的 400 兜底。
        assert_eq!(err_status(4004), StatusCode::NOT_FOUND);
        // 用户域校验码（原 5001/5002/5003，方案 B 后归入 4xxx 以得到 400）
        assert_eq!(err_status(4005), StatusCode::BAD_REQUEST);
        assert_eq!(err_status(4006), StatusCode::BAD_REQUEST);
        assert_eq!(err_status(4007), StatusCode::BAD_REQUEST);
        // 公式错误：由用户配置触发，属客户端可纠正（R3 从 7000→403 移出）
        assert_eq!(err_status(4008), StatusCode::BAD_REQUEST);
        // 设备分组业务码：此前被误映射成 500
        assert_eq!(err_status(6001), StatusCode::BAD_REQUEST);
        assert_eq!(err_status(6002), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn server_side_codes_stay_500_and_ok_is_200() {
        assert_eq!(err_status(5101), StatusCode::INTERNAL_SERVER_ERROR);
        // G-02：写结果未知（5102）同样归 5xx——服务端无法确认写是否生效，
        // 不能当成客户端可纠正的 400。
        assert_eq!(err_status(5102), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(err_status(5001), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(ApiResponse::ok(()).into_response().status(), StatusCode::OK);
    }

    /// O2：失败响应必须自带来 `retryable` / `category`，客户端不再自维护重试表。
    #[test]
    fn error_envelope_carries_retryable_and_category() {
        let body = serde_json::to_value(ApiResponse::<()>::err(
            crate::web::error_codes::WRITE_UNCERTAIN,
            "回读不一致",
        ))
        .unwrap();
        assert_eq!(body["code"], 5102);
        assert_eq!(body["retryable"], false, "写不确定禁止自动重试");
        assert_eq!(body["category"], "server");

        let busy = serde_json::to_value(ApiResponse::<()>::err(
            crate::web::error_codes::BUS_BUSY,
            "采集运行中",
        ))
        .unwrap();
        assert_eq!(busy["retryable"], true);
        assert_eq!(busy["category"], "device");

        // 成功响应不带这两个字段，避免前端把「有字段」当失败信号
        let ok = serde_json::to_value(ApiResponse::ok(1)).unwrap();
        assert!(ok.get("retryable").is_none());
        assert!(ok.get("category").is_none());
    }

    /// R1：业务码走 `ApiResponse` 时，授权/鉴权/限流/依赖不可用必须得到
    /// 与 `ApiError` 路径一致的 HTTP 语义，而不是一律 500。
    #[test]
    fn privileged_codes_keep_their_http_semantics() {
        // 授权
        assert_eq!(err_status(7001), StatusCode::FORBIDDEN);
        assert_eq!(err_status(7003), StatusCode::FORBIDDEN);
        assert_eq!(err_status(7000), StatusCode::FORBIDDEN);
        // 鉴权：未认证 401，权限不足 403
        assert_eq!(err_status(8000), StatusCode::UNAUTHORIZED);
        assert_eq!(err_status(8003), StatusCode::FORBIDDEN);
        assert_eq!(err_status(8004), StatusCode::FORBIDDEN);
        assert_eq!(err_status(8005), StatusCode::FORBIDDEN);
        // 限流 / 依赖不可用 / 上游超时
        assert_eq!(err_status(4290), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(err_status(5003), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err_status(8101), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err_status(3001), StatusCode::GATEWAY_TIMEOUT);
    }
}

#[cfg(test)]
mod export_ts {
    use gateway_core::config::{ConfigVersion, DeviceConfig, GatewayConfig, PointConfig};
    use ts_rs::TS;

    #[test]
    fn export_ts_types() {
        let out = std::path::Path::new("../gateway-web/src/api/generated");
        std::fs::create_dir_all(out).expect("create generated dir");
        GatewayConfig::export_all_to(out).expect("GatewayConfig");
        PointConfig::export_all_to(out).expect("PointConfig");
        DeviceConfig::export_all_to(out).expect("DeviceConfig");
        ConfigVersion::export_all_to(out).expect("ConfigVersion");
        crate::web::types::VersionInfo::export_all_to(out).expect("VersionInfo");
        crate::web::types::QueueThresholds::export_all_to(out).expect("QueueThresholds");
        crate::web::types::RunStatus::export_all_to(out).expect("RunStatus");
        crate::web::types::OtaStatus::export_all_to(out).expect("OtaStatus");
        crate::web::types::SimConsumerStatus::export_all_to(out).expect("SimConsumerStatus");
        // D3：死信 DTO（列表响应里嵌 `DeadLetterDto[]`）
        crate::web::traits::DeadLetterDto::export_all_to(out).expect("DeadLetterDto");
        gateway_core::south::protocol::registry::ProtocolCapabilities::export_all_to(out)
            .expect("ProtocolCapabilities");
        // F-11：调度时序端点响应体（含嵌套 TimelineGroup/Sample/Overlap）
        gateway_core::south::scheduler::ScheduleTimeline::export_all_to(out)
            .expect("ScheduleTimeline");
        println!("TS types exported to {:?}", out);
    }

    /// DD-22：前端不再手抄 serde 默认值——把后端真实默认值导出为同源 TS 常量。
    ///
    /// 测试名包含 `export_ts_types`，会随 `npm run types:export` 一起执行；
    /// 默认值今后只在 `gateway-core/src/config/*.rs` 维护一份。
    #[test]
    fn export_ts_types_web_defaults() {
        use gateway_core::config::{
            BusConfig, MqttConfig, QueueConfig, SimConsumerConfig, WebConfig,
        };

        let out = std::path::Path::new("../gateway-web/src/api/generated");
        std::fs::create_dir_all(out).expect("create generated dir");
        let empty = serde_json::json!({});
        let web: WebConfig = serde_json::from_value(empty.clone()).expect("web defaults");
        let mqtt: MqttConfig = serde_json::from_value(empty.clone()).expect("mqtt defaults");
        let sim: SimConsumerConfig = serde_json::from_value(empty).expect("sim_consumer defaults");
        let queue = QueueConfig::default();
        let bus = BusConfig::default().reconnect_backoff;

        let body = format!(
            "// 本文件由 `npm run types:export`（cargo test export_ts_types_web_defaults）生成，请勿手改。\n\
             import type {{ MqttConfig, SimConsumerConfig, WebConfig }} from '../types'\n\n\
             export const DEFAULT_WEB = {web} as unknown as WebConfig;\n\
             export const DEFAULT_MQTT = {mqtt} as unknown as MqttConfig;\n\
             export const DEFAULT_SIM_CONSUMER = {sim} as unknown as SimConsumerConfig;\n\
             export const DEFAULT_QUEUE: {{ max_rows: number }} = {queue};\n\
             export const DEFAULT_BUS_RECONNECT_BACKOFF: {{ seconds: number[]; jitter_ratio: number }} = {bus};\n",
            web = serde_json::to_string_pretty(&web).expect("serialize web"),
            mqtt = serde_json::to_string_pretty(&mqtt).expect("serialize mqtt"),
            sim = serde_json::to_string_pretty(&sim).expect("serialize sim"),
            queue = serde_json::to_string_pretty(&queue).expect("serialize queue"),
            bus = serde_json::to_string_pretty(&bus).expect("serialize bus"),
        );
        std::fs::write(out.join("configDefaults.generated.ts"), body)
            .expect("write config defaults");
    }
}
