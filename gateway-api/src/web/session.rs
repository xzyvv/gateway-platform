//! HttpOnly 会话（浏览器控制台鉴权）：内存会话表 + Cookie / CSRF / Origin 工具 +
//! 多用户角色绑定 + 一次性 WebSocket ticket + 可选磁盘持久化。
//!
//! 设计要点（见 `soak-security-review.md` §3.3 / §6）：
//! - 浏览器登录成功后签发随机 256-bit `gw_session` Cookie（`HttpOnly; SameSite=Lax; Path=/`，
//!   HTTPS 反代下自动加 `Secure`，可用 `web.cookie_secure` 强制开关）；
//! - 服务端只保存 `SHA-256(sid)` 作为键，内存表有界（最多 64 个会话），
//!   空闲/绝对过期时间由 `web.session_idle_secs` / `web.session_abs_secs` 配置（默认 30 分钟 / 12 小时）；
//! - 会话绑定“凭据代际”（`api_token` + 该账号 `password_hash`/角色/启用状态摘要）：改密、
//!   轮换 token、禁用账号或调整角色后旧会话立即失效，即使会话表尚未清空；
//! - Cookie 认证的写请求必须带 `X-CSRF-Token` 且 `Origin`/`Referer` 同源（或命中
//!   `web.cors_origins` 白名单）；WebSocket 升级使用 Cookie 时必须校验 `Origin`；
//! - `web.session_persist=true` 时把会话表（仅哈希键，不含明文 sid）落盘，重启后仍可用；
//! - 浏览器 WebSocket 通过 `POST /api/auth/ws-ticket` 换取 60 秒一次性 ticket，
//!   握手时以 `Sec-WebSocket-Protocol: gw-ticket.<ticket>` 携带，不依赖环境 Cookie。
//!
//! 机器/脚本客户端仍可使用 `Authorization: Bearer <web.api_token>` / `X-API-Token`。

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::http::{header, HeaderMap, HeaderValue};
use gateway_core::config::{UserRole, WebConfig, WebUser};
use gateway_core::crypto::{generate_api_token, sha256_bytes};
use parking_lot::{Condvar, Mutex, RwLock};
use serde::{Deserialize, Serialize};

use crate::web::types::AppState;

/// 会话 Cookie 名（明文 HTTP 下不能用 `__Host-` 前缀，其强制要求 Secure）
pub(crate) const SESSION_COOKIE: &str = "gw_session";
/// CSRF 请求头（仅 Cookie 会话的写请求需要）
pub(crate) const CSRF_HEADER: &str = "x-csrf-token";
/// 空闲过期默认值：30 分钟（配置缺失/非法时的回退值）
pub(crate) const SESSION_IDLE: Duration = Duration::from_secs(30 * 60);
/// 绝对过期默认值：12 小时（配置缺失/非法时的回退值）
pub(crate) const SESSION_ABS: Duration = Duration::from_secs(12 * 3600);
/// 内存会话表上限：防止登录风暴撑大内存
const MAX_SESSIONS: usize = 64;
/// 一次性 WebSocket ticket 表上限
const MAX_TICKETS: usize = 128;
/// 一次性 WebSocket ticket 有效期
pub(crate) const WS_TICKET_TTL: Duration = Duration::from_secs(60);
/// WebSocket ticket 子协议前缀（`Sec-WebSocket-Protocol: gw-ticket.<ticket>`）
pub(crate) const WS_TICKET_PREFIX: &str = "gw-ticket.";
/// 持久化文件格式版本
const PERSIST_VERSION: u32 = 1;

/// 会话信息（不含明文 sid）。
#[derive(Clone, Debug)]
pub(crate) struct SessionInfo {
    pub(crate) username: String,
    pub(crate) role: UserRole,
    pub(crate) csrf_token: String,
    /// 绝对过期时刻（Unix 秒）
    pub(crate) expires_at: u64,
    /// 凭据代际：api_token + 账号凭据/角色/启用状态摘要
    pub(crate) generation: String,
}

#[derive(Clone)]
struct SessionEntry {
    info: SessionInfo,
    created_at: u64,
    last_seen: u64,
}

