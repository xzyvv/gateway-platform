//! 会话表持久化：后台去抖线程、原子写盘与私有文件权限。
//!
//! 从 `session.rs` 拆出（单文件 ≤ 800 行预算）：持久化只负责把内存会话表
//! （SHA-256 键，不含明文 sid）异步落盘，请求热路径通过 `PersistHandle::notify`
//! 登记脏标记后立即返回。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use gateway_core::config::UserRole;
use parking_lot::{Condvar, Mutex, RwLock};
use serde::{Deserialize, Serialize};

use super::SessionEntry;

/// 持久化文件格式版本
pub(super) const PERSIST_VERSION: u32 = 1;

/// 后台持久化去抖窗口：合并窗口期内连续到达的写请求，只写最后一次快照。
const PERSIST_DEBOUNCE: Duration = Duration::from_millis(20);

/// 持久化文件中的单条会话（不含明文 sid，键为 `SHA-256(sid)`）。
#[derive(Serialize, Deserialize)]
pub(super) struct PersistedSession {
    pub(super) key: String,
    pub(super) username: String,
    #[serde(default)]
    pub(super) role: UserRole,
    pub(super) csrf_token: String,
    pub(super) generation: String,
    pub(super) created_at: u64,
    pub(super) last_seen: u64,
}

#[derive(Serialize, Deserialize)]
pub(super) struct PersistedFile {
    pub(super) version: u32,
    pub(super) sessions: Vec<PersistedSession>,
}

/// 后台持久化共享状态（工作线程与 `SessionStore` 共用）。
///
/// 工作线程只持有 `inner` 的 `Arc` 与路径，不持有 `SessionStore` 本身，
/// 避免 Arc 循环导致 `SessionStore` 无法 Drop / 工作线程无法退出。
struct PersistShared {
    path: PathBuf,
    inner: Arc<RwLock<HashMap<String, SessionEntry>>>,
    state: Mutex<PersistState>,
    cv: Condvar,
}

#[derive(Default)]
struct PersistState {
    /// 有尚未落盘的变更
    dirty: bool,
    /// 请求关闭工作线程
    shutdown: bool,
    /// 每次请求落盘递增
    generation: u64,
    /// 已完成落盘的最大 generation
    persisted_generation: u64,
    /// 仅测试使用：暂停工作线程，用于验证请求热路径不等待落盘
    #[cfg(test)]
    paused: bool,
}

impl PersistState {
    fn is_paused(&self) -> bool {
        #[cfg(test)]
        {
            self.paused
        }
        #[cfg(not(test))]
        {
            false
        }
    }
}

pub(super) struct PersistHandle {
    shared: Arc<PersistShared>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl PersistHandle {
    /// 请求落盘（非阻塞）：只设置 dirty 标记并唤醒后台线程。
    pub(super) fn notify(&self) {
        let mut st = self.shared.state.lock();
        st.dirty = true;
        st.generation = st.generation.wrapping_add(1);
        self.shared.cv.notify_all();
    }

    pub(super) fn shutdown(&mut self) {
        {
            let mut st = self.shared.state.lock();
            st.shutdown = true;
            self.shared.cv.notify_all();
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }

    #[cfg(test)]
    pub(super) fn wait_persisted(&self) {
        let mut st = self.shared.state.lock();
        let target = st.generation;
        while st.persisted_generation < target {
            self.shared.cv.wait(&mut st);
        }
    }

    #[cfg(test)]
    pub(super) fn set_paused(&self, paused: bool) {
        let mut st = self.shared.state.lock();
        st.paused = paused;
        self.shared.cv.notify_all();
    }

    #[cfg(test)]
    pub(super) fn pending(&self) -> bool {
        let st = self.shared.state.lock();
        st.dirty || st.persisted_generation < st.generation
    }
}

/// 后台持久化线程：去抖 + 合并写，单线程串行落盘（天然并发安全）。
fn persist_worker(shared: Arc<PersistShared>) {
    loop {
        {
            let mut st = shared.state.lock();
            loop {
                if st.shutdown && !st.dirty {
                    return;
                }
                // 关闭时即使处于测试暂停态也要把最后状态落盘；否则仅当未暂停且有脏数据才写。
                if st.shutdown || (!st.is_paused() && st.dirty) {
                    break;
                }
                shared.cv.wait(&mut st);
            }
            st.dirty = false;
        }
        // 去抖窗口：窗口期内到达的新请求合并进本次快照。
        std::thread::sleep(PERSIST_DEBOUNCE);
        let target_gen = {
            let mut st = shared.state.lock();
            st.dirty = false;
            st.generation
        };
        write_snapshot(&shared.path, &shared.inner);
        let mut st = shared.state.lock();
        if st.persisted_generation < target_gen {
            st.persisted_generation = target_gen;
        }
        shared.cv.notify_all();
    }
}

/// 将当前内存会话表快照原子写入磁盘（临时文件 + rename，Unix 0600 / sync_all）。
fn write_snapshot(path: &Path, inner: &RwLock<HashMap<String, SessionEntry>>) {
    let payload = {
        let guard = inner.read();
        PersistedFile {
            version: PERSIST_VERSION,
            sessions: guard
                .iter()
                .map(|(key, e)| PersistedSession {
                    key: key.clone(),
                    username: e.info.username.clone(),
                    role: e.info.role,
                    csrf_token: e.info.csrf_token.clone(),
                    generation: e.info.generation.clone(),
                    created_at: e.created_at,
                    last_seen: e.last_seen,
                })
                .collect(),
        }
    };
    let Ok(json) = serde_json::to_vec(&payload) else {
        return;
    };
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let tmp = path.with_extension("json.tmp");
    if write_private_file(&tmp, &json).is_ok() {
        if std::fs::rename(&tmp, path).is_err() {
            // Windows 下目标已存在时 rename 可能失败：先删旧文件再重命名
            let _ = std::fs::remove_file(path);
            let _ = std::fs::rename(&tmp, path);
        }
        tighten_file_permissions(path);
    }
}

pub(super) fn spawn_persist_worker(
    path: PathBuf,
    inner: Arc<RwLock<HashMap<String, SessionEntry>>>,
) -> Option<PersistHandle> {
    let shared = Arc::new(PersistShared {
        path,
        inner,
        state: Mutex::new(PersistState::default()),
        cv: Condvar::new(),
    });
    let worker_shared = shared.clone();
    match std::thread::Builder::new()
        .name("session-persist".to_string())
        .spawn(move || persist_worker(worker_shared))
    {
        Ok(join) => Some(PersistHandle {
            shared,
            join: Some(join),
        }),
        Err(e) => {
            tracing::error!("spawn session persist worker failed: {e}");
            None
        }
    }
}

/// 写私有文件：Unix 下以 0600 创建（open 时 mode + 写后显式收紧，防旧文件宽权限），
/// 并 `sync_all` 确保落盘（会话持久化文件含 CSRF Token/凭据代际摘要，不应被同机他用户读取）。
fn write_private_file(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(data)?;
    file.sync_all()?;
    tighten_file_permissions(path);
    Ok(())
}

/// Unix 下把文件权限收紧到 0600（尽力而为；Windows 下权限由目录 ACL 控制，无操作）。
#[cfg(unix)]
pub(super) fn tighten_file_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
pub(super) fn tighten_file_permissions(_path: &Path) {}
