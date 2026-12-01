//! 北向（上报层）：MQTT / Webhook / Server（OPC UA + Modbus）
//!
//! NorthConnector + NorthDispatcher 把北向专用队列（`feed`，第 5 层无损通道）
//! 分发给 Webhook / Server Adapter；NorthStatusSource 另行聚合 MQTT 等独立
//! 数据通道的真实健康状态，不经过可丢帧的广播总线。

pub mod dispatch;
pub mod feed;
pub mod mqtt;
pub mod outbox_monitor;
pub mod server;
pub mod server_adapters;
pub mod sim_consumer;
pub mod template;
pub mod webhook;

pub use dispatch::NorthDispatcher;
pub use feed::{
    NorthFeed, NorthFeedStatsSnapshot, NorthReceiver, NorthSender, DEFAULT_NORTH_FEED_CAPACITY,
};
pub use server_adapters::ModbusServerAdapter;
#[cfg(feature = "opcua-server")]
pub use server_adapters::OpcUaServerAdapter;
pub use sim_consumer::{SimConsumer, SimConsumerStats};

use crate::engine::error::GatewayResult;
use crate::engine::model::DataPoint;

/// 北向健康状态源：只上报运行状态，不接收 NorthFeed 数据。
///
/// 适用于由 DataQueue 独立驱动发送的通道（当前为 MQTT）。这类通道由
/// NorthDispatcher 聚合健康状态，但不得注册成 feed connector，避免形成空
/// `publish_batch` 或二次入队。
pub trait NorthStatusSource: Send + Sync {
    fn name(&self) -> &str;
    fn health(&self) -> ConnectorHealth;
    fn is_enabled(&self) -> bool;
}

/// NorthFeed 数据面连接器统一 SPI（Webhook / Server Adapters）。
#[async_trait::async_trait]
pub trait NorthConnector: Send + Sync {
    /// 连接器名称（如 "webhook" / "modbus_adapter"）
    fn name(&self) -> &str;
    /// 启动连接器（建立连接、启动 event loop 等）
    ///
    /// 默认 no-op：多数连接器在 `new()` / `with_shutdown()` 时已启动内部 task
    /// （或由 bootstrap 外部启动 run 循环），此处无需再做什么。
    async fn start(&self) -> GatewayResult<()> {
        Ok(())
    }
    /// 停止连接器（优雅关闭）
    ///
    /// 默认 no-op：优雅停机通常由 `ShutdownToken` 或 drop tx sender 触发；
    /// 需要显式清理的 feed connector 可覆盖此方法。
    async fn stop(&self) {}
    /// 接收一批数据点，不等待网络上的实际上报完成。
    ///
    /// Server Adapter 通常只投递到内部有界队列；Webhook 会等待 outbox 持久化与
    /// 容量清理，再由独立 run 循环异步 POST。
    async fn publish_batch(&self, batch: &[DataPoint]) -> GatewayResult<()>;
    /// connector 自有细粒度指标；由 NorthDispatcher 汇总到 `/api/metrics`。
    fn metrics_prometheus(&self) -> String {
        String::new()
    }
    /// 健康状态
    fn health(&self) -> ConnectorHealth;
    /// 是否启用（依据配置）
    fn is_enabled(&self) -> bool;
}

/// 连接器健康状态
#[derive(Debug, Clone, Default)]
pub struct ConnectorHealth {
    pub connected: bool,
    pub last_error: Option<String>,
}

/// N-7：北向连接器状态快照（供 `/api/north/status` 展示真实连通性）。
///
/// 与 [`ConnectorHealth`] 的区别是带上 `name` / `enabled`，可直接序列化为
/// 通道状态；`connected` 一律来自 connector 自身的 `health()`，不再由配置推断。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectorStatus {
    pub name: String,
    pub enabled: bool,
    pub connected: bool,
    pub last_error: Option<String>,
}