impl SessionEntry {
    fn is_expired(&self, now: u64, idle: Duration, abs: Duration) -> bool {
        now >= self.info.expires_at
            || self.created_at.saturating_add(abs.as_secs()) <= now
            || now.saturating_sub(self.last_seen) > idle.as_secs()
    }
}

#[derive(Clone)]
struct TicketEntry {
    username: String,
    role: UserRole,
    generation: String,
    expires_at: u64,
}

/// 已核销的一次性 WebSocket ticket 信息。
#[derive(Clone, Debug)]
pub(crate) struct TicketInfo {
    pub(crate) username: String,
    pub(crate) role: UserRole,
    pub(crate) generation: String,
}

/// 持久化文件中的单条会话（不含明文 sid，键为 `SHA-256(sid)`）。
#[derive(Serialize, Deserialize)]
struct PersistedSession {
    key: String,
    username: String,
    #[serde(default)]
    role: UserRole,
    csrf_token: String,
    generation: String,
    created_at: u64,
    last_seen: u64,
}

#[derive(Serialize, Deserialize)]
struct PersistedFile {
    version: u32,
    sessions: Vec<PersistedSession>,
}

/// 后台持久化去抖窗口：合并窗口期内连续到达的写请求，只写最后一次快照。
const PERSIST_DEBOUNCE: Duration = Duration::from_millis(20);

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

