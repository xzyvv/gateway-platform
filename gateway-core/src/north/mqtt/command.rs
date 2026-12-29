//! MQTT 反向控制（下行写指令）管线。
//!
//! 职责边界：
//! - 只负责协议无关的指令校验、TTL、request_id 去重、响应组装与发布；
//! - 实际点位写入通过 [`PointWriteExecutor`] 端口注入，由 gateway-api 适配到
//!   与 HTTP 写相同的 `execute_point_writes` 服务（白名单/范围/三态/审计/指标）；
//! - 响应走独立的 QoS 发布（与数据 outbox/断点续传队列隔离），且登记
//!   `pending_ack` 槽位，避免 PubAck 偷走数据发布的 FIFO 队头。

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use super::*;
use crate::config::{MQTT_COMMAND_OPERATOR_MAX_LEN, MQTT_COMMAND_TTL_MAX_MS};
use crate::engine::metrics::Metrics;
use crate::engine::write::{PointWriteResult, WriteOutcome, WriteRequest};

#[path = "command_dedup.rs"]
mod command_dedup;
use command_dedup::DedupCache;

/// 单条指令 payload 上限（防御超大报文占用内存/解析 CPU）。
pub const MAX_COMMAND_PAYLOAD_BYTES: usize = 64 * 1024;
/// 指令事件循环 → worker 的有界通道容量；满时丢弃并计数，不阻塞事件循环。
pub const COMMAND_CHANNEL_CAPACITY: usize = 64;
/// request_id 去重缓存保底保留时长（毫秒）与条目上限。
/// 保底时长对齐指令允许的最大 TTL，确保指令在自身有效期内重复投递都能命中幂等回放。
const DEDUP_TTL_MS: u64 = MQTT_COMMAND_TTL_MAX_MS;
const DEDUP_MAX_ENTRIES: usize = 1024;
// DedupCache 实现位于 command_dedup.rs（与 command.rs 共享常量）。

/// 点位写执行器端口：由上层（gateway-api）注入，复用统一写服务。
pub trait PointWriteExecutor: Send + Sync {
    fn execute_writes<'a>(
        &'a self,
        writes: Vec<WriteRequest>,
        operator: Option<String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<PointWriteResult>, String>> + Send + 'a>>;
}

/// 响应中的逐条写结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CommandResultItem {
    pub id: String,
    /// ok / failed / uncertain
    pub outcome: String,
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// 指令响应 JSON 契约（version=1）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CommandResponse {
    pub version: u32,
    pub request_id: String,
    pub gw_id: String,
    pub op: String,
    /// ok / partial / failed / rejected
    pub status: String,
    pub code: String,
    pub message: String,
    pub results: Vec<CommandResultItem>,
    pub ts: u64,
}

/// 最近一次指令处理健康快照（供状态接口/调试面板展示）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct CommandHealth {
    pub last_received_at_ms: Option<u64>,
    pub last_processed_at_ms: Option<u64>,
    pub last_request_id: String,
    pub last_status: String,
    pub last_code: String,
    pub last_message: String,
}

#[derive(Debug, Deserialize)]
struct RawCommand {
    #[serde(default)]
    version: Option<u32>,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    gw_id: Option<String>,
    #[serde(default)]
    op: Option<String>,
    #[serde(default)]
    ts: Option<u64>,
    #[serde(default)]
    ttl_ms: Option<u64>,
    #[serde(default)]
    operator: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    writes: Option<Vec<RawWrite>>,
}

#[derive(Debug, Deserialize)]
struct RawWrite {
    id: String,
    value: f64,
}

/// 指令处理器：事件循环 worker 与本地调试接口共用同一条管线。
pub(crate) struct CommandProcessor {
    config: MqttConfig,
    metrics: Arc<Metrics>,
    dedup: parking_lot::Mutex<DedupCache>,
    executor: parking_lot::RwLock<Option<Arc<dyn PointWriteExecutor>>>,
    /// 串行化处理（单 worker 本就串行；本地调试注入并发时也保证去重原子）
    process_lock: tokio::sync::Mutex<()>,
    /// 最近一次指令处理健康快照
    health: parking_lot::RwLock<CommandHealth>,
    /// Broker 环回调试等待者：request_id → (响应, 响应发布是否成功) oneshot
    debug_waiters: parking_lot::Mutex<HashMap<String, oneshot::Sender<(CommandResponse, bool)>>>,
}

