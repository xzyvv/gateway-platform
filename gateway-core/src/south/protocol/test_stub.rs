//! 测试用占位采集器（仅 `#[cfg(test)]` 编译）
//!
//! 代替已删除的 `skeleton` 协议模板：仅用于验证 `Collector` 默认实现
//! （`diag` / `batch_timeout_budget` 等）与调度器组管理语义，不注册到
//! `ProtocolRegistry`，也不进入任何生产构建。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use crate::config::PointConfig;
use crate::engine::model::DataPoint;
use crate::south::bus::BusManager;
use crate::south::protocol::{Collector, CollectorError, CollectorResult};

pub(crate) struct StubCollector {
    port_name: String,
    bus: Arc<BusManager>,
}

impl StubCollector {
    pub(crate) fn new(port_name: &str, bus: Arc<BusManager>) -> Self {
        Self {
            port_name: port_name.to_string(),
            bus,
        }
    }
}

impl Collector for StubCollector {
    fn name(&self) -> &'static str {
        "stub"
    }

    fn bus_name(&self) -> &str {
        &self.port_name
    }

    fn read<'a>(
        &'a self,
        point: &'a PointConfig,
    ) -> Pin<Box<dyn Future<Output = CollectorResult<DataPoint>> + Send + 'a>> {
        Box::pin(async move {
            let req = vec![point.slave_id.unwrap_or(0), 0x03];
            let resp = self.bus.transaction(req, None).await?;
            if resp.len() < 2 {
                return Err(CollectorError::InvalidFrame("parse failed".into()));
            }
            let value = u16::from_be_bytes([resp[resp.len() - 2], resp[resp.len() - 1]]) as f64;
            let device_id = point.device_id.as_deref().unwrap_or(&point.bus);
            Ok(DataPoint::good(&point.id, device_id, value, value, "u16"))
        })
    }
}