struct PersistHandle {
    shared: Arc<PersistShared>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl PersistHandle {
    /// 请求落盘（非阻塞）：只设置 dirty 标记并唤醒后台线程。
    fn notify(&self) {
        let mut st = self.shared.state.lock();
        st.dirty = true;
        st.generation = st.generation.wrapping_add(1);
        self.shared.cv.notify_all();
    }

    fn shutdown(&mut self) {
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
    fn wait_persisted(&self) {
        let mut st = self.shared.state.lock();
        let target = st.generation;
        while st.persisted_generation < target {
            self.shared.cv.wait(&mut st);
        }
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

fn spawn_persist_worker(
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

/// 内存会话表（每个 `AppState` 独立实例；未开启持久化时进程重启后会话失效）。
#[derive(Default)]
pub struct SessionStore {
    inner: Arc<RwLock<HashMap<String, SessionEntry>>>,
    tickets: RwLock<HashMap<String, TicketEntry>>,
    /// `Some` = 开启持久化（启动时按 `web.session_persist` 决定），由后台线程异步落盘
    persist_handle: Option<PersistHandle>,
}

impl Drop for SessionStore {
    fn drop(&mut self) {
        if let Some(mut handle) = self.persist_handle.take() {
            handle.shutdown();
        }
    }
}

impl SessionStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// 构造带磁盘持久化的会话表：启动时加载未过期条目，后续增删异步落盘。
    pub fn with_persistence(path: PathBuf, idle: Duration, abs: Duration) -> Arc<Self> {
        let mut store = Self::default();
        store.load_from_disk(&path, idle, abs);
        store.persist_handle = spawn_persist_worker(path, store.inner.clone());
        Arc::new(store)
    }

    /// 解析会话持久化文件路径：
    /// `GATEWAY_SESSION_FILE` → `GATEWAY_DB_PATH` 同目录 `sessions.json` → `./sessions.json`。
    pub fn resolve_persist_path() -> PathBuf {
        if let Ok(p) = std::env::var("GATEWAY_SESSION_FILE") {
            let p = p.trim();
            if !p.is_empty() {
                return PathBuf::from(p);
            }
        }
        if let Ok(db) = std::env::var("GATEWAY_DB_PATH") {
            let db = db.trim();
            if !db.is_empty() {
                if let Some(parent) = Path::new(db).parent() {
                    if !parent.as_os_str().is_empty() {
                        return parent.join("sessions.json");
                    }
                }
            }
        }
        PathBuf::from("sessions.json")
    }

    fn load_from_disk(&self, path: &Path, idle: Duration, abs: Duration) {
        let Ok(text) = std::fs::read_to_string(path) else {
            return;
        };
        // 启动加载即收紧旧文件权限（历史上可能以默认 umask 创建）
        tighten_file_permissions(path);
        let parsed: PersistedFile = match serde_json::from_str(&text) {
            Ok(p) => p,
            Err(e) => {
                tracing::warn!("session persist file ignored (parse error): {e}");
                return;
            }
        };
        if parsed.version != PERSIST_VERSION {
            tracing::warn!(
                "session persist file ignored: unsupported version {}",
                parsed.version
            );
            return;
        }
        let now = now_secs();
        let mut guard = self.inner.write();
        for rec in parsed.sessions {
            if guard.len() >= MAX_SESSIONS {
                break;
            }
            let entry = SessionEntry {
                info: SessionInfo {
                    username: rec.username,
                    role: rec.role,
                    csrf_token: rec.csrf_token,
                    expires_at: rec.created_at.saturating_add(abs.as_secs()),
                    generation: rec.generation,
                },
                created_at: rec.created_at,
                last_seen: rec.last_seen,
            };
            if !entry.is_expired(now, idle, abs) {
                guard.insert(rec.key, entry);
            }
        }
        tracing::info!(
            "loaded {} persisted session(s) from {}",
            guard.len(),
            path.display()
        );
    }

    /// 请求后台线程落盘（非阻塞）：请求热路径只做内存标记，不执行
    /// create_dir_all / write / sync_all / rename，避免 fsync 阻塞 tokio worker。
    /// 后台线程去抖合并，保证最后一次状态最终落盘。
    fn persist(&self) {
        if let Some(handle) = self.persist_handle.as_ref() {
            handle.notify();
        }
    }

    pub(crate) fn create(
        &self,
        username: &str,
        role: UserRole,
        generation: &str,
        idle: Duration,
        abs: Duration,
    ) -> (String, SessionInfo) {
        let sid = generate_api_token();
        let key = hash_sid(&sid);
        let now = now_secs();
        let info = SessionInfo {
            username: username.to_string(),
            role,
            csrf_token: generate_api_token(),
            expires_at: now.saturating_add(abs.as_secs()),
            generation: generation.to_string(),
        };
        {
            let mut guard = self.inner.write();
            guard.retain(|_, e| !e.is_expired(now, idle, abs));
            if guard.len() >= MAX_SESSIONS {
                if let Some(oldest) = guard
                    .iter()
                    .min_by_key(|(_, e)| e.last_seen)
                    .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest);
                }
            }
            guard.insert(
                key,
                SessionEntry {
                    info: info.clone(),
                    created_at: now,
                    last_seen: now,
                },
            );
        }
        self.persist();
        (sid, info)
    }

    /// 校验 sid + 过期时间 + 由调用方提供的期望凭据代际；有效则滑动刷新 `last_seen`。
    pub(crate) fn lookup<F>(
        &self,
        sid: &str,
        idle: Duration,
        abs: Duration,
        expected_generation: F,
    ) -> Option<SessionInfo>
    where
        F: Fn(&SessionInfo) -> Option<String>,
    {
        if sid.is_empty() {
            return None;
        }
        let key = hash_sid(sid);
        let now = now_secs();
        let mut changed = false;
        let result = {
            let mut guard = self.inner.write();
            let outcome = match guard.get_mut(&key) {
                Some(entry) => {
                    if entry.is_expired(now, idle, abs)
                        || expected_generation(&entry.info).as_deref()
                            != Some(entry.info.generation.as_str())
                    {
                        None
                    } else {
                        if now.saturating_sub(entry.last_seen) >= 60 {
                            entry.last_seen = now;
                            changed = true;
                        }
                        Some(entry.info.clone())
                    }
                }
                None => None,
            };
            if outcome.is_none() && guard.remove(&key).is_some() {
                changed = true;
            }
            outcome
        };
        if changed {
            self.persist();
        }
        result
    }

    pub(crate) fn remove(&self, sid: &str) {
        if !sid.is_empty() {
            let removed = self.inner.write().remove(&hash_sid(sid));
            if removed.is_some() {
                self.persist();
            }
        }
    }

    pub(crate) fn clear(&self) {
        self.inner.write().clear();
        self.persist();
    }

    /// 周期清理过期会话与过期 ticket；会话有变化时请求后台落盘（避免 sessions.json
    /// 长期残留已过期条目）。返回本次清理掉的会话数。
    pub(crate) fn prune_expired(&self, idle: Duration, abs: Duration) -> usize {
        let now = now_secs();
        let removed = {
            let mut guard = self.inner.write();
            let before = guard.len();
            guard.retain(|_, e| !e.is_expired(now, idle, abs));
            before - guard.len()
        };
        self.tickets.write().retain(|_, t| t.expires_at > now);
        if removed > 0 {
            self.persist();
        }
        removed
    }

    /// 按当前 `web.session_idle_secs` / `web.session_abs_secs` 配置执行清理。
    pub(crate) fn prune_with_state(&self, state: &AppState) -> usize {
        let policy = current_policy(state);
        self.prune_expired(policy.idle, policy.abs)
    }

    /// 为已认证用户签发一次性 WebSocket ticket（60 秒有效、最多 128 个未核销）。
    pub(crate) fn issue_ticket(
        &self,
        username: &str,
        role: UserRole,
        generation: &str,
    ) -> (String, u64) {
        let ticket = generate_api_token();
        let key = hash_sid(&ticket);
        let now = now_secs();
        let expires_at = now.saturating_add(WS_TICKET_TTL.as_secs());
        let mut guard = self.tickets.write();
        guard.retain(|_, t| t.expires_at > now);
        while guard.len() >= MAX_TICKETS {
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, t)| t.expires_at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest);
            } else {
                break;
            }
        }
        guard.insert(
            key,
            TicketEntry {
                username: username.to_string(),
                role,
                generation: generation.to_string(),
                expires_at,
            },
        );
        (ticket, WS_TICKET_TTL.as_secs())
    }

    /// 核销一次性 WebSocket ticket：无论后续校验是否通过都立即删除（防重放）。
    pub(crate) fn redeem_ticket(&self, ticket: &str) -> Option<TicketInfo> {
        if ticket.is_empty() || ticket.len() > 256 {
            return None;
        }
        let key = hash_sid(ticket);
        let now = now_secs();
        let mut guard = self.tickets.write();
        guard.retain(|_, t| t.expires_at > now);
        guard.remove(&key).map(|t| TicketInfo {
            username: t.username,
            role: t.role,
            generation: t.generation,
        })
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.inner.read().len()
    }

    #[cfg(test)]
    pub(crate) fn ticket_len(&self) -> usize {
        self.tickets.read().len()
    }

    /// 测试用：等待已请求的落盘全部完成（生产请求路径不得调用，避免等待 fsync）。
    #[cfg(test)]
    pub(crate) fn flush_persist(&self) {
        if let Some(handle) = self.persist_handle.as_ref() {
            handle.wait_persisted();
        }
    }

    /// 测试用：暂停/恢复后台落盘线程，用于验证请求热路径不等待落盘。
    #[cfg(test)]
    pub(crate) fn pause_persist(&self, paused: bool) {
        if let Some(handle) = self.persist_handle.as_ref() {
            handle.shared.state.lock().paused = paused;
            handle.shared.cv.notify_all();
        }
    }

    /// 测试用：是否仍有未完成的落盘请求。
    #[cfg(test)]
    pub(crate) fn persist_pending(&self) -> bool {
        self.persist_handle
            .as_ref()
            .map(|h| {
                let st = h.shared.state.lock();
                st.dirty || st.persisted_generation < st.generation
            })
            .unwrap_or(false)
    }
}

