//! MQTT payload 构建逻辑（委托共享北向报文构建器）
//!
//! 报文结构与可选字段口径见 [`crate::north::payload`]；MQTT 侧负责把队列项
//! 转成统一输入，并在 `value_text` 缺失时回查枚举转换引擎补回文本标签。

use crate::pipeline::ConvertEngine;
use crate::queue::QueuedItem;

use super::MqttClient;

impl MqttClient {
    /// 构建上行 payload（实例方法）
    pub(crate) fn build_payload(&self, items: &[QueuedItem]) -> Vec<u8> {
        // 批次 B：加载转换引擎（未注入则为 None，payload 不含 value_text）
        let convert = self.convert_engine.load();
        let convert = convert.as_deref();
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
                value_text: resolve_value_text(item, convert),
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

/// 解析上行报文的枚举文本标签（Bug 169 修复）
///
/// 优先级：
/// 1. `item.value_text` —— 入队时由 pipeline 转换引擎写下的标签，与实时值/历史表
///    **同源**，因此报文标签与历史查询结果必然一致；
/// 2. 回退到按当前规则集回查 —— 仅用于 `value_text` 为空的历史数据
///    （批次 C 之前落库的行，`value_text` 列为 NULL）。
///
/// 原实现跳过第 1 步、直接按 `raw_value` 回查当前规则，导致两个口径问题：
/// - **键不一致**：`ConvertEngine::apply` 用 `format!("{}", dp.value)` 查 enum_map，
///   这里用 `raw_value`。二者在「线性+枚举串联」或「点位 scale 后再枚举」时不同，
///   同一采样会出现历史有标签、报文没标签（或反之）。
/// - **快照漂移**：热重载 enum 映射后（如 `1 → 运行` 改为 `1 → 运转`），队列中
///   入队时的旧样本会在发送瞬间被按新规则重新贴标签 —— 同一采样的报文标签与
///   历史标签不一致；规则被删除后则连标签一起丢失。
///
/// 回退分支的取值同步对齐 `apply`，改用 `item.value` 而非 `raw_value`。
pub(crate) fn resolve_value_text(
    item: &QueuedItem,
    convert: Option<&ConvertEngine>,
) -> Option<String> {
    item.value_text
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| convert.and_then(|e| e.enum_label_for(&item.point_id, item.value)))
}

#[cfg(test)]
mod tests;
