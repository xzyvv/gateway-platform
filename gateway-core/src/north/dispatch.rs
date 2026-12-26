//! 北向分发器：消费北向专用无损队列并 fan-out 到所有已注册的北向 connector。
//!
//! 设计（RealtimeBus 第 5 层）：
//! - 处理管道把同一份 `Arc<Vec<DataPoint>>` 同时投递到广播总线与北向专用队列；
//! - 本管理器只消费专用队列（mpsc），队列满时背压回传到处理管道，**不丢批**；
//! - 广播总线保留给 WS / 报警 / 最新值快照等可容忍丢帧的下游。
//!
//! 优雅停机：
//! - 停机信号触发后先把队列中已积压的批次同步 fan-out 完再退出；
//! - 每批 fan-out 有独立上限 [`DRAIN_BATCH_TIMEOUT`]：connector 永久卡死时
//!   放弃剩余积压批次并有界退出，不会让 dispatcher 永挂；
//! - 发送端全部 drop（`pipeline.close_north_feed()`）后 `recv()` 返回 None，
//!   队列自然排空即退出。

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::{Mutex, RwLock};

use crate::engine::model::DataPoint;
use crate::engine::shutdown::ShutdownToken;

use super::{NorthConnector, NorthOperationTiming, NorthReceiver, NorthStatusSource};

/// 停机 drain 阶段单批 fan-out 的最长等待。
///
/// 正常运行时**不用**这个超时：取消在途批次等于丢数据，慢 connector 应通过
/// NorthFeed 背压回传而不是被中断。只有 drain 阶段例外——此时队列不再接收
/// 新数据，若某个 connector 永久卡死，无上限的 drain 会让 dispatcher 永不退出，
/// 进程只能被外层强杀，SQLite 写入可能被撕裂。
///
/// 2s 远高于 Webhook outbox 写盘 + 容量清理的实测上界（1~4ms），
/// 正常停机不会被误杀。
pub const DRAIN_BATCH_TIMEOUT: Duration = Duration::from_secs(2);

/// 北向分发器
///
/// 消费北向专用队列，将采集数据分发给所有已注册的北向 connector。
pub struct NorthDispatcher {
    /// 北向专用队列接收端：`run()` 启动时 take 走（所有权需要），
    /// 同时保证 run 循环只可能被启动一次。
    feed: Mutex<Option<NorthReceiver>>,
    /// 已注册的 NorthFeed 数据面 connector 列表
    connectors: RwLock<Vec<Arc<dyn NorthConnector>>>,
    /// 独立数据通道的健康状态源（例如由 DataQueue 驱动的 MQTT）
    status_sources: RwLock<Vec<Arc<dyn NorthStatusSource>>>,
    /// 每个 feed connector 的 publish_batch 耗时与活跃阻塞状态
    connector_timings: RwLock<BTreeMap<String, Arc<NorthOperationTiming>>>,
    /// 关闭信号（connector task 也可监听同一个 shutdown，进程级协调停机）
    shutdown: ShutdownToken,
}

impl NorthDispatcher {
    /// 创建北向分发器（使用全局 ShutdownToken）
    pub fn new(feed: NorthReceiver) -> Arc<Self> {
        Arc::new(Self {
            feed: Mutex::new(Some(feed)),
            connectors: RwLock::new(Vec::new()),
            status_sources: RwLock::new(Vec::new()),
            connector_timings: RwLock::new(BTreeMap::new()),
            shutdown: ShutdownToken::new(),
        })
    }

    /// 创建带指定 ShutdownToken 的转换管理器
    pub fn with_shutdown(feed: NorthReceiver, shutdown: ShutdownToken) -> Arc<Self> {
        Arc::new(Self {
            feed: Mutex::new(Some(feed)),
            connectors: RwLock::new(Vec::new()),
            status_sources: RwLock::new(Vec::new()),
            connector_timings: RwLock::new(BTreeMap::new()),
            shutdown,
        })
    }

    /// 获取关闭信号（用于同步触发 connector task 退出）
    pub fn shutdown_token(&self) -> ShutdownToken {
        self.shutdown.clone()
    }

