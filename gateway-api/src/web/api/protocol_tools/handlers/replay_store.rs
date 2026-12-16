//! 回放会话持久化存储（sessions.json）
//!
//! 设计：进程内 Mutex 缓存 + 磁盘 sessions.json 落盘。启动时从 sessions.json 加载
//! （文件不存在/损坏则空列表，不阻断启动）；保存/删除会话时原子写（tmp+rename，
//! 与 ConfigLoader 同手法，防写一半断电损坏）。
//!
//! 预置会话（"电力仪表#1 正常采集"、"超时重试场景"等）为 handler 内置返回，
//! 不在本 store 管理范围（用户可见，但不可删）。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use once_cell::sync::Lazy;
use parking_lot::Once;

use crate::web::api::protocol_tools::handlers::packet_replay::ReplaySession;
use crate::web::clock::now_ms;

fn sessions_path(config_dir: &Path) -> PathBuf {
    config_dir.join("replay_sessions.json")
}

/// 回放会话保留期：30 天（DD-26）。
///
/// 会话只是调试辅助数据，长期堆积既占磁盘也让列表越来越难找。过期采用
/// 「读/写时惰性清理」而非后台定时器：TTL 精度要求天级，没必要为它常驻任务。
pub const REPLAY_SESSION_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// 移除超过保留期的会话，返回是否真的有删除（供调用方决定是否落盘）。
fn purge_expired(lock: &mut Vec<ReplaySession>, now: i64) -> bool {
    let before = lock.len();
    lock.retain(|s| s.created_at_ms.saturating_add(REPLAY_SESSION_TTL_MS) > now);
    lock.len() != before
}

/// 全局存储：进程启动后 lazy 初始化一次，之后所有 handler 共用同一实例。
static STORE: Lazy<Mutex<Vec<ReplaySession>>> = Lazy::new(|| Mutex::new(Vec::new()));
static LOADED: Once = Once::new();
/// 落盘临时文件的进程内序号（保证并发落盘各用各的 tmp 名）。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 取全局存储的锁。
///
/// Mutex 中毒（某线程持锁期间 panic）不视为致命：存储内容是纯数据
/// （可整体从 sessions.json 重建的会话列表），取回中毒的 guard 继续用，
/// 避免一次 panic 让后续所有回放接口永久 500。
fn lock_store() -> MutexGuard<'static, Vec<ReplaySession>> {
    STORE.lock().unwrap_or_else(|e| e.into_inner())
}

/// 从磁盘加载一次（幂等；文件不存在或解析失败则空列表）
pub fn ensure_loaded(config_dir: &Path) {
    let path = sessions_path(config_dir);
    let mut loaded = false;
    LOADED.call_once(|| {
        loaded = true;
        if let Ok(data) = std::fs::read_to_string(&path) {
            if let Ok(sessions) = serde_json::from_str::<Vec<ReplaySession>>(&data) {
                let n = sessions.len();
                *lock_store() = sessions;
                tracing::info!(
                    "packet-replay: loaded {} session(s) from {}",
                    n,
                    path.display()
                );
            } else {
                tracing::warn!(
                    "packet-replay: {} corrupted, resetting to empty",
                    path.display()
                );
            }
        }
    });
    // call_once 返回后 path 可能已变（config 目录迁移等罕见场景），但 session 存储
    // 语义是"进程生命周期内的会话集合"，迁移进程重启即可，不做双写迁移。
    let _ = loaded;
}