impl CommandProcessor {
    pub(crate) fn new(config: MqttConfig, metrics: Arc<Metrics>) -> Self {
        Self {
            config,
            metrics,
            dedup: parking_lot::Mutex::new(DedupCache::default()),
            executor: parking_lot::RwLock::new(None),
            process_lock: tokio::sync::Mutex::new(()),
            health: parking_lot::RwLock::new(CommandHealth::default()),
            debug_waiters: parking_lot::Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn set_executor(&self, executor: Option<Arc<dyn PointWriteExecutor>>) {
        *self.executor.write() = executor;
    }

    /// 最近一次指令处理健康快照。
    pub(crate) fn health_snapshot(&self) -> CommandHealth {
        self.health.read().clone()
    }

    /// 注册 Broker 环回调试等待者（须在发布指令前调用，避免响应先到）。
    pub(crate) fn register_debug_waiter(
        &self,
        request_id: &str,
    ) -> Result<oneshot::Receiver<(CommandResponse, bool)>, String> {
        let mut map = self.debug_waiters.lock();
        if map.contains_key(request_id) {
            return Err(format!(
                "request_id \"{request_id}\" 已有 Broker 环回调试请求正在等待响应"
            ));
        }
        let (tx, rx) = oneshot::channel();
        map.insert(request_id.to_string(), tx);
        Ok(rx)
    }

    pub(crate) fn cancel_debug_waiter(&self, request_id: &str) {
        self.debug_waiters.lock().remove(request_id);
    }

    /// worker 处理完 Broker 下行指令后唤醒对应调试等待者（本地注入不调用）。
    pub(crate) fn notify_debug_waiters(&self, response: &CommandResponse, publish_ok: bool) {
        if let Some(tx) = self.debug_waiters.lock().remove(&response.request_id) {
            let _ = tx.send((response.clone(), publish_ok));
        }
    }

    /// 处理一条原始 payload，返回响应（不负责发布），并更新健康快照。
    pub(crate) async fn handle(&self, payload: &[u8]) -> CommandResponse {
        self.health.write().last_received_at_ms = Some(now_ms());
        let response = self.handle_inner(payload).await;
        {
            let mut health = self.health.write();
            health.last_processed_at_ms = Some(now_ms());
            health.last_request_id = response.request_id.clone();
            health.last_status = response.status.clone();
            health.last_code = response.code.clone();
            health.last_message = response.message.clone();
        }
        response
    }

    async fn handle_inner(&self, payload: &[u8]) -> CommandResponse {
        let _guard = self.process_lock.lock().await;
        let now = now_ms();
        let gw_id = self.config.effective_gateway_id().to_string();
        if payload.len() > MAX_COMMAND_PAYLOAD_BYTES {
            return self.reject(
                "",
                &gw_id,
                "",
                "INVALID_PAYLOAD",
                format!(
                    "指令 payload 过大（{} 字节 > 上限 {} 字节）",
                    payload.len(),
                    MAX_COMMAND_PAYLOAD_BYTES
                ),
            );
        }
        let value: serde_json::Value = match serde_json::from_slice(payload) {
            Ok(v) => v,
            Err(e) => {
                return self.reject(
                    "",
                    &gw_id,
                    "",
                    "INVALID_PAYLOAD",
                    format!("指令不是合法 JSON: {e}"),
                );
            }
        };
        let raw: RawCommand = match serde_json::from_value(value.clone()) {
            Ok(r) => r,
            Err(e) => {
                let rid = value
                    .get("request_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                return self.reject(
                    &rid,
                    &gw_id,
                    "",
                    "INVALID_PAYLOAD",
                    format!("指令字段不合法: {e}"),
                );
            }
        };
        let rid_raw = raw.request_id.clone().unwrap_or_default();
        let request_id = rid_raw.trim().to_string();
        if request_id.is_empty()
            || request_id.chars().count() > 128
            || request_id.chars().any(|c| c.is_control())
        {
            return self.reject(
                &request_id,
                &gw_id,
                raw.op.as_deref().unwrap_or(""),
                "INVALID_REQUEST_ID",
                "request_id 必须为非空字符串（<=128 字符且不含控制字符）",
            );
        }
        if raw.version != Some(1) {
            let resp = self.reject(
                &request_id,
                &gw_id,
                raw.op.as_deref().unwrap_or(""),
                "UNSUPPORTED_VERSION",
                format!("仅支持 version=1，当前 {:?}", raw.version),
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        let op = raw.op.clone().unwrap_or_default();
        if op != "write_points" {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "UNSUPPORTED_OP",
                format!("仅支持 op=write_points，当前 \"{op}\""),
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        let req_gw = raw.gw_id.as_deref().unwrap_or("").trim();
        if !req_gw.is_empty() && req_gw != gw_id {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "GW_MISMATCH",
                format!("指令 gw_id=\"{req_gw}\" 与网关标识 \"{gw_id}\" 不一致"),
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        // 去重优先于 TTL：重复投递回放首次响应，不因首次响应已接近/超过 TTL 而改变。
        if let Some(cached) = self.dedup.lock().get(&request_id, now) {
            self.metrics.inc_mqtt_command_replayed();
            return cached;
        }
        let ttl_ms = raw.ttl_ms.unwrap_or(self.config.command.default_ttl_ms);
        if !(1..=MQTT_COMMAND_TTL_MAX_MS).contains(&ttl_ms) {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "INVALID_TTL",
                format!("ttl_ms={ttl_ms} 超出允许范围 [1, {MQTT_COMMAND_TTL_MAX_MS}]"),
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        let expires_at = match raw.ts.filter(|t| *t > 0) {
            Some(ts) => ts.saturating_add(ttl_ms),
            None => now.saturating_add(ttl_ms),
        };
        if now > expires_at {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "EXPIRED",
                format!("指令已过期（ts+ttl_ms={expires_at}，当前 {now}）"),
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        if let Some(key) = raw.idempotency_key.as_deref() {
            if key.chars().count() > 128 || key.chars().any(|c| c.is_control()) {
                let resp = self.reject(
                    &request_id,
                    &gw_id,
                    &op,
                    "INVALID_IDEMPOTENCY_KEY",
                    "idempotency_key 长度不能超过 128 字符且不能含控制字符",
                );
                self.cache_and_count(request_id, resp.clone(), now);
                return resp;
            }
        }
        let operator_raw = raw.operator.unwrap_or_default();
        let operator = operator_raw.trim().to_string();
        if operator.chars().count() > MQTT_COMMAND_OPERATOR_MAX_LEN
            || operator.chars().any(|c| c.is_control())
        {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "INVALID_OPERATOR",
                format!(
                    "operator 长度不能超过 {MQTT_COMMAND_OPERATOR_MAX_LEN} 字符且不能含控制字符"
                ),
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        let allowed = &self.config.command.allowed_operators;
        if !allowed.is_empty()
            && !allowed
                .iter()
                .any(|a| a.trim() == operator && !operator.is_empty())
        {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "OPERATOR_NOT_ALLOWED",
                if operator.is_empty() {
                    "已配置操作员白名单，指令必须携带 operator".to_string()
                } else {
                    format!("operator \"{operator}\" 不在允许列表中")
                },
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        let raw_writes = raw.writes.unwrap_or_default();
        if raw_writes.is_empty() {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "INVALID_PAYLOAD",
                "writes 不能为空",
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        if raw_writes.len() > self.config.command.max_writes {
            let resp = self.reject(
                &request_id,
                &gw_id,
                &op,
                "TOO_MANY_WRITES",
                format!(
                    "writes 数量 {} 超过上限 {}",
                    raw_writes.len(),
                    self.config.command.max_writes
                ),
            );
            self.cache_and_count(request_id, resp.clone(), now);
            return resp;
        }
        let mut seen = std::collections::HashSet::with_capacity(raw_writes.len());
        let mut writes = Vec::with_capacity(raw_writes.len());
        for w in raw_writes {
            let id = w.id.trim().to_string();
            if id.is_empty() || id.chars().count() > 256 || id.chars().any(|c| c.is_control()) {
                let resp = self.reject(
                    &request_id,
                    &gw_id,
                    &op,
                    "INVALID_POINT_ID",
                    "writes[].id 必须为非空字符串（<=256 字符且不含控制字符）",
                );
                self.cache_and_count(request_id, resp.clone(), now);
                return resp;
            }
            if !seen.insert(id.clone()) {
                let resp = self.reject(
                    &request_id,
                    &gw_id,
                    &op,
                    "DUPLICATE_POINT",
                    format!("writes 中存在重复点位 id: {id}"),
                );
                self.cache_and_count(request_id, resp.clone(), now);
                return resp;
            }
            if !w.value.is_finite() {
                let resp = self.reject(
                    &request_id,
                    &gw_id,
                    &op,
                    "INVALID_POINT_VALUE",
                    format!("点位 {id} 的写入值不是有限数值"),
                );
                self.cache_and_count(request_id, resp.clone(), now);
                return resp;
            }
            writes.push(WriteRequest { id, value: w.value });
        }

        let executor = self.executor.read().clone();
        let Some(executor) = executor else {
            // 启动期执行器尚未注入属于暂时状态：不写去重缓存，避免污染 request_id
            return self.reject(
                &request_id,
                &gw_id,
                &op,
                "EXECUTOR_UNAVAILABLE",
                "写执行器尚未就绪（网关仍在启动或写服务不可用）",
            );
        };
        let op_for_ctx = (!operator.is_empty()).then(|| operator.clone());
        let results = match executor.execute_writes(writes.clone(), op_for_ctx).await {
            Ok(r) => r,
            Err(e) => {
                let resp = CommandResponse {
                    version: 1,
                    request_id: request_id.clone(),
                    gw_id,
                    op,
                    status: "failed".to_string(),
                    code: "EXECUTOR_ERROR".to_string(),
                    message: format!("写执行失败: {e}"),
                    results: Vec::new(),
                    ts: now,
                };
                self.cache_and_count(request_id, resp.clone(), now);
                return resp;
            }
        };
        let resp = build_write_response(&request_id, &gw_id, &op, &writes, results, now);
        self.cache_and_count(request_id, resp.clone(), now);
        resp
    }

    fn reject(
        &self,
        request_id: &str,
        gw_id: &str,
        op: &str,
        code: &str,
        message: impl Into<String>,
    ) -> CommandResponse {
        self.metrics.inc_mqtt_command_rejected();
        CommandResponse {
            version: 1,
            request_id: request_id.to_string(),
            gw_id: gw_id.to_string(),
            op: op.to_string(),
            status: "rejected".to_string(),
            code: code.to_string(),
            message: message.into(),
            results: Vec::new(),
            ts: now_ms(),
        }
    }

    fn cache_and_count(&self, request_id: String, response: CommandResponse, now: u64) {
        match response.status.as_str() {
            "ok" => self.metrics.inc_mqtt_command_ok(),
            "partial" => self.metrics.inc_mqtt_command_partial(),
            "failed" => self.metrics.inc_mqtt_command_failed(),
            _ => {}
        }
        let ttl = response
            .ts
            .saturating_sub(now)
            .saturating_add(self.config.command.default_ttl_ms);
        self.dedup.lock().insert(request_id, response, now, ttl);
    }
}

fn build_write_response(
    request_id: &str,
    gw_id: &str,
    op: &str,
    writes: &[WriteRequest],
    results: Vec<PointWriteResult>,
    now: u64,
) -> CommandResponse {
    let mut items = Vec::with_capacity(results.len().max(writes.len()));
    let mut ok = 0usize;
    let mut uncertain = 0usize;
    let mut failed = 0usize;
    for (idx, result) in results.into_iter().enumerate() {
        let fallback = writes.get(idx);
        let id = if result.point_id.is_empty() {
            fallback.map(|w| w.id.clone()).unwrap_or_default()
        } else {
            result.point_id.clone()
        };
        let outcome = result.outcome.as_str();
        match result.outcome {
            WriteOutcome::Ok => ok += 1,
            WriteOutcome::Uncertain => uncertain += 1,
            WriteOutcome::Failed => failed += 1,
        }
        let message = match (result.reject, result.message) {
            (Some(reason), Some(msg)) => Some(format!("{}: {msg}", reason.as_str())),
            (Some(reason), None) => Some(reason.as_str().to_string()),
            (None, msg) => msg,
        };
        items.push(CommandResultItem {
            id,
            outcome: outcome.to_string(),
            value: result.value,
            message,
        });
    }
    let total = items.len();
    let (status, code, message) = if total > 0 && ok == total {
        ("ok", "OK", format!("全部写入成功（{ok}/{total}）"))
    } else if ok > 0 {
        (
            "partial",
            "PARTIAL",
            format!("部分成功（成功 {ok}，失败 {failed}，结果未知 {uncertain}，共 {total}）"),
        )
    } else if uncertain > 0 {
        (
            "failed",
            "WRITE_UNCERTAIN",
            format!("写入结果未知（失败 {failed}，结果未知 {uncertain}，共 {total}）；请先读回核实，不要自动重试"),
        )
    } else {
        (
            "failed",
            "WRITE_FAILED",
            format!("写入失败（失败 {failed}，共 {total}）"),
        )
    };
    CommandResponse {
        version: 1,
        request_id: request_id.to_string(),
        gw_id: gw_id.to_string(),
        op: op.to_string(),
        status: status.to_string(),
        code: code.to_string(),
        message,
        results: items,
        ts: now,
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 指令 worker：串行处理事件循环投递的 payload，并通过同一客户端发布响应。
pub(crate) async fn command_worker_loop(mut rx: mpsc::Receiver<Vec<u8>>, client: Arc<MqttClient>) {
    tracing::info!("mqtt command worker started");
    loop {
        tokio::select! {
            _ = wait_shutdown(&client.shutdown, &client.stopping) => break,
            msg = rx.recv() => {
                let Some(payload) = msg else { break; };
                let response = client.command.handle(&payload).await;
                let topic = client.config.command_response_topic();
                let bytes = match serde_json::to_vec(&response) {
                    Ok(b) => b,
                    Err(e) => {
                        tracing::error!("mqtt command response serialize failed: {e}");
                        continue;
                    }
                };
                let publish_ok = client.publish_command_response(&topic, bytes).await;
                if !publish_ok {
                    tracing::warn!(
                        "mqtt command response publish failed (request_id={}, topic={})",
                        response.request_id,
                        topic
                    );
                }
                // Broker 环回调试：响应发布后唤醒等待者（本地注入路径不经过 worker，不会触发）
                client.command.notify_debug_waiters(&response, publish_ok);
            }
        }
    }
    tracing::info!("mqtt command worker stopped");
}

impl MqttClient {
    /// 注入/替换点位写执行器（bootstrap 在 AppState 构造完成后调用）。
    pub fn set_command_executor(&self, executor: Option<Arc<dyn PointWriteExecutor>>) {
        self.command.set_executor(executor);
    }

    /// 指令订阅是否处于已订阅状态（供状态查询/调试面板展示）。
    pub fn command_subscribed(&self) -> bool {
        self.command_subscribed
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// 指令主题订阅失败原因（Broker 拒绝 SUBACK 或订阅请求发送失败）。
    pub fn command_subscribe_error(&self) -> Option<String> {
        self.command_subscribe_error.read().clone()
    }

    /// 本地注入一条指令走同一管线（调试接口使用，不经过 broker）。
    pub async fn simulate_command(&self, payload: &[u8]) -> CommandResponse {
        self.command.handle(payload).await
    }

    /// 最近一次指令处理健康快照。
    pub fn command_health(&self) -> CommandHealth {
        self.command.health_snapshot()
    }

    /// Broker 环回调试：发布指令到指令主题，等待 Broker 投递回本网关订阅并由
    /// worker 处理完成后返回同一响应（验证真实订阅/发布/ACL 全链路）。
    pub async fn broker_loopback_command(&self, payload: &[u8]) -> Result<CommandResponse, String> {
        if !self.config.command.enabled {
            return Err("MQTT 反向控制未启用".to_string());
        }
        if !self.is_connected() {
            return Err("MQTT 未连接，无法经 Broker 环回调试".to_string());
        }
        if !self.command_subscribed() {
            return Err(match self.command_subscribe_error() {
                Some(err) => format!("网关尚未成功订阅指令主题：{err}"),
                None => "网关尚未完成指令主题订阅（可能正在连接或订阅中，请稍后重试）".to_string(),
            });
        }
        if payload.len() > MAX_COMMAND_PAYLOAD_BYTES {
            return Err(format!(
                "指令 payload 过大（{} 字节 > 上限 {} 字节）",
                payload.len(),
                MAX_COMMAND_PAYLOAD_BYTES
            ));
        }
        let value: serde_json::Value =
            serde_json::from_slice(payload).map_err(|e| format!("指令不是合法 JSON: {e}"))?;
        let request_id = value
            .get("request_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if request_id.is_empty() {
            return Err("指令缺少 request_id，无法关联 Broker 环回响应".to_string());
        }
        let rx = self.command.register_debug_waiter(&request_id)?;
        let topic = self.config.command_topic();
        let qos = self.config.command.qos;
        if let Err(e) = self
            .publish_side_channel(&topic, payload.to_vec(), qos)
            .await
        {
            self.command.cancel_debug_waiter(&request_id);
            return Err(format!("发布指令到 Broker 失败（topic={topic}）: {e}"));
        }
        match tokio::time::timeout(Duration::from_secs(15), rx).await {
            Ok(Ok((resp, true))) => Ok(resp),
            Ok(Ok((resp, false))) => Err(format!(
                "网关已处理指令（status={}, code={}），但响应发布失败：请检查 MQTT 连接状态、响应主题 \"{}\" 的发布 ACL",
                resp.status,
                resp.code,
                self.config.command_response_topic()
            )),
            Ok(Err(_)) => Err("Broker 环回等待被取消".to_string()),
            Err(_) => {
                self.command.cancel_debug_waiter(&request_id);
                Err(format!(
                    "等待 Broker 环回响应超时（15s）：请检查 Broker 是否把 {topic} 投递回本网关、ACL 是否放行订阅指令主题与发布响应主题、以及网关是否已订阅"
                ))
            }
        }
    }

    /// 发布指令响应：显式 QoS（默认 1），失败计数并告警。
    pub(super) async fn publish_command_response(&self, topic: &str, payload: Vec<u8>) -> bool {
        match self
            .publish_side_channel(topic, payload, self.config.command.qos)
            .await
        {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!(
                    "mqtt command response publish failed (topic={}): {}",
                    topic,
                    e
                );
                self.metrics.inc_mqtt_command_publish_failed();
                false
            }
        }
    }

    /// 侧通道发布（指令响应 / Broker 环回指令）：显式 QoS，登记 pending_ack 槽位
    /// 保证 PubAck 不会错位偷走数据发布的 FIFO 队头。
    pub(super) async fn publish_side_channel(
        &self,
        topic: &str,
        payload: Vec<u8>,
        qos_u8: u8,
    ) -> Result<(), String> {
        if !self.is_connected() {
            return Err("MQTT 未连接".to_string());
        }
        let _permit =
            tokio::time::timeout(Duration::from_secs(5), self.publish_semaphore.acquire())
                .await
                .map_err(|_| "发布通道繁忙（等待信号量超时）".to_string())?
                .map_err(|_| "发布信号量已关闭".to_string())?;
        let qos = qos_from_u8(qos_u8);
        if !qos_needs_ack(qos) {
            return self
                .client
                .publish(topic, qos, false, payload)
                .await
                .map_err(|e| e.to_string());
        }
        let ack_id = next_ack_id(&self.ack_id_gen);
        let (tx, mut rx) = oneshot::channel();
        self.pending_ack.lock().push_back(PendingAckSlot {
            ack_id,
            data_id: 0,
            tx,
        });
        match self.client.publish(topic, qos, false, payload).await {
            Ok(_) => {
                let ack_timeout = Duration::from_secs(self.config.ack_timeout_secs.unwrap_or(10));
                match tokio::time::timeout(ack_timeout, &mut rx).await {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(_)) => {
                        Err("发布未被 Broker 确认（连接断开或被 Broker 拒绝）".to_string())
                    }
                    Err(_) => {
                        let removed = remove_slot_and_count_orphan(
                            &self.pending_ack,
                            &self.orphan_acks,
                            ack_id,
                        );
                        if !removed && rx.try_recv().is_ok() {
                            // 超时与确认同时到达：槽位已被确认路径消费，视为成功
                            return Ok(());
                        }
                        tracing::warn!(
                            ack_id,
                            "mqtt side-channel ack timeout, slot reclaimed as orphan"
                        );
                        Err(format!(
                            "等待 Broker 确认超时（{}s 内未收到 PubAck/PubComp）",
                            ack_timeout.as_secs()
                        ))
                    }
                }
            }
            Err(e) => {
                remove_slot_by_ack_id(&self.pending_ack, ack_id);
                Err(e.to_string())
            }
        }
    }
}

#[cfg(test)]
#[path = "command_tests.rs"]
mod tests;