/// 生效的会话策略（从当前配置动态读取）。
#[derive(Clone, Copy, Debug)]
pub(crate) struct SessionPolicy {
    pub(crate) idle: Duration,
    pub(crate) abs: Duration,
    pub(crate) cookie_secure: Option<bool>,
}

impl SessionPolicy {
    pub(crate) fn from_web(web: Option<&WebConfig>) -> Self {
        let idle = web
            .map(|w| w.session_idle_secs)
            .filter(|s| *s > 0)
            .map(Duration::from_secs)
            .unwrap_or(SESSION_IDLE);
        let abs = web
            .map(|w| w.session_abs_secs)
            .filter(|s| *s > 0)
            .map(Duration::from_secs)
            .unwrap_or(SESSION_ABS);
        Self {
            idle,
            abs,
            cookie_secure: web.and_then(|w| w.cookie_secure),
        }
    }

    /// Cookie 是否加 `Secure`：配置显式指定优先，否则按可信回环反代 + XFP 自动判定。
    pub(crate) fn cookie_secure(&self, headers: &HeaderMap, peer: Option<IpAddr>) -> bool {
        match self.cookie_secure {
            Some(v) => v,
            None => request_is_secure(headers, peer),
        }
    }
}

pub(crate) fn current_policy(state: &AppState) -> SessionPolicy {
    SessionPolicy::from_web(state.config.load_full().web.as_ref())
}

