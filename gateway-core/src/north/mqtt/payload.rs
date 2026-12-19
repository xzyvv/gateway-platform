//! MQTT payload 构建逻辑（委托共享北向报文构建器）
//!
//! 报文结构与可选字段口径见 [`crate::north::payload`]；MQTT 侧负责把队列项
//! 转成统一输入，`value_text` 直接沿用入队时落库的标签。

use crate::queue::QueuedItem;

use super::MqttClient;

impl MqttClient {
    /// 构建上行 payload（实例方法）
    pub(crate) fn build_payload(&self, items: &[QueuedItem]) -> Vec<u8> {
        let meta = self.payload_meta.read();
        let inputs: Vec<crate::north::payload::PayloadInput<'_>> = items
            .iter()
            .map(|item| crate::north::payload::PayloadInput {
                device_id: item.device_id.as_str(),
                point_id: item.point_id.as_str(),
                value: item.value,
                quality: item.quality.as_str(),
                quality_reason: item.quality_reason.as_str(),
                source_ts: item.source_ts,
                timestamp: item.timestamp,
                value_text: resolve_value_text(item),
            })
            .collect();
        match crate::north::payload::build_payload(&inputs, &meta, &self.payload_seq) {
            Ok(v) => v,
            Err(e) => {
                tracing::error!(
                    "build_payload serialize failed ({} items): {}",
                    items.len(),
                    e
                );
                Vec::new()
            }
        }
    }
}

/// 解析上行报文的文本标签：直接沿用入队时落库的 `value_text`（与历史表同源）。
pub(crate) fn resolve_value_text(item: &QueuedItem) -> Option<String> {
    item.value_text.clone().filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests;
