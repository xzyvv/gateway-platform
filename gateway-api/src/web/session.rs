//! HttpOnly 会话（浏览器控制台鉴权）：内存会话表 + Cookie / CSRF / Origin 工具。
//!
//! 设计要点（见 `soak-security-review.md` §3.3）：
//! - 浏览器登录成功后签发随机 256-bit `gw_session` Cookie（`HttpOnly; SameSite=Lax; Path=/`，
//!   HTTPS 反代下自动加 `Secure`），JS 不再接触长期主 `web.api_token`；
//! - 服务端只保存 `SHA-256(sid)` 作为键，内存表有界（最多 64 个会话），空闲 30 分钟 /
//!   绝对 12 小时过期；
//! - 会话绑定“凭据代际”（`api_token` + `password_hash` 摘要）：改密/轮换 token 后旧会话
//!   立即失效，即使会话表尚未清空；
//! - Cookie 认证的写请求必须带 `X-CSRF-Token` 且 `Origin`/`Referer` 同源（或命中
//!   `web.cors_origins` 白名单）；WebSocket 升级使用 Cookie 时必须校验 `Origin`。
//!
//! 机器/脚本客户端仍可使用 `Authorization: Bearer <web.api_token>` / `X-API-Token`。

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{header, HeaderMap, HeaderValue};
use gateway_core::crypto::{generate_api_token, sha256_bytes};
use parking_lot::RwLock;

use crate::web::types::AppState;

/// 会话 Cookie 名（明文 HTTP 下不能用 `__Host-` 前缀，其强制要求 Secure）
pub(crate) const SESSION_COOKIE: &str = "gw_session";
/// CSRF 请求头（仅 Cookie 会话的写请求需要）
pub(crate) const CSRF_HEADER: &str = "x-csrf-token";
/// 空闲过期：30 分钟
pub(crate) const SESSION_IDLE: Duration = Duration::from_secs(30 * 60);
/// 绝对过期：12 小时
pub(crate) const SESSION_ABS: Duration = Duration::from_secs(12 * 3600);
/// 内存会话表上限：防止登录风暴撑大内存
const MAX_SESSIONS: usize = 64;

/// 会话信息（不含明文 sid）。
#[derive(Clone, Debug)]
pub(crate) struct SessionInfo {
    pub(crate) username: String,
    pub(crate) csrf_token: String,
    /// 绝对过期时刻
    pub(crate) expires_at: Instant,
    /// 凭据代际：api_token + password_hash 的摘要
    pub(crate) generation: String,
}

struct SessionEntry {
    info: SessionInfo,
    last_seen: Instant,
}

impl SessionEntry {
    fn is_expired(&self, now: Instant) -> bool {
        now >= self.info.expires_at || now.saturating_duration_since(self.last_seen) > SESSION_IDLE
    }
}

/// 内存会话表（每个 `AppState` 独立实例；进程重启后会话失效，需重新登录）。
#[derive(Default)]
pub struct SessionStore {
    inner: RwLock<HashMap<String, SessionEntry>>,
}

impl SessionStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub(crate) fn create(&self, username: &str, generation: &str) -> (String, SessionInfo) {
        let sid = generate_api_token();
        let key = hash_sid(&sid);
        let now = Instant::now();
        let info = SessionInfo {
            username: username.to_string(),
            csrf_token: generate_api_token(),
            expires_at: now + SESSION_ABS,
            generation: generation.to_string(),
        };
        let mut guard = self.inner.write();
        guard.retain(|_, e| !e.is_expired(now));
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
                last_seen: now,
            },
        );
        (sid, info)
    }

    /// 校验 sid + 凭据代际；有效则滑动刷新 `last_seen` 并返回会话信息。
    pub(crate) fn lookup(&self, sid: &str, generation: &str) -> Option<SessionInfo> {
        if sid.is_empty() {
            return None;
        }
        let key = hash_sid(sid);
        let now = Instant::now();
        let mut guard = self.inner.write();
        let valid = match guard.get_mut(&key) {
            Some(entry) => {
                if entry.is_expired(now) || entry.info.generation != generation {
                    false
                } else {
                    entry.last_seen = now;
                    true
                }
            }
            None => false,
        };
        if !valid {
            guard.remove(&key);
            return None;
        }
        guard.get(&key).map(|e| e.info.clone())
    }

    pub(crate) fn remove(&self, sid: &str) {
        if !sid.is_empty() {
            self.inner.write().remove(&hash_sid(sid));
        }
    }

    pub(crate) fn clear(&self) {
        self.inner.write().clear();
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.inner.read().len()
    }
}

/// 请求鉴权上下文（由 `require_auth` 中间件写入 request extensions）。
#[derive(Clone, Debug)]
pub enum AuthContext {
    /// 主 token（`Authorization: Bearer` / `X-API-Token`）
    PrimaryToken,
    /// 浏览器 Cookie 会话
    Session {
        username: String,
        csrf_token: String,
    },
}

impl AuthContext {
    pub(crate) fn is_primary(&self) -> bool {
        matches!(self, AuthContext::PrimaryToken)
    }
}

/// sid 的内存键：SHA-256 十六进制，避免明文 sid 常驻内存/日志。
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