    /// 注册一个北向 connector
    pub fn register_connector(&self, connector: Arc<dyn NorthConnector>) {
        self.connector_timings
            .write()
            .entry(connector.name().to_string())
            .or_default();
        self.connectors.write().push(connector);
    }

    /// 注册或替换同名 connector（热重载用）；返回被替换的旧实例。
    pub fn replace_connector(
        &self,
        connector: Arc<dyn NorthConnector>,
    ) -> Option<Arc<dyn NorthConnector>> {
        let name = connector.name().to_string();
        self.connector_timings.write().entry(name).or_default();
        let mut guard = self.connectors.write();
        if let Some(slot) = guard.iter_mut().find(|c| c.name() == connector.name()) {
            return Some(std::mem::replace(slot, connector));
        }
        guard.push(connector);
        None
    }

    /// 按名称移除 connector（停用/删除目标时使用）；返回被移除的旧实例。
    pub fn remove_connector(&self, name: &str) -> Option<Arc<dyn NorthConnector>> {
        let mut guard = self.connectors.write();
        let idx = guard.iter().position(|c| c.name() == name)?;
        Some(guard.remove(idx))
    }

    /// 注册独立数据通道的健康状态源，不参与 NorthFeed fan-out。
    pub fn register_status_source(&self, source: Arc<dyn NorthStatusSource>) {
        self.status_sources.write().push(source);
    }

    /// 当前注册的 NorthFeed 数据面 connector 数量（不含独立状态源）。
    pub fn connector_count(&self) -> usize {
        self.connectors.read().len()
    }

    /// N-7: 汇总 feed connector 与独立状态源的真实健康状态。
    ///
    /// 由各实现的 `health()` 上报，而不是由 Web 层按配置猜；
    /// MQTT 断连、Webhook 最近一次发送失败、Kafka 未编译 feature 等
    /// 都会在这里如实体现，供 `/api/north/status` 排障使用。
    pub fn connector_status(&self) -> Vec<crate::north::ConnectorStatus> {
        let mut statuses: Vec<_> = self
            .connectors
            .read()
            .iter()
            .map(|c| {
                let health = c.health();
                crate::north::ConnectorStatus {
                    name: c.name().to_string(),
                    enabled: c.is_enabled(),
                    connected: health.connected,
                    last_error: health.last_error,
                }
            })
            .collect();
        statuses.extend(self.status_sources.read().iter().map(|source| {
            let health = source.health();
            crate::north::ConnectorStatus {
                name: source.name().to_string(),
                enabled: source.is_enabled(),
                connected: health.connected,
                last_error: health.last_error,
            }
        }));
        statuses
    }

    /// 导出各 connector 的调用量、错误、耗时与当前阻塞状态，以及其实现的自有指标。
    pub fn prometheus_lines(&self) -> String {
        let mut output = String::new();
        for (name, timing) in self.connector_timings.read().iter() {
            let escaped = name
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('\n', "\\n");
            let labels = format!("{{connector=\"{escaped}\"}}");
            output.push_str(&timing.prometheus_lines("gateway_north_connector_publish", &labels));
        }
        for connector in self.connectors.read().iter() {
            output.push_str(&connector.metrics_prometheus());
        }
        output
    }

