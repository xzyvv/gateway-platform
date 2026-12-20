//! 写请求幂等键缓存与单飞（ROI-09）
//!
//! 上游（MES / 集成方）在客户端超时后往往会整批重试。批量写不是原子的：
//! 首次请求里已经成功的点如果被重发一次，对累加型、脉冲型点位就是**重复动作**。
//!
//! 调用方为一次业务动作生成一个 `idempotency_key`，重试时带同一个 key；
//! 本缓存把首次响应体在有效期内返回给重复请求，不再真正下发。
//!
//! 边界（刻意保守）：
//! - 幂等键与「请求指纹」（有序 writes + operator）绑定：同 key 不同请求返回
//!   [`BeginWrite::Conflict`]（HTTP 409），绝不回放旧结果，也不下发；
//! - 只缓存**不可安全重发**的响应：单写成功、单写结果未知（5102）、批写
//!   partial / uncertain；全部明确失败（`retryable=true`）与参数/被拒错误不缓存，
//!   允许调用方修正或重试；
//! - 并发同 key：首个同指纹请求成为 leader 实际执行，其余等待并复用首次结果
//!   （单飞），避免并发重复写；不同指纹直接冲突；
//! - 进程内缓存，重启后失效——重启意味着上一次结果已不可追溯，宁可不复用。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use parking_lot::Mutex;
use tokio::sync::watch;

/// 幂等键有效期：覆盖上游常规重试窗口，又不会长期占用内存。
const TTL: Duration = Duration::from_secs(600);
/// 最大缓存条数：超过后先清过期项，仍超限则整体清空（宁可丢幂等，不可无限涨）。
const MAX_ENTRIES: usize = 256;

/// 计算写请求指纹：绑定有序 writes 与操作人，防止同 key 复用于不同请求。
///
/// 值用 `f64::to_bits` 保证逐位稳定（`0.1` 与 `0.10000000000000001` 可区分，
/// NaN/-0.0 也不会发生 JSON 序列化歧义）；operator 一并纳入，避免跨操作人串响应。
pub fn write_fingerprint(writes: &[(&str, f64)], operator: Option<&str>) -> String {
    let payload = (
        operator,
        writes
            .iter()
            .map(|(id, value)| (*id, value.to_bits()))
            .collect::<Vec<_>>(),
    );
    serde_json::to_string(&payload).unwrap_or_default()
}

/// 缓存的首次响应：必须连 HTTP 状态码一起保存。
///
/// 单写失败（如 5102 结果未知）走非 2xx 响应；若只缓存 JSON 体而重放时固定
/// 返回 200，上游按状态码分支的客户端会误判为成功。
#[derive(Clone)]
pub struct CachedWriteResponse {
    pub status: StatusCode,
    pub body: serde_json::Value,
}

struct Entry {
    /// 首次请求的指纹；命中时不一致必须冲突，不能回放。
    fingerprint: String,
    at: Instant,
    response: CachedWriteResponse,
}

struct Inflight {
    /// 在途请求的指纹；不同指纹同 key 直接冲突。
    fingerprint: String,
    /// 仅用于唤醒等待者：leader 完成（插入缓存或异常退出）时发送端析构，
    /// 等待者的 `changed()` 立即返回，重新检查缓存/在途表。
    tx: watch::Sender<()>,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    inflight: HashMap<String, Inflight>,
}

impl Inner {
    fn evict_expired(&mut self) {
        self.entries.retain(|_, entry| entry.at.elapsed() <= TTL);
    }

    fn insert_entry(&mut self, key: &str, fingerprint: &str, response: CachedWriteResponse) {
        if self.entries.len() >= MAX_ENTRIES {
            self.evict_expired();
            if self.entries.len() >= MAX_ENTRIES {
                self.entries.clear();
            }
        }
        self.entries.insert(
            key.to_string(),
            Entry {
                fingerprint: fingerprint.to_string(),
                at: Instant::now(),
                response,
            },
        );
    }
}

/// `begin` 的结果。
pub enum BeginWrite {
    /// 当前请求成为 leader：必须执行写流程，并通过 [`WriteIdempotencyGuard::finish`]
    /// 提交要缓存的响应（或 `None` 表示不缓存，允许后续重试）。
    Leader(WriteIdempotencyGuard),
    /// 命中缓存（或等待前一个 leader 完成后命中）：直接回放首次响应。
    Replay(CachedWriteResponse),
    /// 同一 key 被用于不同请求（writes / operator 指纹不一致）：调用方应返回 409。
    Conflict,
}

/// leader 凭证：正常结束时调用 [`finish`](Self::finish)；若中途返回错误/panic，
/// `Drop` 也会释放在途占位并唤醒等待者，不会把同一个 key 永久卡死。
pub struct WriteIdempotencyGuard {
    store: Arc<WriteIdempotencyStore>,
    key: String,
    fingerprint: String,
    finished: bool,
}