/// 原子落盘：tmp + rename（跨文件系统时 fallback 到直接写）。
///
/// ROI-13：**调用方必须已持有 STORE 锁**并传入该锁下的快照。
/// 原实现自行取锁克隆快照、在锁外写盘：两个并发 upsert/delete 会按各自的旧快照
/// 交错写 tmp，最后 rename 的那份可能不是最新内存态（丢更新），而且两者写的是
/// 同一个固定 tmp 名，可能把对方写了一半的内容 rename 成正式文件。
fn persist_locked(config_dir: &Path, sessions: &[ReplaySession]) {
    let path = sessions_path(config_dir);
    let Ok(json) = serde_json::to_string_pretty(sessions) else {
        tracing::error!("packet-replay: serialize failed");
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // tmp 名带 pid + 进程内序号，避免并发落盘互相覆盖（与 ConfigLoader 同手法）。
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.tmp.{}.{seq}", std::process::id()));
    if std::fs::File::create(&tmp)
        .and_then(|mut f| f.write_all(json.as_bytes()))
        .and_then(|_| std::fs::rename(&tmp, &path))
        .is_err()
    {
        // 跨盘 rename 可能失败，fallback 直接覆盖写
        let _ = std::fs::remove_file(&tmp);
        if let Err(e) = std::fs::write(&path, &json) {
            tracing::error!("packet-replay: write {} failed: {}", path.display(), e);
        }
    }
}

/// 列出全部持久化会话（预置由 handler 另行合并）；顺带清理过期会话。
pub fn list(config_dir: &Path) -> Vec<ReplaySession> {
    purge_and_collect(config_dir)
}

/// 按 id 查找持久化会话（找不到返回 None；预置由 handler 另行查找）。
/// 查找前同样先清理过期会话，避免「列表已看不到、按 id 还能取到」。
pub fn get(config_dir: &Path, id: &str) -> Option<ReplaySession> {
    purge_and_collect(config_dir)
        .into_iter()
        .find(|s| s.id == id)
}

fn purge_and_collect(config_dir: &Path) -> Vec<ReplaySession> {
    let mut lock = lock_store();
    let removed = purge_expired(&mut lock, now_ms());
    let snapshot = lock.clone();
    if removed {
        persist_locked(config_dir, &snapshot);
    }
    drop(lock);
    snapshot
}

/// P1-7：持久化回放会话总量配额。超出后淘汰最旧会话，防止磁盘被会话文件写满。
const MAX_REPLAY_SESSIONS: usize = 200;
const MAX_REPLAY_TOTAL_BYTES: usize = 8 * 1024 * 1024;

fn session_bytes(session: &ReplaySession) -> usize {
    serde_json::to_vec(session).map(|v| v.len()).unwrap_or(0)
}

/// 按条数与总字节上限淘汰最旧会话（保留当前写入的 `keep_id`）。
fn enforce_caps(sessions: &mut Vec<ReplaySession>, keep_id: &str) {
    let evict_oldest = |sessions: &mut Vec<ReplaySession>| -> bool {
        let Some((idx, _)) = sessions
            .iter()
            .enumerate()
            .filter(|(_, s)| s.id != keep_id)
            .min_by_key(|(_, s)| s.created_at_ms)
        else {
            return false;
        };
        sessions.remove(idx);
        true
    };
    while sessions.len() > MAX_REPLAY_SESSIONS {
        if !evict_oldest(sessions) {
            break;
        }
    }
    while sessions.len() > 1
        && sessions.iter().map(session_bytes).sum::<usize>() > MAX_REPLAY_TOTAL_BYTES
    {
        if !evict_oldest(sessions) {
            break;
        }
    }
}

/// 保存或更新（id 已存在则替换）
pub fn upsert(config_dir: &Path, session: ReplaySession) {
    let id = session.id.clone();
    let mut lock = lock_store();
    purge_expired(&mut lock, now_ms());
    if let Some(existing) = lock.iter_mut().find(|s| s.id == id) {
        *existing = session;
    } else {
        lock.push(session);
    }
    enforce_caps(&mut lock, &id);
    // 持锁落盘：保证磁盘上的内容与内存态一致，不会被并发的旧快照覆盖。
    persist_locked(config_dir, &lock);
}

/// 按 id 删除（不存在则 no-op）
pub fn delete(config_dir: &Path, id: &str) {
    let mut lock = lock_store();
    let before = lock.len();
    lock.retain(|s| s.id != id);
    if lock.len() != before {
        persist_locked(config_dir, &lock);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, created_at_ms: i64) -> ReplaySession {
        ReplaySession {
            id: id.into(),
            name: id.into(),
            device_name: id.into(),
            duration_ms: 0,
            packet_count: 0,
            created_at_ms,
            owner: Some("admin".into()),
            packets: Vec::new(),
        }
    }

    #[test]
    fn ttl_只清理过期会话_到期即删() {
        let now = 1_000_000_000_000i64;
        let mut list = vec![
            session("fresh", now),
            // 恰好满 30 天即视为过期（保留期不含边界时刻）
            session("edge", now - REPLAY_SESSION_TTL_MS),
            session("expired", now - REPLAY_SESSION_TTL_MS - 1),
        ];
        assert!(purge_expired(&mut list, now), "有删除应返回 true");
        let ids: Vec<&str> = list.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["fresh"]);
    }

    #[test]
    fn ttl_无过期时不写盘() {
        let now = 1_000_000_000_000i64;
        let mut list = vec![session("a", now), session("b", now - 10)];
        assert!(!purge_expired(&mut list, now), "无删除不得触发落盘");
        assert_eq!(list.len(), 2);
    }

    /// P1-7：会话条数超过上限时淘汰最旧会话，当前写入的会话必须保留。
    #[test]
    fn 会话条数上限_淘汰最旧保留当前() {
        let mut list: Vec<ReplaySession> = (0..(MAX_REPLAY_SESSIONS + 5))
            .map(|i| session(&format!("s{i}"), i as i64))
            .collect();
        let keep = format!("s{}", MAX_REPLAY_SESSIONS + 4);
        enforce_caps(&mut list, &keep);
        assert_eq!(list.len(), MAX_REPLAY_SESSIONS);
        assert!(!list.iter().any(|s| s.id == "s0"), "最旧会话应被淘汰");
        assert!(list.iter().any(|s| s.id == keep), "当前写入的会话必须保留");
    }

    /// P1-7：总字节超限时同样按最旧淘汰，落盘总量回到预算内。
    #[test]
    fn 会话总字节上限_淘汰最旧回到预算内() {
        let mut list: Vec<ReplaySession> = (0..30)
            .map(|i| {
                let mut s = session(&format!("big{i}"), i as i64);
                s.name = "x".repeat(300 * 1024);
                s
            })
            .collect();
        let keep = "big29".to_string();
        enforce_caps(&mut list, &keep);
        let total: usize = list.iter().map(session_bytes).sum();
        assert!(
            total <= MAX_REPLAY_TOTAL_BYTES,
            "淘汰后总字节应在预算内: {total}"
        );
        assert!(list.iter().any(|s| s.id == keep));
        assert!(!list.iter().any(|s| s.id == "big0"));
    }
}