/// 请求鉴权上下文（由 `require_auth` 中间件写入 request extensions）。
#[derive(Clone, Debug)]
pub enum AuthContext {
    /// 主 token（`Authorization: Bearer` / `X-API-Token`），等价于 admin 角色
    PrimaryToken,
    /// 浏览器 Cookie 会话（绑定登录账号与角色）
    Session {
        username: String,
        role: UserRole,
        csrf_token: String,
    },
}

impl AuthContext {
    pub(crate) fn is_primary(&self) -> bool {
        matches!(self, AuthContext::PrimaryToken)
    }
}

/// 角色 → scopes（`whoami` 下发，供前端显隐管理入口）。
pub(crate) fn scopes_for_role(role: UserRole) -> Vec<String> {
    match role {
        UserRole::Admin => vec!["*".to_string()],
        UserRole::Operator => vec!["read".to_string(), "operate".to_string()],
        UserRole::Viewer => vec!["read".to_string()],
    }
}

/// 角色名（小写，与 serde 一致）。
pub(crate) fn role_key(role: UserRole) -> &'static str {
    match role {
        UserRole::Admin => "admin",
        UserRole::Operator => "operator",
        UserRole::Viewer => "viewer",
    }
}

/// sid / ticket 的内存键：SHA-256 十六进制，避免明文常驻内存/日志/持久化文件。
fn hash_sid(sid: &str) -> String {
    hex_encode(&sha256_bytes(sid.as_bytes()))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0F) as usize] as char);
    }
    out
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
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
fn tighten_file_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn tighten_file_permissions(_path: &Path) {}

/// 凭据代际摘要：`api_token` 或 `password_hash` 任一变化都会使旧会话失效。
pub(crate) fn credential_generation(api_token: &str, password_hash: &str) -> String {
    let mut buf = Vec::with_capacity(api_token.len() + password_hash.len() + 1);
    buf.extend_from_slice(api_token.as_bytes());
    buf.push(0);
    buf.extend_from_slice(password_hash.as_bytes());
    hex_encode(&sha256_bytes(&buf))
}

/// 多用户账号的凭据代际：绑定该账号的 `password_hash` + 角色 + 启用状态
/// （改密/调角色/禁用任一变化都会使旧会话失效）。
pub(crate) fn user_generation(api_token: &str, user: &WebUser) -> String {
    let material = format!(
        "user:{}:{}:{}",
        user.password_hash,
        role_key(user.role_id),
        user.enabled
    );
    credential_generation(api_token, &material)
}

/// 当前配置的主账号用户名（空则默认 admin）。
pub(crate) fn configured_username(state: &AppState) -> String {
    state
        .config
        .load_full()
        .web
        .as_ref()
        .map(|w| w.username.clone())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| "admin".to_string())
}

