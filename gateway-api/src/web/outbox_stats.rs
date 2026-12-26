//! Outbox 待发统计门面（仅供北向运行状态页展示真实积压量）。
//!
//! 之所以保留这一层：`web/api/**` 的架构约束只允许引用
//! `gateway_core::{config, engine, crypto, shared}`，而 outbox 存储位于
//! `gateway_core::north::mqtt::outbox`。通过只读 trait 暴露 `pending_count`，
//! handler 无需接触 outbox 内部结构，也不会把北向运行时句柄穿透到 Web 层。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use gateway_core::engine::error::GatewayResult;
use gateway_core::north::mqtt::outbox::OutboxStore;

/// Outbox 待发计数门面（`status=0` 的记录数）。
pub trait OutboxStatsTrait: Send + Sync {
    /// 统计指定协议（`None` = 全协议合计）的待发行数。
    fn pending_count<'a>(
        &'a self,
        protocol: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = GatewayResult<i64>> + Send + 'a>>;

    /// MQTT 报警独立队列表 `alarm_outbox` 的待发行数（不在共享 outbox 的协议分桶内）。
    fn alarm_pending_count<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = GatewayResult<i64>> + Send + 'a>>;
}

/// 测试或降级装配下的占位实现：待发数恒为 0。
pub struct NoopOutboxStats;

impl OutboxStatsTrait for NoopOutboxStats {
    fn pending_count<'a>(
        &'a self,
        _protocol: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = GatewayResult<i64>> + Send + 'a>> {
        Box::pin(async { Ok(0) })
    }

    fn alarm_pending_count<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = GatewayResult<i64>> + Send + 'a>> {
        Box::pin(async { Ok(0) })
    }
}

/// 基于真实 outbox SQLite 的只读统计实现（独立连接，WAL 下安全）。
pub struct SqliteOutboxStats {
    outbox: Arc<parking_lot::Mutex<OutboxStore>>,
}

impl SqliteOutboxStats {
    pub fn open(path: &std::path::Path) -> GatewayResult<Self> {
        let store = OutboxStore::open(path)?;
        Ok(Self {
            outbox: Arc::new(parking_lot::Mutex::new(store)),
        })
    }
}

impl OutboxStatsTrait for SqliteOutboxStats {
    fn pending_count<'a>(
        &'a self,
        protocol: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = GatewayResult<i64>> + Send + 'a>> {
        let outbox = self.outbox.clone();
        let protocol = protocol.map(|p| p.to_string());
        Box::pin(async move {
            tokio::task::spawn_blocking(move || outbox.lock().pending_count(protocol.as_deref()))
                .await
                .map_err(|e| {
                    gateway_core::engine::error::GatewayError::Message(format!(
                        "join count pending outbox: {e}"
                    ))
                })?
        })
    }

    fn alarm_pending_count<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = GatewayResult<i64>> + Send + 'a>> {
        let outbox = self.outbox.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || outbox.lock().alarm_outbox_len())
                .await
                .map_err(|e| {
                    gateway_core::engine::error::GatewayError::Message(format!(
                        "join count alarm outbox: {e}"
                    ))
                })?
        })
    }
}