/// 北向操作耗时与阻塞状态。供 Dispatcher 与 Webhook outbox 共用同一指标口径。
#[derive(Default)]
pub(crate) struct NorthOperationTiming {
    calls: std::sync::atomic::AtomicU64,
    errors: std::sync::atomic::AtomicU64,
    total_micros: std::sync::atomic::AtomicU64,
    last_micros: std::sync::atomic::AtomicU64,
    max_micros: std::sync::atomic::AtomicU64,
    active_start: parking_lot::Mutex<Option<std::time::Instant>>,
}

impl NorthOperationTiming {
    pub(crate) fn start(&self) -> NorthOperationTimer<'_> {
        *self.active_start.lock() = Some(std::time::Instant::now());
        NorthOperationTimer {
            timing: self,
            started: std::time::Instant::now(),
            finished: false,
        }
    }

    fn record(&self, duration: std::time::Duration, is_error: bool) {
        use std::sync::atomic::Ordering;
        let micros = duration.as_micros().min(u64::MAX as u128) as u64;
        *self.active_start.lock() = None;
        self.calls.fetch_add(1, Ordering::Relaxed);
        if is_error {
            self.errors.fetch_add(1, Ordering::Relaxed);
        }
        self.total_micros.fetch_add(micros, Ordering::Relaxed);
        self.last_micros.store(micros, Ordering::Relaxed);
        self.max_micros.fetch_max(micros, Ordering::Relaxed);
    }

    /// 输出调用量、错误量、累计/最近/最大耗时，以及当前阻塞时长。
    pub(crate) fn prometheus_lines(&self, prefix: &str, labels: &str) -> String {
        use std::sync::atomic::Ordering;
        let active_start = *self.active_start.lock();
        let active = u8::from(active_start.is_some());
        let current_seconds = active_start
            .map(|started| started.elapsed().as_secs_f64())
            .unwrap_or(0.0);
        let calls = self.calls.load(Ordering::Relaxed);
        let errors = self.errors.load(Ordering::Relaxed);
        let total_seconds = self.total_micros.load(Ordering::Relaxed) as f64 / 1_000_000.0;
        let last_seconds = self.last_micros.load(Ordering::Relaxed) as f64 / 1_000_000.0;
        let max_seconds = self.max_micros.load(Ordering::Relaxed) as f64 / 1_000_000.0;
        format!(
            "# TYPE {prefix}_calls_total counter\n\
             {prefix}_calls_total{labels} {calls}\n\
             # TYPE {prefix}_errors_total counter\n\
             {prefix}_errors_total{labels} {errors}\n\
             # TYPE {prefix}_duration_seconds_total counter\n\
             {prefix}_duration_seconds_total{labels} {total_seconds:.6}\n\
             # TYPE {prefix}_last_duration_seconds gauge\n\
             {prefix}_last_duration_seconds{labels} {last_seconds:.6}\n\
             # TYPE {prefix}_max_duration_seconds gauge\n\
             {prefix}_max_duration_seconds{labels} {max_seconds:.6}\n\
             # TYPE {prefix}_active gauge\n\
             {prefix}_active{labels} {active}\n\
             # TYPE {prefix}_current_duration_seconds gauge\n\
             {prefix}_current_duration_seconds{labels} {current_seconds:.6}\n"
        )
    }
}

/// RAII 计时器：提前返回或 Future 被取消也会落账，避免 active 永久卡住。
pub(crate) struct NorthOperationTimer<'a> {
    timing: &'a NorthOperationTiming,
    started: std::time::Instant,
    finished: bool,
}

impl NorthOperationTimer<'_> {
    pub(crate) fn finish(mut self, is_error: bool) {
        self.finished = true;
        self.timing.record(self.started.elapsed(), is_error);
    }
}

impl Drop for NorthOperationTimer<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.timing.record(self.started.elapsed(), true);
        }
    }
}

#[cfg(test)]
mod tests;
