//! 报警引擎（轻量版）
//!
//! 功能：
//! - 限值报警（高限 alarm_high / 低限 alarm_low）
//! - 状态去重：从正常→超限才触发，从超限→正常才发恢复通知
//! - MQTT 上报：报警/恢复事件发到 <mqtt_topic>/alarm
//!
//! 后续可扩展：变化率报警、持续时间去抖、多渠道推送、报警历史存储。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use parking_lot::{Mutex, RwLock};
use serde::Serialize;

/// r33-ALM1: 点级报警去抖持续时间（毫秒）。点持续超限 N 毫秒才触发报警，
/// 避免设备抖动（传感器在阈值 ±0.5% 振荡）反复 trigger/recover 导致上行风暴。
/// 默认 0 毫秒（向后兼容旧行为）。点位配置字段（待后续 config 迁移）：
/// `PointConfig::alarm_debounce_ms: Option<u64>`，None 即用 0。
const ALARM_DEBOUNCE_DEFAULT_MS: u64 = 0;

use crate::config::PointConfig;
use crate::engine::bus::{BusConsumerKind, RealtimeBus};
use crate::engine::metrics::Metrics;
use crate::engine::model::DataPoint;
use crate::engine::model::Quality;
use crate::engine::ports::AlarmPublisher;

/// 报警事件类型
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AlarmType {
    /// 高限报警
    High,
    /// 低限报警
    Low,
}

/// 报警事件（北向上报载荷，字段统一 snake_case）
#[derive(Debug, Clone, Serialize)]
pub struct AlarmEvent {
    /// 协议版本（与北向其余报文一致，固定 2）
    pub version: u8,
    /// 报文类型标记
    pub msg_type: &'static str,
    /// 事件唯一 ID（便于下游去重/幂等）
    pub event_id: String,
    /// 网关标识
    pub gateway_id: String,
    /// 设备标识
    pub device_id: String,
    /// 点位 ID
    pub point_id: String,
    /// 报警类型
    pub alarm_type: AlarmType,
    /// 触发/恢复时的值
    pub value: f64,
    /// 阈值：触发时为越限阈值；恢复时为该点位当前配置阈值，配置已移除时省略
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f64>,
    /// 事件：trigger=触发报警，recover=恢复正常
    pub event: String,
    /// 事件时间（UTC 毫秒）
    #[serde(rename = "occurred_at_ms")]
    pub timestamp: i64,
}

/// 生成报警事件唯一 ID（点位+事件+时间戳+进程内序号，保证同毫秒多次事件不重复）。
fn next_event_id(point_id: &str, event: &str, timestamp: i64) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{point_id}-{event}-{timestamp}-{seq}")
}

/// 报警引擎与磁盘告警共享的可热更新状态：点位阈值、发布端口与 topic 前缀。
///
/// 配置/模板热重载时由 `GatewayRuntime` 更新；引擎每次评估/发布读取最新快照，
/// 避免启动期快照导致点位阈值、MQTT 客户端或 topic 变更不生效。
pub struct AlarmRuntimeState {
    points: RwLock<HashMap<String, PointConfig>>,
    publisher: RwLock<Option<Arc<dyn AlarmPublisher>>>,
    /// 数据主题前缀（用于默认 `<topic>/alarm` 与 `<topic>/system/alarm`）
    topic: RwLock<String>,
    /// 自定义报警主题（None = 使用 `<topic>/alarm`）
    alarm_topic: RwLock<Option<String>>,
    /// 网关标识（报警事件携带，便于多网关汇聚时区分来源）
    gateway_id: RwLock<String>,
}

fn normalize_gateway_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "gateway".to_string()
    } else {
        trimmed.to_string()
    }
}

impl AlarmRuntimeState {
    pub fn new(
        points: Vec<PointConfig>,
        publisher: Option<Arc<dyn AlarmPublisher>>,
        topic: &str,
        gateway_id: &str,
    ) -> Self {
        let mut map = HashMap::with_capacity(points.len());
        for pt in points {
            map.insert(pt.id.clone(), pt);
        }
        Self {
            points: RwLock::new(map),
            publisher: RwLock::new(publisher),
            topic: RwLock::new(topic.to_string()),
            alarm_topic: RwLock::new(None),
            gateway_id: RwLock::new(normalize_gateway_id(gateway_id)),
        }
    }

    /// 更新网关标识（配置重载时同步）。
    pub fn set_gateway_id(&self, gateway_id: &str) {
        *self.gateway_id.write() = normalize_gateway_id(gateway_id);
    }

    /// 当前网关标识。
    pub fn gateway_id(&self) -> String {
        self.gateway_id.read().clone()
    }