impl WriteIdempotencyGuard {
    /// 结束本次 leader：`response=Some` 时缓存并唤醒等待者回放；`None` 时不缓存
    /// （例如全部明确失败可重试、参数校验错误），等待者被唤醒后会重新成为 leader。
    pub fn finish(mut self, response: Option<CachedWriteResponse>) {
        self.store.finish(&self.key, &self.fingerprint, response);
        self.finished = true;
    }
}

impl Drop for WriteIdempotencyGuard {
    fn drop(&mut self) {
        if !self.finished {
            self.store.finish(&self.key, &self.fingerprint, None);
        }
    }
}

/// 写请求幂等键 → 首次响应（状态码 + 响应体）+ 在途单飞占位。
#[derive(Default)]
pub struct WriteIdempotencyStore {
    inner: Mutex<Inner>,
}

impl WriteIdempotencyStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// 取得该 `key` 的执行权 / 回放 / 冲突判定。
    ///
    /// - 已有缓存且指纹一致 → `Replay`；指纹不一致 → `Conflict`；
    /// - 有在途 leader 且指纹一致 → 等待其结束（watch 唤醒）后重新判定，保证同一
    ///   key 的并发请求只下发一次；指纹不一致 → `Conflict`；
    /// - 否则登记为 leader 并返回 guard。
    pub async fn begin(self: &Arc<Self>, key: &str, fingerprint: &str) -> BeginWrite {
        loop {
            let wait_rx = {
                let mut inner = self.inner.lock();
                inner.evict_expired();

                if let Some(entry) = inner.entries.get(key) {
                    if entry.fingerprint == fingerprint {
                        return BeginWrite::Replay(entry.response.clone());
                    }
                    return BeginWrite::Conflict;
                }

                if let Some(inflight) = inner.inflight.get(key) {
                    if inflight.fingerprint != fingerprint {
                        return BeginWrite::Conflict;
                    }
                    Some(inflight.tx.subscribe())
                } else {
                    let (tx, _rx) = watch::channel(());
                    inner.inflight.insert(
                        key.to_string(),
                        Inflight {
                            fingerprint: fingerprint.to_string(),
                            tx,
                        },
                    );
                    return BeginWrite::Leader(WriteIdempotencyGuard {
                        store: Arc::clone(self),
                        key: key.to_string(),
                        fingerprint: fingerprint.to_string(),
                        finished: false,
                    });
                }
            };

            if let Some(mut rx) = wait_rx {
                // leader 完成或被 drop 时 tx 析构，changed() 返回 Err；回到循环顶部
                // 重新检查缓存/在途表（可能命中缓存，也可能成为新的 leader）。
                let _ = rx.changed().await;
            }
        }
    }

    fn finish(&self, key: &str, fingerprint: &str, response: Option<CachedWriteResponse>) {
        let mut inner = self.inner.lock();
        // 仅移除自己登记的在途项，避免极端交错下误删其它 leader 的占位
        if inner
            .inflight
            .get(key)
            .is_some_and(|inflight| inflight.fingerprint == fingerprint)
        {
            inner.inflight.remove(key);
        }
        if let Some(response) = response {
            inner.insert_entry(key, fingerprint, response);
        }
        // 锁释放时在途项的 watch::Sender 析构，等待者被唤醒后重新判定
    }

    #[cfg(test)]
    fn cached_len(&self) -> usize {
        self.inner.lock().entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn replay_after_put(
        store: &Arc<WriteIdempotencyStore>,
        key: &str,
        fp: &str,
        status: StatusCode,
        body: serde_json::Value,
    ) -> CachedWriteResponse {
        match store.begin(key, fp).await {
            BeginWrite::Leader(guard) => {
                guard.finish(Some(CachedWriteResponse {
                    status,
                    body: body.clone(),
                }));
            }
            _ => panic!("首次请求应成为 leader"),
        }
        match store.begin(key, fp).await {
            BeginWrite::Replay(cached) => cached,
            _ => panic!("相同指纹应命中缓存"),
        }
    }

    #[tokio::test]
    async fn hit_returns_same_body() {
        let store = Arc::new(WriteIdempotencyStore::new());
        let body = serde_json::json!({ "status": "ok", "total": 2 });
        let cached = replay_after_put(&store, "k1", "fp1", StatusCode::OK, body.clone()).await;
        assert_eq!(cached.status, StatusCode::OK);
        assert_eq!(cached.body, body);
    }

    #[tokio::test]
    async fn hit_keeps_non_2xx_status() {
        let store = Arc::new(WriteIdempotencyStore::new());
        let body = serde_json::json!({ "code": 5102, "message": "写入结果未知" });
        let cached = replay_after_put(
            &store,
            "uncertain-key",
            "fp1",
            StatusCode::INTERNAL_SERVER_ERROR,
            body.clone(),
        )
        .await;
        assert_eq!(
            cached.status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "单写 5102 等非 2xx 响应重放时必须保留原状态码"
        );
        assert_eq!(cached.body, body);
    }

    #[tokio::test]
    async fn fingerprint_mismatch_returns_conflict() {
        let store = Arc::new(WriteIdempotencyStore::new());
        let resp = replay_after_put(
            &store,
            "shared-key",
            "fp-a",
            StatusCode::OK,
            serde_json::json!({ "n": 1 }),
        )
        .await;
        let _ = resp;

        assert!(
            matches!(
                store.begin("shared-key", "fp-b").await,
                BeginWrite::Conflict
            ),
            "同 key 不同请求指纹必须返回冲突，不得回放旧结果"
        );
        assert!(
            matches!(
                store.begin("other-key", "fp-a").await,
                BeginWrite::Leader(_)
            ),
            "不同 key 互不影响"
        );
    }

    #[tokio::test]
    async fn concurrent_same_key_waits_for_leader_and_replays_once() {
        let store = Arc::new(WriteIdempotencyStore::new());
        let guard = match store.begin("k", "fp").await {
            BeginWrite::Leader(g) => g,
            _ => panic!("首个请求应成为 leader"),
        };

        let waiter_store = Arc::clone(&store);
        let waiter = tokio::spawn(async move { waiter_store.begin("k", "fp").await });
        // 让 waiter 进入等待状态
        tokio::task::yield_now().await;
        assert!(
            !waiter.is_finished(),
            "同 key 在途期间后来者应等待而不是并发执行"
        );

        guard.finish(Some(CachedWriteResponse {
            status: StatusCode::OK,
            body: serde_json::json!({ "status": "ok" }),
        }));

        match waiter.await.expect("waiter 不应 panic") {
            BeginWrite::Replay(cached) => {
                assert_eq!(cached.body, serde_json::json!({ "status": "ok" }));
            }
            _ => panic!("leader 完成后等待者应命中缓存回放"),
        }
    }

    #[tokio::test]
    async fn concurrent_different_fingerprint_conflicts_without_waiting() {
        let store = Arc::new(WriteIdempotencyStore::new());
        let _guard = match store.begin("k", "fp-a").await {
            BeginWrite::Leader(g) => g,
            _ => panic!("首个请求应成为 leader"),
        };
        assert!(
            matches!(store.begin("k", "fp-b").await, BeginWrite::Conflict),
            "在途期间同 key 不同指纹必须直接冲突"
        );
    }

    #[tokio::test]
    async fn waiter_becomes_leader_when_previous_finishes_without_cache() {
        let store = Arc::new(WriteIdempotencyStore::new());
        let guard = match store.begin("k", "fp").await {
            BeginWrite::Leader(g) => g,
            _ => panic!("首个请求应成为 leader"),
        };

        let waiter_store = Arc::clone(&store);
        let waiter = tokio::spawn(async move { waiter_store.begin("k", "fp").await });
        tokio::task::yield_now().await;

        // 不缓存（例如全部明确失败可重试）：等待者应被唤醒并重新成为 leader
        guard.finish(None);
        assert!(
            matches!(
                waiter.await.expect("waiter 不应 panic"),
                BeginWrite::Leader(_)
            ),
            "前一个请求未缓存时等待者应接管执行"
        );
    }

    #[tokio::test]
    async fn dropped_guard_releases_inflight_slot() {
        let store = Arc::new(WriteIdempotencyStore::new());
        {
            let _guard = match store.begin("k", "fp").await {
                BeginWrite::Leader(g) => g,
                _ => panic!("首个请求应成为 leader"),
            };
            // 模拟 handler 提前返回 / panic：guard Drop 必须释放在途占位
        }
        assert!(
            matches!(store.begin("k", "fp").await, BeginWrite::Leader(_)),
            "leader 异常退出后同 key 请求不得被永久阻塞"
        );
    }

    #[tokio::test]
    async fn capacity_is_bounded() {
        let store = Arc::new(WriteIdempotencyStore::new());
        for i in 0..(MAX_ENTRIES + 10) {
            match store.begin(&format!("k{i}"), &format!("fp{i}")).await {
                BeginWrite::Leader(guard) => guard.finish(Some(CachedWriteResponse {
                    status: StatusCode::OK,
                    body: serde_json::json!({ "i": i }),
                })),
                _ => panic!("新 key 应成为 leader"),
            }
        }
        assert!(store.cached_len() <= MAX_ENTRIES);
    }

    #[test]
    fn write_fingerprint_distinguishes_writes_and_operator() {
        let base = write_fingerprint(&[("p1", 1.0), ("p2", 2.0)], Some("alice"));
        assert_eq!(
            base,
            write_fingerprint(&[("p1", 1.0), ("p2", 2.0)], Some("alice")),
            "同请求多次计算结果必须稳定"
        );
        assert_ne!(
            base,
            write_fingerprint(&[("p1", 1.0), ("p2", 2.5)], Some("alice")),
            "值不同必须区分"
        );
        assert_ne!(
            base,
            write_fingerprint(&[("p1", 1.0), ("p2", 2.0)], Some("bob")),
            "操作人不同必须区分"
        );
        assert_ne!(
            base,
            write_fingerprint(&[("p2", 2.0), ("p1", 1.0)], Some("alice")),
            "顺序不同必须区分（写序列语义可能不同）"
        );
    }
}
