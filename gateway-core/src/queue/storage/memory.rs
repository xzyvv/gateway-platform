//! 内存存储后端
//!
//! 纯内存实现，无持久化。适用于测试和轻量场景。
//! 所有操作 O(1) 或 O(n)（n = 队列长度），无 IO 开销。

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicI64, Ordering};

use parking_lot::Mutex;

use crate::engine::error::GatewayResult;
use crate::engine::model::DataPoint;

use super::QueueStorage;

use crate::queue::core::{ClassifiedPoint, QueuedItem, UplinkClass};

/// 内存中的队列项（带 in_flight / 上行分类标记）
struct MemoryItem {
    item: QueuedItem,
    in_flight: bool,
    uplink_class: UplinkClass,
}

/// 纯内存队列存储后端
pub struct MemoryStorage {
    items: Mutex<VecDeque<MemoryItem>>,
    next_id: AtomicI64,
}

impl MemoryStorage {
    pub fn new() -> Self {
        Self {
            items: Mutex::new(VecDeque::new()),
            next_id: AtomicI64::new(1),
        }
    }

    fn push_points(&self, points: &[DataPoint], uplink_class: UplinkClass) -> usize {
        if points.is_empty() {
            return 0;
        }
        let mut items = self.items.lock();
        for dp in points {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let mut qi = QueuedItem::from_datapoint(dp);
            qi.id = id;
            items.push_back(MemoryItem {
                item: qi,
                in_flight: false,
                uplink_class,
            });
        }
        points.len()
    }
}

impl Default for MemoryStorage {
    fn default() -> Self {
        Self::new()
    }
}

impl QueueStorage for MemoryStorage {
    fn enqueue_batch(&self, points: &[DataPoint]) -> GatewayResult<usize> {
        Ok(self.push_points(points, UplinkClass::Periodic))
    }

    fn enqueue_history_batch(&self, points: &[DataPoint]) -> GatewayResult<usize> {
        Ok(self.push_points(points, UplinkClass::HistoryOnly))
    }

    fn enqueue_urgent_batch(&self, points: &[DataPoint]) -> GatewayResult<usize> {
        Ok(self.push_points(points, UplinkClass::Urgent))
    }

    fn enqueue_classified_batch(&self, points: &[ClassifiedPoint]) -> GatewayResult<usize> {
        if points.is_empty() {
            return Ok(0);
        }
        let mut items = self.items.lock();
        for cp in points {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let mut qi = QueuedItem::from_datapoint(&cp.point);
            qi.id = id;
            items.push_back(MemoryItem {
                item: qi,
                in_flight: false,
                uplink_class: cp.uplink_class,
            });
        }
        Ok(points.len())
    }

    fn promote_history_batch(
        &self,
        points: &[DataPoint],
        class: UplinkClass,
    ) -> GatewayResult<usize> {
        if points.is_empty() {
            return Ok(0);
        }
        let mut items = self.items.lock();
        let mut promoted = 0usize;
        for dp in points {
            for mi in items.iter_mut() {
                if mi.uplink_class.is_history_only()
                    && mi.item.point_id == dp.point_id
                    && mi.item.timestamp == dp.timestamp
                {
                    mi.uplink_class = class;
                    promoted += 1;
                    break;
                }
            }
        }
        Ok(promoted)
    }

    fn dequeue_batch(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>> {
        let mut items = self.items.lock();
        let mut result = Vec::new();
        for mi in items.iter_mut() {
            if result.len() >= limit {
                break;
            }
            if !mi.in_flight && !mi.uplink_class.is_history_only() {
                mi.in_flight = true;
                result.push(mi.item.clone());
            }
        }
        Ok(result)
    }

    fn dequeue_urgent_batch(&self, limit: usize) -> GatewayResult<Vec<QueuedItem>> {
        let mut items = self.items.lock();
        let mut result = Vec::new();
        for mi in items.iter_mut() {
            if result.len() >= limit {
                break;
            }
            if !mi.in_flight && mi.uplink_class.is_urgent() {
                mi.in_flight = true;
                result.push(mi.item.clone());
            }
        }
        Ok(result)
    }

    fn ack_batch(&self, ids: &[i64]) -> GatewayResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        // 用 HashSet 做 O(1) 命中判定，避免 `ids.contains` 线性扫描导致的 O(n·m)
        let id_set: HashSet<i64> = ids.iter().copied().collect();
        let mut items = self.items.lock();
        items.retain(|mi| !id_set.contains(&mi.item.id));
        Ok(())
    }

    fn release_in_flight(&self, ids: &[i64]) -> GatewayResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let id_set: HashSet<i64> = ids.iter().copied().collect();
        let mut items = self.items.lock();
        for mi in items.iter_mut() {
            if id_set.contains(&mi.item.id) {
                mi.in_flight = false;
            }
        }
        Ok(())
    }

    fn cleanup_stale_in_flight(&self, _cutoff_ts: i64) -> GatewayResult<usize> {
        // 内存后端无 stale in_flight 概念（无超时风险）
        Ok(0)
    }

    fn len(&self) -> usize {
        self.items
            .lock()
            .iter()
            .filter(|mi| !mi.uplink_class.is_history_only())
            .count()
    }

    fn total_len(&self) -> usize {
        self.items.lock().len()
    }

    fn in_flight_count(&self) -> i64 {
        self.items.lock().iter().filter(|mi| mi.in_flight).count() as i64
    }

    fn history_query(
        &self,
        point_id: &str,
        start: i64,
        end: i64,
        limit: usize,
    ) -> GatewayResult<Vec<QueuedItem>> {
        let items = self.items.lock();
        let mut result: Vec<QueuedItem> = items
            .iter()
            .filter(|mi| {
                mi.item.point_id == point_id
                    && mi.item.timestamp >= start
                    && mi.item.timestamp <= end
            })
            .map(|mi| mi.item.clone())
            .collect();
        // 按 timestamp DESC 取 limit，然后 reverse 为 ASC（与 SQLite 实现一致）
        result.sort_by_key(|a| std::cmp::Reverse(a.timestamp));
        result.truncate(limit);
        result.reverse();
        Ok(result)
    }

    fn maintenance(&self) -> GatewayResult<()> {
        Ok(())
    }

    fn needs_maintenance(&self) -> bool {
        false
    }

    fn name(&self) -> &str {
        "memory"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 内存后端不做容量淘汰，累计淘汰数必须是 (0, 0)。
    ///
    /// 这条断言盯住 `QueueStorage::evicted_stats` 的**默认实现**：它是
    /// 「到底丢了多少数据」的唯一对外凭据（告警 / 前端 / 指标都读它），
    /// 返回任何固定非零值都会让运维误判数据丢失。旧用例没有任何断言，
    /// 默认实现被改成 (0, 1) 之类也照样全绿。
    #[test]
    fn memory_storage_reports_zero_evictions() {
        let store = MemoryStorage::new();
        assert_eq!(store.evicted_stats(), (0, 0));
    }
}
