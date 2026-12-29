//! MQTT 反向控制 request_id / idempotency_key 内存 TTL 去重缓存
//! （从 command.rs 拆出，控制单文件行数）。

use std::collections::{HashMap, VecDeque};

use super::{CommandResponse, DEDUP_MAX_ENTRIES, DEDUP_TTL_MS};

/// request_id 内存 TTL 去重缓存。
#[derive(Default)]
pub(super) struct DedupCache {
    pub(super) map: HashMap<String, (CommandResponse, u64)>,
    pub(super) order: VecDeque<String>,
    /// request_id → (idempotency_key, 内容指纹)：同一 key 跨 request_id 幂等回放。
    idem_meta: HashMap<String, (String, String)>,
    /// idempotency_key → 首次执行的 request_id。
    idem_index: HashMap<String, String>,
}

impl DedupCache {
    /// 清理单个条目的主缓存与幂等索引。
    fn purge(&mut self, request_id: &str) {
        self.map.remove(request_id);
        if let Some((key, _)) = self.idem_meta.remove(request_id) {
            if self
                .idem_index
                .get(&key)
                .map(|v| v == request_id)
                .unwrap_or(false)
            {
                self.idem_index.remove(&key);
            }
        }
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

    /// 按 idempotency_key 查询首次执行结果：
    /// - None：未命中或原缓存已过期（已顺带清理索引）
    /// - Some(Ok(response))：同 key 同内容，回放首次响应
    /// - Some(Err(()))：同 key 但内容/操作员不同，必须拒绝为冲突
    pub(super) fn get_idem(
        &mut self,
        key: &str,
        now_ms: u64,
        fingerprint: &str,
    ) -> Option<Result<CommandResponse, ()>> {
        let rid = self.idem_index.get(key).cloned()?;
        let same_fp = self
            .idem_meta
            .get(&rid)
            .map(|(k, fp)| k == key && fp == fingerprint)
            .unwrap_or(false);
        match self.get(&rid, now_ms) {
            Some(resp) if same_fp => Some(Ok(resp)),
            Some(_) => Some(Err(())),
            None => None,
        }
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
        if self.map.contains_key(&request_id) {
            if let Some((old_key, _)) = self.idem_meta.remove(&request_id) {
                if self
                    .idem_index
                    .get(&old_key)
                    .map(|v| v == &request_id)
                    .unwrap_or(false)
                {
                    self.idem_index.remove(&old_key);
                }
            }
        }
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

    /// 将已执行完成的 request_id 绑定到 idempotency_key（供后续跨 request_id 重试回放）。
    pub(super) fn bind_idem(&mut self, key: String, fingerprint: String, request_id: &str) {
        if !self.map.contains_key(request_id) {
            return;
        }
        let old_key = self.idem_meta.get(request_id).map(|(k, _)| k.clone());
        if let Some(old) = old_key {
            if old != key
                && self
                    .idem_index
                    .get(&old)
                    .map(|v| v == request_id)
                    .unwrap_or(false)
            {
                self.idem_index.remove(&old);
            }
        }
        self.idem_meta
            .insert(request_id.to_string(), (key.clone(), fingerprint));
        self.idem_index.insert(key, request_id.to_string());
    }
}
