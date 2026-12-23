//! 总线侧协议专属配置快照（由 `BusConfig` 在启动时一次性提取）。
//!
//! 通用 `BusManager` 只保留事务/队列/超时等基础设施与**能力位**（是否 Modbus、
//! 是否 ASCII 帧）；变体、IEC104 公共地址长度、OPC UA 认证等协议专属配置收拢
//! 在这里，由注册表工厂/对应采集器通过 [`super::BusManager::protocol_config`]
//! 明确查询，避免协议知识继续扩散进通用总线。

use crate::config::{BusConfig, OpcUaClientConfig};

/// 总线上各协议的扩展配置快照。
///
/// 配置变更会重建 `BusManager`，因此本快照与总线生命周期一致。
#[derive(Debug, Clone, Default)]
pub struct ProtocolBusConfig {
    variant: Option<String>,
    asdu_addr_len: u8,
    opcua: Option<OpcUaClientConfig>,
}

impl ProtocolBusConfig {
    pub(crate) fn from_bus_config(bus: &BusConfig) -> Self {
        Self {
            // 决策表 #24：统一变体由 effective_variant 单点解析（显式优先，回退遗留字段）。
            variant: bus.effective_variant(),
            // 决策表 #28：缺省按标准 2 字节公共地址。
            asdu_addr_len: bus.asdu_addr_len.unwrap_or(2),
            opcua: bus.opcua.clone(),
        }
    }

    /// 统一协议变体（决策表 #24），采集器按此分派帧构建逻辑。
    ///
    /// `None` 表示该协议无变体概念。
    pub fn variant(&self) -> Option<&str> {
        self.variant.as_deref()
    }

    /// IEC104 ASDU 公共地址（CA）字节数：1 或 2（决策表 #28），默认 2。
    pub fn asdu_addr_len(&self) -> u8 {
        self.asdu_addr_len
    }

    /// OPC UA Client 认证配置（P0-3）；`None` 表示历史匿名默认行为。
    pub fn opcua(&self) -> Option<&OpcUaClientConfig> {
        self.opcua.as_ref()
    }
}
