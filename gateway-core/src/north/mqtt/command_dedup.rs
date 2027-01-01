//! MQTT 反向控制 request_id 内存 TTL 去重缓存
//! （从 command.rs 拆出，控制单文件行数）。

use std::collections::{HashMap, VecDeque};

use super::{CommandResponse, DEDUP_MAX_ENTRIES, DEDUP_TTL_MS};

/// request_id 内存 TTL 去重缓存。
#[derive(Default)]
pub(super) struct DedupCache {
    pub(super) map: HashMap<String, (CommandResponse, u64)>,
    pub(super) order: VecDeque<String>,
}

impl DedupCache {
    fn purge(&mut self, request_id: &str) {
        self.map.remove(request_id);
    }

    pub(super) fn get(&mut self, request_id: &str, now_ms: u64) -> Option<CommandResponse> {
        let expired = match self.map.get(request_id) {
            Some((_, exp)) => *exp <= now_ms,
            None => return None,
        };
        if expired {
            self.purge(request_id);
            // 同步清理 order，避免过期后同 request_id 重新插入时残留旧队列项，
            // 在后续容量淘汰时误删新鲜缓存（导致幂等失效、重复执行写入）。
            self.order.retain(|id| id != request_id);
            return None;
        }
        self.map.get(request_id).map(|(resp, _)| resp.clone())
    }

    pub(super) fn insert(
        &mut self,
        request_id: String,
        response: CommandResponse,
        now_ms: u64,
        ttl_ms: u64,
    ) {
        let retain = ttl_ms.max(DEDUP_TTL_MS);
        let expires = now_ms.saturating_add(retain);
        let rid_for_order = request_id.clone();
        match self.map.entry(request_id) {
            std::collections::hash_map::Entry::Occupied(mut e) => {
                e.insert((response, expires));
            }
            std::collections::hash_map::Entry::Vacant(v) => {
                v.insert((response, expires));
                self.order.push_back(rid_for_order);
            }
        }
        while self.map.len() > DEDUP_MAX_ENTRIES {
            if let Some(old) = self.order.pop_front() {
                self.purge(&old);
            } else {
                break;
            }
        }
    }
}