    /// 启动转换循环：从北向专用队列接收并 fan-out 到各 connector。
    ///
    /// 退出条件：
    /// - 队列发送端全部 drop（`recv()` 返回 None）
    /// - shutdown 信号触发（先把积压批次 drain 完再退出）
    pub async fn run(&self) {
        let mut rx = match self.feed.lock().take() {
            Some(rx) => rx,
            None => {
                tracing::error!("conversion_manager: run() 被重复调用，忽略本次");
                return;
            }
        };
        loop {
            tokio::select! {
                biased;
                _ = self.shutdown.wait() => {
                    tracing::info!("conversion_manager: shutdown signal received");
                    // 停机信号可能先于最后一批数据到达：把队列里已积压的批次
                    // 同步 fan-out 出去再退出，避免最终批被停机窗口截断。
                    // 每批限时：卡死 connector 不能把 dispatcher 永久挂在 drain 里。
                    let mut drained = 0usize;
                    let mut aborted_connectors = 0usize;
                    while let Ok(points) = rx.try_recv() {
                        let timed_out =
                            self.fanout_batch(points, Some(DRAIN_BATCH_TIMEOUT)).await;
                        drained += 1;
                        if timed_out > 0 {
                            aborted_connectors = timed_out;
                            break;
                        }
                    }
                    if aborted_connectors > 0 {
                        let mut abandoned = 0usize;
                        while rx.try_recv().is_ok() {
                            abandoned += 1;
                        }
                        tracing::error!(
                            "conversion_manager: shutdown drain aborted after {} batch(es): \
                             {} connector(s) timed out ({}), {} pending batch(es) abandoned",
                            drained,
                            aborted_connectors,
                            DRAIN_BATCH_TIMEOUT.as_secs_f32(),
                            abandoned
                        );
                    } else {
                        tracing::info!(
                            "conversion_manager: shutdown drain completed ({} batches)",
                            drained
                        );
                    }
                    break;
                }
                batch = rx.recv() => {
                    match batch {
                        Some(points) => self.fanout(points).await,
                        None => {
                            tracing::info!("conversion_manager: north feed closed, exiting");
                            break;
                        }
                    }
                }
            }
        }
        tracing::info!("conversion_manager: fan-out loop exited");
    }

    /// 把一批点位投递给所有已启用 connector。
    ///
    /// 并发投递：各 connector 的 `publish_batch` 相互独立（Webhook 写 outbox /
    /// sink 更新快照），串行 await 会让慢 connector
    /// 阻塞快 connector，在批次积压时放大延迟。`join_all` 在批内保持点序、
    /// 跨批仍由队列容量施加背压。
    async fn fanout(&self, points: Arc<Vec<DataPoint>>) {
        // 正常路径不设上限：取消在途批次等于丢数据。
        let _ = self.fanout_batch(points, None).await;
    }

    /// fan-out 的可选限时版本，返回本批因超时被取消的 connector 数。
    ///
    /// 仅停机 drain 传入 `Some`：超时会 drop `publish_batch` future，
    /// `NorthOperationTimer` 的 Drop 记录 interrupted/error，指标不会残留 active。
    async fn fanout_batch(&self, points: Arc<Vec<DataPoint>>, timeout: Option<Duration>) -> usize {
        let batch = points.as_slice();
        // 先克隆 Arc 快照并立即释放读锁，避免锁 guard 跨 await 持有
        let snapshot: Vec<_> = self.connectors.read().iter().cloned().collect();
        let publishes = snapshot.iter().filter(|c| c.is_enabled()).map(|connector| {
            let timing = self.connector_timings.read().get(connector.name()).cloned();
            async move {
                // 各 connector 并发执行，不等待网络上的实际上报完成；但 Webhook
                // 会等待 outbox 持久化与容量清理，join_all 会等本批最慢 connector，
                // 因而慢写入仍可能对后续批次形成跨批背压。
                let timer = timing.as_ref().map(|timing| timing.start());
                let outcome = match timeout {
                    None => Ok(connector.publish_batch(batch).await),
                    Some(limit) => {
                        tokio::time::timeout(limit, connector.publish_batch(batch)).await
                    }
                };
                match outcome {
                    Ok(result) => {
                        if let Some(timer) = timer {
                            timer.finish(result.is_err());
                        }
                        if let Err(e) = result {
                            tracing::warn!(
                                target: "conversion_manager",
                                connector = connector.name(),
                                "publish_batch error: {:?}",
                                e,
                            );
                        }
                        false
                    }
                    Err(_elapsed) => {
                        // 不调用 finish：timer 在作用域结束时 Drop，按 interrupted 记录，
                        // 既保留“这批没投出去”的证据，也不会残留 active 状态。
                        drop(timer);
                        tracing::error!(
                            target: "conversion_manager",
                            connector = connector.name(),
                            timeout_secs = timeout.map(|t| t.as_secs_f32()),
                            "publish_batch timed out during shutdown drain, batch abandoned"
                        );
                        true
                    }
                }
            }
        });
        futures::future::join_all(publishes)
            .await
            .into_iter()
            .filter(|timed_out| *timed_out)
            .count()
    }
}

#[cfg(test)]
mod tests;