    /// 设置自定义报警主题（None 或空白 = 使用 `<topic>/alarm`）。
    pub fn set_alarm_topic(&self, alarm_topic: Option<String>) {
        let normalized = alarm_topic
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        *self.alarm_topic.write() = normalized;
    }

    pub fn update_points(&self, points: Vec<PointConfig>) {
        let mut map = HashMap::with_capacity(points.len());
        for pt in points {
            map.insert(pt.id.clone(), pt);
        }
        *self.points.write() = map;
    }

    pub fn update_publisher(
        &self,
        publisher: Option<Arc<dyn AlarmPublisher>>,
        topic: Option<&str>,
    ) {
        *self.publisher.write() = publisher;
        if let Some(topic) = topic {
            *self.topic.write() = topic.to_string();
        }
    }

    pub(crate) fn point(&self, point_id: &str) -> Option<PointConfig> {
        self.points.read().get(point_id).cloned()
    }

    pub fn publisher(&self) -> Option<Arc<dyn AlarmPublisher>> {
        self.publisher.read().clone()
    }

    pub fn topic(&self) -> String {
        self.topic.read().clone()
    }

    /// 点位报警实际发布主题：自定义报警主题优先，否则 `<数据主题>/alarm`。
    pub fn point_alarm_topic(&self) -> String {
        if let Some(custom) = self.alarm_topic.read().clone() {
            return custom;
        }
        format!("{}/alarm", self.topic())
    }

    /// 系统磁盘告警主题：自定义报警主题下为 `<自定义报警主题>/system/alarm`，
    /// 否则 `<数据主题>/system/alarm`。
    pub fn disk_alarm_topic(&self) -> String {
        if let Some(custom) = self.alarm_topic.read().clone() {
            return format!("{}/system/alarm", custom.trim_end_matches('/'));
        }
        format!("{}/system/alarm", self.topic())
    }
}

/// 报警引擎
pub struct AlarmEngine {
    /// 点位配置 / 上报端口 / topic 的共享热更新状态
    shared: Arc<AlarmRuntimeState>,
    /// 报警状态（point_id → 当前激活的报警类型；不存在表示未报警）
    alarm_state: Arc<Mutex<HashMap<String, AlarmType>>>,
    /// r33-ALM1: 去抖候选（point_id → 首次观测到超限的时刻）。
    /// 点持续超限 N 毫秒后才正式 trigger，存中间态。
    /// 正常范围时移除；trigger 成功后也移除（已转 alarm_state）。
    pending_since: Arc<Mutex<HashMap<String, Instant>>>,
    /// 指标采集器（统计告警触发次数），None = 测试模式不统计
    metrics: Option<Arc<Metrics>>,
    /// r73-SD1：与 r61/r62 同型停机标志 + Notify。
    stopping: Arc<std::sync::atomic::AtomicBool>,
    stop_notify: Arc<tokio::sync::Notify>,
}

impl AlarmEngine {
    /// 创建报警引擎
    ///
    /// - `points`: 所有点位配置（用于查找阈值）
    /// - `mqtt`: 报警上报端口（当前唯一实现是 MQTT，另接渠道时新增实现即可）
    /// - `mqtt_topic`: MQTT 数据 topic，报警发到 `<topic>/alarm`
    /// - `metrics`: 指标采集器（统计触发次数）；None = 测试模式不统计
    pub fn new(
        points: Vec<PointConfig>,
        mqtt: Option<Arc<dyn AlarmPublisher>>,
        mqtt_topic: String,
        metrics: Option<Arc<Metrics>>,
    ) -> Self {
        Self::new_with_state(
            Arc::new(AlarmRuntimeState::new(points, mqtt, &mqtt_topic, "gateway")),
            metrics,
        )
    }