/// 计算某个会话在当前配置下应有的凭据代际；账号被删除/禁用或角色变化时返回 `None`。
pub(crate) fn expected_generation_for(
    web: Option<&WebConfig>,
    api_token: &str,
    username: &str,
    role: UserRole,
) -> Option<String> {
    let primary = web
        .map(|w| w.username.clone())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| "admin".to_string());
    if username == primary {
        if role != UserRole::Admin {
            return None;
        }
        let hash = web.map(|w| w.password_hash.clone()).unwrap_or_default();
        return Some(credential_generation(api_token, &hash));
    }
    let user = web?
        .users
        .iter()
        .find(|u| u.username == username && u.enabled && !u.password_hash.is_empty())?;
    if user.role_id != role {
        return None;
    }
    Some(user_generation(api_token, user))
}

/// 从 `Cookie` 请求头提取 `gw_session`。
pub(crate) fn session_cookie(headers: &HeaderMap) -> Option<String> {
    for value in headers.get_all(header::COOKIE).iter() {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let part = part.trim();
            if let Some(v) = part.strip_prefix("gw_session=") {
                let v = v.trim().trim_matches('"');
                if !v.is_empty() && v.len() <= 256 {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

/// 构造 `Set-Cookie: gw_session=<sid>; HttpOnly; SameSite=Lax; Path=/; Max-Age=...`。
pub(crate) fn session_cookie_header(sid: &str, max_age_secs: u64, secure: bool) -> HeaderValue {
    let mut s =
        format!("{SESSION_COOKIE}={sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age_secs}");
    if secure {
        s.push_str("; Secure");
    }
    HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static("gw_session="))
}

/// 构造清除 Cookie 的 `Set-Cookie`（Max-Age=0）。
pub(crate) fn clear_cookie_header(secure: bool) -> HeaderValue {
    let mut s = format!("{SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    if secure {
        s.push_str("; Secure");
    }
    HeaderValue::from_str(&s)
        .unwrap_or_else(|_| HeaderValue::from_static("gw_session=; Max-Age=0; Path=/"))
}

/// 是否应给 Cookie 加 `Secure`：仅当请求来自回环反代且 `X-Forwarded-Proto: https`
/// （与 `client_ip` 的信任边界一致——非回环对端伪造的 XFP 一律不采信）。
pub(crate) fn request_is_secure(headers: &HeaderMap, peer: Option<IpAddr>) -> bool {
    let peer_loopback = peer.map(|ip| ip.is_loopback()).unwrap_or(false);
    if !peer_loopback {
        return false;
    }
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(',')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("https")
        })
        .unwrap_or(false)
}

/// `Origin` / `Referer` 校验：
/// - 存在 `Origin` 时必须等于 `Host` 同源（http/https 均可）或命中 `web.cors_origins`；
/// - 否则存在 `Referer` 时按其 scheme+host 比对；
/// - 两者都缺失（curl/非浏览器客户端）视为通过（浏览器跨站写请求必带 Origin）。
pub(crate) fn origin_matches_host(headers: &HeaderMap, cors_origins: &Option<Vec<String>>) -> bool {
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());
    let allowed = |candidate: &str| -> bool {
        let c = candidate.trim().trim_end_matches('/').to_ascii_lowercase();
        if c.is_empty() || c == "null" {
            return false;
        }
        if let Some(h) = &host {
            if c == format!("http://{h}") || c == format!("https://{h}") {
                return true;
            }
        }
        cors_origins
            .as_ref()
            .map(|list| {
                list.iter()
                    .any(|o| o.trim().trim_end_matches('/').eq_ignore_ascii_case(&c))
            })
            .unwrap_or(false)
    };
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        return allowed(origin);
    }
    if let Some(referer) = headers.get(header::REFERER).and_then(|v| v.to_str().ok()) {
        if let Some((scheme, rest)) = referer.split_once("://") {
            let authority = rest.split('/').next().unwrap_or("");
            return allowed(&format!("{scheme}://{authority}"));
        }
        return false;
    }
    true
}

/// 是否为会改变状态的非安全 HTTP 方法（Cookie 会话下必须带 CSRF Token + Origin 校验）。
pub(crate) fn is_unsafe_method(method: &axum::http::Method) -> bool {
    !matches!(
        *method,
        axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
    )
}

#[cfg(test)]
mod tests;