/// 凭据代际摘要：`api_token` 或 `password_hash` 任一变化都会使旧会话失效。
pub(crate) fn credential_generation(api_token: &str, password_hash: &str) -> String {
    let mut buf = Vec::with_capacity(api_token.len() + password_hash.len() + 1);
    buf.extend_from_slice(api_token.as_bytes());
    buf.push(0);
    buf.extend_from_slice(password_hash.as_bytes());
    hex_encode(&sha256_bytes(&buf))
}

/// 当前生效的 `web.api_token`（配置为空时回退启动时生成的 `AppState.web.api_token`）。
fn current_api_token(state: &AppState) -> String {
    let cfg_token = state
        .config
        .load_full()
        .web
        .as_ref()
        .map(|w| w.api_token.clone())
        .unwrap_or_default();
    if cfg_token.is_empty() {
        state.web.api_token.clone()
    } else {
        cfg_token
    }
}

/// 当前生效的 `password_hash`。
fn current_password_hash(state: &AppState) -> String {
    state
        .config
        .load_full()
        .web
        .as_ref()
        .map(|w| w.password_hash.clone())
        .unwrap_or_default()
}

/// 当前凭据代际摘要。
pub(crate) fn state_generation(state: &AppState) -> String {
    credential_generation(&current_api_token(state), &current_password_hash(state))
}

/// 当前配置的登录用户名（空则默认 admin）。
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

/// 客户端是否显式要求登录响应返回长期主 token（兼容自动化/旧脚本）：
/// `X-Auth-Mode: token` 或 `?token=1`。浏览器默认不传，因此拿不到主 token。
pub(crate) fn wants_primary_token(headers: &HeaderMap, uri: &axum::http::Uri) -> bool {
    if let Some(v) = headers.get("x-auth-mode").and_then(|v| v.to_str().ok()) {
        if v.trim().eq_ignore_ascii_case("token") {
            return true;
        }
    }
    uri.query()
        .map(|q| {
            q.split('&')
                .any(|p| p.eq_ignore_ascii_case("token=1") || p.eq_ignore_ascii_case("token=true"))
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderName, HeaderValue};

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                HeaderName::from_bytes(k.as_bytes()).expect("name"),
                HeaderValue::from_str(v).expect("value"),
            );
        }
        h
    }

    #[test]
    fn session_lifecycle_and_generation_binding() {
        let store = SessionStore::default();
        let (sid, info) = store.create("admin", "gen-1");
        assert!(store.lookup(&sid, "gen-1").is_some());
        assert!(store.lookup(&sid, "gen-2").is_none(), "代际变化必须失效");
        // 失效后条目被清除
        assert_eq!(store.len(), 0);
        let (sid2, _) = store.create("admin", "gen-1");
        assert_eq!(store.len(), 1);
        store.remove(&sid2);
        assert_eq!(store.len(), 0);
        let _ = info;
    }

    #[test]
    fn cookie_parsing_and_rendering() {
        let h = headers(&[("cookie", "a=1; gw_session=abc123; b=2")]);
        assert_eq!(session_cookie(&h).as_deref(), Some("abc123"));
        let h2 = headers(&[("cookie", "a=1")]);
        assert!(session_cookie(&h2).is_none());
        let v = session_cookie_header("abc", 600, true);
        let s = v.to_str().expect("ascii");
        assert!(s.contains("HttpOnly"));
        assert!(s.contains("SameSite=Lax"));
        assert!(s.contains("Path=/"));
        assert!(s.contains("Max-Age=600"));
        assert!(s.contains("Secure"));
        let clear = clear_cookie_header(false)
            .to_str()
            .expect("ascii")
            .to_string();
        assert!(clear.contains("Max-Age=0"));
        assert!(!clear.contains("Secure"));
    }

    #[test]
    fn origin_check_accepts_same_origin_and_rejects_cross_site() {
        let cors = Some(vec!["https://console.example.com".to_string()]);
        // 同源
        assert!(origin_matches_host(
            &headers(&[
                ("host", "127.0.0.1:8080"),
                ("origin", "http://127.0.0.1:8080")
            ]),
            &None
        ));
        // 跨站拒绝
        assert!(!origin_matches_host(
            &headers(&[
                ("host", "127.0.0.1:8080"),
                ("origin", "http://evil.example")
            ]),
            &None
        ));
        // 白名单放行
        assert!(origin_matches_host(
            &headers(&[
                ("host", "127.0.0.1:8080"),
                ("origin", "https://console.example.com")
            ]),
            &cors
        ));
        // Origin: null 拒绝
        assert!(!origin_matches_host(
            &headers(&[("host", "127.0.0.1:8080"), ("origin", "null")]),
            &None
        ));
        // Referer 同源放行
        assert!(origin_matches_host(
            &headers(&[
                ("host", "127.0.0.1:8080"),
                ("referer", "http://127.0.0.1:8080/workbench-ui.html")
            ]),
            &None
        ));
        // 均缺失（非浏览器）放行
        assert!(origin_matches_host(
            &headers(&[("host", "127.0.0.1:8080")]),
            &None
        ));
    }

    #[test]
    fn secure_cookie_only_trusted_on_loopback_proxy() {
        let h = headers(&[("x-forwarded-proto", "https")]);
        assert!(request_is_secure(
            &h,
            Some("127.0.0.1".parse().expect("ip"))
        ));
        assert!(!request_is_secure(
            &h,
            Some("192.168.1.50".parse().expect("ip"))
        ));
        assert!(!request_is_secure(
            &headers(&[]),
            Some("127.0.0.1".parse().expect("ip"))
        ));
    }
}