    /// 使用外部共享状态创建引擎（便于配置热重载同步更新点位阈值与发布端口）。
    pub fn new_with_state(shared: Arc<AlarmRuntimeState>, metrics: Option<Arc<Metrics>>) -> Self {
        Self {
            shared,
            alarm_state: Arc::new(Mutex::new(HashMap::new())),
            pending_since: Arc::new(Mutex::new(HashMap::new())),
            metrics,
            // r73-SD1：停机标志 + Notify（参考 r61/r62）。
            stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            stop_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    /// r73-SD1：触发报警引擎 run 循环退出（设计参考 r48-MQTT1 / r61-SD1 / r72-SD1）。
    /// 先置位 stopping 再 `notify_waiters`，覆盖 `rx.recv().await` 在 wait 与 stop
    /// 之间的丢失唤醒窗口；唤醒后下一次 loop 检查 stopping 即退出。幂等。
    pub async fn stop(&self) {
        self.stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.stop_notify.notify_waiters();
    }

    /// r73-SD1：暴露 stopping 标志供测试断言 stop() 已生效。
    #[cfg(test)]
    pub(crate) fn is_stopping_set(&self) -> bool {
        self.stopping.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// 启动报警引擎：订阅 RealtimeBus，持续判断限值并上报
    pub async fn run(self: Arc<Self>, bus: Arc<RealtimeBus>) {
        let mut rx = bus.subscribe();
        tracing::info!(
            "alarm engine started, topic={}",
            self.shared.point_alarm_topic()
        );

        loop {
            // r73-SD1：停机标志 + Notify 双保险——避免 recv 与 stop 之间的丢失唤醒。
            if self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                tracing::info!("alarm engine: stop signalled, exiting");
                break;
            }
            let points = tokio::select! {
                biased;
                _ = self.stop_notify.notified() => break,
                r = rx.recv() => match r {
                    Ok(points) => points,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        // 按消费者类别累计，状态接口可区分「报警引擎掉队」与其他消费端。
                        bus.note_lagged(BusConsumerKind::Alarm, n);
                        tracing::warn!("alarm engine lagged {} messages", n);
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        tracing::info!("alarm engine: realtime bus closed, exiting");
                        break;
                    }
                },
            };
            for p in points.iter() {
                self.evaluate(p);
                // 可配置报警规则（alarm_rules）：与点位级阈值并行评估，状态由全局规则引擎维护
                crate::engine::alarm_rules::evaluate_datapoint_with_metrics(
                    p,
                    self.metrics.as_deref(),
                );
            }
        }
    }

    /// 评估单个点位的报警状态
    fn evaluate(&self, p: &DataPoint) {
        // 只对 Good 质量的数据做限值判断（Bad/Stale 不触发限值报警）
        if p.quality != Quality::Good {
            return;
        }
        // Bug r21-ALM2 (fix): NaN 守卫。
        // f64::NaN 与任何值比较均为 false（NaN > high、NaN < low 都 false），
        // 走不到 trigger_or_keep 也不会触发 recover——NaN 静默通过限值判断。
        // 上游链路（除零 / 设备数据损坏）可能产出 Good 质量的 NaN（pipeline
        // 转换未做 NaN→Bad 转换），此时不应当静默吞掉。
        // 决策：NaN 一律视为"未在正常范围"——若之前已报警，保持报警；
        // 未报警则**不触发新报警**（避免 NaN 风暴刷屏），
        // 但也不发 recover（避免错误地告知"已恢复"）。
        if p.value.is_nan() {
            return;
        }

        let cfg = match self.shared.point(&p.point_id) {
            Some(c) => c,
            None => return, // 未配置的点位忽略
        };

        // 检查高限
        if let Some(high) = cfg.alarm_high {
            if p.value > high {
                self.trigger_or_keep(p, AlarmType::High, high, ALARM_DEBOUNCE_DEFAULT_MS);
                return; // 高限优先，已报警则不再检查低限
            }
        }

        // 检查低限
        if let Some(low) = cfg.alarm_low {
            if p.value < low {
                self.trigger_or_keep(p, AlarmType::Low, low, ALARM_DEBOUNCE_DEFAULT_MS);
                return;
            }
        }

        // r33-ALM1: 正常范围——清理去抖候选（防"瞬时跨阈又回落"残留）
        self.pending_since.lock().remove(&p.point_id);

        // 正常范围：若之前处于报警状态，发恢复通知（携带实际报警类型）
        // B4: 原实现两次 lock()（先 get 再 remove）。合并为单次 lock，
        // 减少锁竞争，避免 lock 中断时数据竞争误判。
        let prev_alarm = {
            let mut state = self.alarm_state.lock();
            let prev = state.get(&p.point_id).copied();
            if prev.is_some() {
                state.remove(&p.point_id);
            }
            prev
        };
        if let Some(alarm_type) = prev_alarm {
            self.send_recover(p, alarm_type);
        }
    }

    /// 触发报警（仅在从正常→超限时上报，避免重复）
    ///
    /// r33-ALM1: 加 `debounce_ms` 参数——点持续超限 N 毫秒才正式 trigger。
    /// 0 毫秒 = 向后兼容旧行为（瞬时超限立即触发）。
    /// 去抖中点存在 `pending_since`，正常范围时由 evaluate 清理。
    fn trigger_or_keep(
        &self,
        p: &DataPoint,
        alarm_type: AlarmType,
        threshold: f64,
        debounce_ms: u64,
    ) {
        let mut state = self.alarm_state.lock();
        let prev = state.get(&p.point_id).copied();
        match prev {
            None => {
                // 未报警 → 走去抖或立即触发
                if debounce_ms == 0 {
                    // 向后兼容：旧路径直接 trigger
                    state.insert(p.point_id.clone(), alarm_type);
                    drop(state);
                    self.send_alarm(p, alarm_type, threshold);
                } else {
                    drop(state);
                    let now = Instant::now();
                    let mut pending = self.pending_since.lock();
                    let entry = pending.entry(p.point_id.clone()).or_insert_with(|| now);
                    if now.duration_since(*entry).as_millis() as u64 >= debounce_ms {
                        // 持续超限时间已达阈值 → 正式 trigger
                        let p_id = p.point_id.clone();
                        pending.remove(&p_id);
                        drop(pending);
                        let mut state = self.alarm_state.lock();
                        state.insert(p_id, alarm_type);
                        drop(state);
                        self.send_alarm(p, alarm_type, threshold);
                    }
                    // 否则维持去抖候选，安静等待
                }
            }
            Some(prev_type) if prev_type != alarm_type => {
                // Bug 176: 报警类型变化（如高限→低限）——旧类型已结束、新类型刚开始。
                // 原实现仅更新存储类型，不发旧类 recover / 新类 trigger，订阅端会一直
                // 以为自己持有的还是旧类型 → 报警状态永久陈旧。现补发 recover(旧) 与
                // trigger(新)，顺序为先恢复旧类再触发新类。
                state.insert(p.point_id.clone(), alarm_type);
                drop(state);
                // 类型切换时旧去抖候选无效，清除
                self.pending_since.lock().remove(&p.point_id);
                self.send_recover(p, prev_type);
                self.send_alarm(p, alarm_type, threshold);
            }
            Some(_) => {
                // 同类报警持续中：清除去抖候选（已经正式 trigger 了）
                self.pending_since.lock().remove(&p.point_id);
            }
        }
    }

    /// 发送报警事件到 MQTT
    fn send_alarm(&self, p: &DataPoint, alarm_type: AlarmType, threshold: f64) {
        let symbol = match alarm_type {
            AlarmType::High => ">",
            AlarmType::Low => "<",
        };
        tracing::warn!(
            "ALARM trigger: {}={} {} threshold={}",
            p.point_id,
            p.value,
            symbol,
            threshold
        );
        let event = AlarmEvent {
            version: 2,
            msg_type: "point_alarm",
            event_id: next_event_id(&p.point_id, "trigger", p.timestamp),
            gateway_id: self.shared.gateway_id(),
            device_id: p.device_id.clone(),
            point_id: p.point_id.clone(),
            alarm_type,
            value: p.value,
            threshold: Some(threshold),
            event: "trigger".to_string(),
            timestamp: p.timestamp,
        };
        // 统计触发次数（累计 + 当日），供 /api/metrics 与 Dashboard 展示
        if let Some(m) = &self.metrics {
            m.inc_alarm_trigger();
        }
        self.publish(&event);
    }

    /// 发送恢复通知到 MQTT
    fn send_recover(&self, p: &DataPoint, alarm_type: AlarmType) {
        // 恢复事件携带该点位当前配置的实际阈值；配置已移除时省略，避免写 0 误导平台
        let threshold = self
            .shared
            .point(&p.point_id)
            .and_then(|cfg| match alarm_type {
                AlarmType::High => cfg.alarm_high,
                AlarmType::Low => cfg.alarm_low,
            });
        let event = AlarmEvent {
            version: 2,
            msg_type: "point_alarm",
            event_id: next_event_id(&p.point_id, "recover", p.timestamp),
            gateway_id: self.shared.gateway_id(),
            device_id: p.device_id.clone(),
            point_id: p.point_id.clone(),
            alarm_type, // Bug 42: 使用实际报警类型，而非硬编码 High
            value: p.value,
            threshold,
            event: "recover".to_string(),
            timestamp: p.timestamp,
        };
        self.publish(&event);
        tracing::info!("ALARM recover: {}={}", p.point_id, p.value);
    }

    /// 序列化并发布到上报端口
    fn publish(&self, event: &AlarmEvent) {
        let mqtt = match self.shared.publisher() {
            Some(m) => m,
            None => return, // 测试模式：无上报端口，跳过上报
        };
        let topic = self.shared.point_alarm_topic();
        match serde_json::to_vec(event) {
            Ok(payload) => {
                crate::engine::supervision::spawn_catch_unwind("alarm_publish", async move {
                    mqtt.publish_alarm(&topic, payload).await;
                });
            }
            Err(e) => tracing::warn!("alarm event serialize failed: {}", e),
        }
    }
}

// ============================================================
// 单元测试
// ============================================================

#[cfg(test)]
mod tests;
