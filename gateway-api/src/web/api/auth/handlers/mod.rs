//! 登录 / 登出 / 改密 / 身份 API 处理函数

use axum::{
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension,
};

use super::*;
use crate::web::error_codes as codes;
use crate::web::session::{self, AuthContext};

/// POST /api/auth/login — 校验用户名密码，签发 HttpOnly 会话 Cookie
///
/// 支持的账号来源（按顺序匹配）：
/// 1. 主账号 `web.username` / `web.password_hash`（空 hash 且允许默认凭据时为 admin/admin），
///    角色恒为 admin，与主 api_token 等价；
/// 2. `web.users[]` 中 `enabled=true` 且 `password_hash` 非空的用户，角色取 `role_id`。
///
/// S7: 按 username 维度做失败计数 + 锁定（5 次失败后锁定 60 秒），
/// 防止暴力破解默认 admin/admin 凭据。
///
/// P1：登录失败额外按来源 IP + 全局滑窗限流，并把 PBKDF2 校验移出 tokio worker：
/// 攻击者轮换随机 username 既可规避按用户名锁定，也能放大 PBKDF2 CPU 开销。
///
/// 会话契约：成功响应始终设置 `Set-Cookie: gw_session=...; HttpOnly; SameSite=Lax; Path=/`，
/// 返回 `{username, role, csrf_token, using_default_password, expires_in_secs}`；
/// 响应体永不返回长期主 `web.api_token`（自动化/脚本应直接使用配置中的 api_token）。
pub(crate) async fn login(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    peer: Option<axum::extract::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
    Json(req): Json<LoginRequest>,
) -> Result<Response, ApiError> {
    use gateway_core::config::UserRole;
    let peer_addr = peer.map(|axum::extract::Extension(ci)| ci.0);
    let peer_ip = peer_addr.map(|a| a.ip());
    let client_ip = crate::web::middleware::client_ip(
        peer_addr,
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
    );
    // S7: 失败计数检查（先于密码校验，避免浪费 CPU 在被锁定的账号上）
    check_login_rate_limit(&req.username, client_ip)?;

    let cfg = state.config.load_full();
    let web = cfg.web.as_ref();
    let policy = session::SessionPolicy::from_web(web);

    let stored_hash = web.map(|w| w.password_hash.clone()).unwrap_or_default();
    let cfg_username = web.map(|w| w.username.clone()).unwrap_or_default();
    let configured_username = if cfg_username.is_empty() {
        "admin".to_string()
    } else {
        cfg_username.clone()
    };
    // Bug fix: api_token 缺失时 prepare_web_config 会自动生成并存入 AppState.web，
    // 但运行时 config.web 里仍是空串，login 直接读会 500 "api_token not configured"。
    // 这里回退到启动时生成的 token；热重载若写入了新 token（非空）仍优先使用。
    let mut api_token = web.map(|w| w.api_token.clone()).unwrap_or_default();
    if api_token.is_empty() {
        api_token = state.web.api_token.clone();
    }
    let allow_default = web.map(|w| w.allow_default_token).unwrap_or(true);
    let is_primary = req.username == configured_username;
    if is_primary && stored_hash.is_empty() && !allow_default {
        tracing::warn!("web login rejected: password_hash empty and allow_default_token=false");
        return Err(ApiError::unauthorized("default credentials disabled"));
    }
    // 多用户：仅启用且已设置密码哈希的账号可登录；不存在的用户名回退到主账号哈希
    // 做一次等价 PBKDF2 校验，避免通过响应耗时枚举有效用户名。
    let matched_user = if is_primary {
        None
    } else {
        web.and_then(|w| {
            w.users
                .iter()
                .find(|u| u.username == req.username && u.enabled && !u.password_hash.is_empty())
                .cloned()
        })
    };
    let (hash_for_check, allow_default_for_check, target_username, role) = if is_primary {
        (
            stored_hash.clone(),
            allow_default,
            configured_username.clone(),
            UserRole::Admin,
        )
    } else if let Some(user) = matched_user.as_ref() {
        (
            user.password_hash.clone(),
            false,
            user.username.clone(),
            user.role_id,
        )
    } else {
        // 未命中任何账号：仍用主账号哈希走一次校验，用户名比对必然失败
        (
            stored_hash.clone(),
            allow_default,
            String::new(),
            UserRole::Viewer,
        )
    };
    let password = req.password.clone();
    let username_for_check = req.username.clone();
    // PBKDF2-HMAC 100k 迭代是 CPU 密集同步运算，必须在阻塞线程池执行，
    // 否则并发登录请求会占满 tokio worker，拖住采集/上行任务。
    let (pw_ok, user_ok) = tokio::task::spawn_blocking(move || -> (bool, bool) {
        let pw_ok = if hash_for_check.is_empty() {
            allow_default_for_check && constant_time_eq(password.as_bytes(), b"admin")
        } else {
            gateway_core::crypto::verify_password(&password, &hash_for_check)
        };
        let user_ok = !target_username.is_empty()
            && constant_time_eq(username_for_check.as_bytes(), target_username.as_bytes());
        (pw_ok, user_ok)
    })
    .await
    .map_err(|e| ApiError::internal(format!("login verification task failed: {e}")))?;

    if !user_ok || !pw_ok {
        record_login_failure(&req.username, &configured_username, client_ip);
        tracing::warn!("web login failed: user={}", req.username);
        return Err(ApiError::unauthorized("invalid credentials"));
    }
    if api_token.is_empty() {
        return Err(ApiError::internal("api_token not configured on server"));
    }
    // 登录同样做 Origin 校验（防登录 CSRF / 跨站伪造会话）。
    if !session::origin_matches_host(&headers, &state.web.cors_origins) {
        return Err(ApiError::with_code(
            codes::ORIGIN_DENIED,
            "cross-origin login rejected",
        ));
    }

    clear_login_failures(&req.username);
    // 防会话固定：若请求已携带旧会话 Cookie，先销毁旧会话再签发新会话。
    if let Some(old_sid) = session::session_cookie(&headers) {
        state.sessions.remove(&old_sid);
    }
    let generation = if let Some(user) = matched_user.as_ref() {
        session::user_generation(&api_token, user)
    } else {
        session::credential_generation(&api_token, &stored_hash)
    };
    let (sid, info) =
        state
            .sessions
            .create(&req.username, role, &generation, policy.idle, policy.abs);
    let secure = policy.cookie_secure(&headers, peer_ip);
    let max_age = policy.abs.as_secs();
    let body = LoginResponse {
        username: req.username.clone(),
        role: session::role_key(role).to_string(),
        csrf_token: info.csrf_token,
        using_default_password: is_primary && stored_hash.is_empty(),
        expires_in_secs: max_age,
    };
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::SET_COOKIE,
        session::session_cookie_header(&sid, max_age, secure),
    );
    tracing::info!(
        "web login success: user={} role={} (session cookie issued)",
        req.username,
        session::role_key(role),
    );
    Ok((resp_headers, Json(body)).into_response())
}

/// POST /api/auth/logout — 销毁服务端会话并清除 Cookie（幂等，无需已登录）。
pub(crate) async fn logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Option<axum::extract::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
) -> Response {
    if !session::origin_matches_host(&headers, &state.web.cors_origins) {
        return ApiError::with_code(codes::ORIGIN_DENIED, "cross-origin logout rejected")
            .into_response();
    }
    if let Some(sid) = session::session_cookie(&headers) {
        state.sessions.remove(&sid);
    }
    let peer_ip = peer.map(|axum::extract::Extension(ci)| ci.0.ip());
    let policy = session::current_policy(&state);
    let secure = policy.cookie_secure(&headers, peer_ip);
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut()
        .insert(header::SET_COOKIE, session::clear_cookie_header(secure));
    res
}

/// POST /api/auth/ws-ticket — 为当前已认证用户签发一次性 WebSocket 握手 ticket。
///
/// 浏览器前端在每次建立 WS 连接前调用（Cookie 会话 + CSRF 头由 `request` 自动携带），
/// 随后以 `Sec-WebSocket-Protocol: gw-ticket.<ticket>` 发起握手；ticket 60 秒有效且
/// 只能核销一次，服务端握手时仍校验同源 Origin 与账号凭据代际。
pub(crate) async fn issue_ws_ticket(
    State(state): State<Arc<AppState>>,
    Extension(auth_ctx): Extension<AuthContext>,
) -> Result<Json<WsTicketResponse>, ApiError> {
    use gateway_core::config::UserRole;
    let cfg = state.config.load_full();
    let web = cfg.web.as_ref();
    let api_token = crate::web::middleware::api_token(&state);
    let (username, role, generation) = match &auth_ctx {
        AuthContext::PrimaryToken => {
            let username = session::configured_username(&state);
            let hash = web.map(|w| w.password_hash.clone()).unwrap_or_default();
            (
                username,
                UserRole::Admin,
                session::credential_generation(&api_token, &hash),
            )
        }
        AuthContext::Session { username, role, .. } => {
            let gen = session::expected_generation_for(web, &api_token, username, *role)
                .ok_or_else(|| ApiError::unauthorized("session expired, please login again"))?;
            (username.clone(), *role, gen)
        }
    };
    let (ticket, ttl) = state.sessions.issue_ticket(&username, role, &generation);
    Ok(Json(WsTicketResponse {
        ticket,
        expires_in_secs: ttl,
    }))
}

// S7: 登录失败速率限制状态：username -> (失败次数, 首次失败时间)
static LOGIN_FAILURES: once_cell::sync::Lazy<
    parking_lot::Mutex<std::collections::HashMap<String, (u32, std::time::Instant)>>,
> = once_cell::sync::Lazy::new(|| parking_lot::Mutex::new(std::collections::HashMap::new()));
const MAX_LOGIN_FAILURES: u32 = 5;
const LOGIN_LOCKOUT_SECS: u64 = 60;
// #11: 限速表按"客户端任意提供的 username"建键。原先不设上限，攻击者可用随机
// 用户名把 HashMap 无限撑大（内存耗尽）。限制单 key 长度与表总量，超出时先清理
// 锁定期已过的条目，仍满则淘汰最旧的非受保护桶。
const MAX_USERNAME_LEN: usize = 64;
const MAX_RATE_BUCKETS: usize = 1024;

/// 登录失败滑窗限流：同时限制单来源 IP 与全局失败次数。
///
/// 与按 username 的锁定叠加：即使攻击者每次换随机 username（绕过用户名锁定），
/// 单 IP 超过 [`MAX_LOGIN_FAILS_PER_IP`] 或全局超过 [`MAX_LOGIN_FAILS_GLOBAL`]
/// 后，后续登录请求在进入 PBKDF2 之前即被 429 拒绝（同时避免无界 CPU 消耗）。
const LOGIN_FAIL_WINDOW: std::time::Duration = std::time::Duration::from_secs(60);
const MAX_LOGIN_FAILS_PER_IP: u32 = 10;
const MAX_LOGIN_FAILS_GLOBAL: u32 = 60;

#[derive(Default)]
struct LoginFailureWindows {
    per_ip: std::collections::HashMap<Option<std::net::IpAddr>, (u32, std::time::Instant)>,
    global: Option<(u32, std::time::Instant)>,
}

impl LoginFailureWindows {
    fn check(&self, ip: Option<std::net::IpAddr>) -> Result<(), ApiError> {
        let now = std::time::Instant::now();
        let retry_after = |started: &std::time::Instant| -> u64 {
            let elapsed = now.duration_since(*started).as_secs();
            LOGIN_FAIL_WINDOW.as_secs().saturating_sub(elapsed).max(1)
        };
        if let Some((count, started)) = &self.global {
            if now.duration_since(*started) < LOGIN_FAIL_WINDOW && *count >= MAX_LOGIN_FAILS_GLOBAL
            {
                return Err(ApiError::with_code(
                    codes::RATE_LIMITED,
                    format!(
                        "too many login failures, try again in {}s",
                        retry_after(started)
                    ),
                ));
            }
        }
        if let Some((count, started)) = self.per_ip.get(&ip) {
            if now.duration_since(*started) < LOGIN_FAIL_WINDOW && *count >= MAX_LOGIN_FAILS_PER_IP
            {
                return Err(ApiError::with_code(
                    codes::RATE_LIMITED,
                    format!(
                        "too many login failures from this client, try again in {}s",
                        retry_after(started)
                    ),
                ));
            }
        }
        Ok(())
    }

    fn record(&mut self, ip: Option<std::net::IpAddr>) {
        let now = std::time::Instant::now();
        match &mut self.global {
            Some((count, started)) if now.duration_since(*started) < LOGIN_FAIL_WINDOW => {
                *count = count.saturating_add(1);
            }
            slot => *slot = Some((1, now)),
        }
        if self.per_ip.len() > MAX_RATE_BUCKETS {
            self.per_ip
                .retain(|_, (_, started)| now.duration_since(*started) < LOGIN_FAIL_WINDOW);
        }
        let entry = self.per_ip.entry(ip).or_insert((0, now));
        if now.duration_since(entry.1) >= LOGIN_FAIL_WINDOW {
            *entry = (1, now);
        } else {
            entry.0 = entry.0.saturating_add(1);
        }
    }
}

static LOGIN_FAILURE_WINDOWS: once_cell::sync::Lazy<parking_lot::Mutex<LoginFailureWindows>> =
    once_cell::sync::Lazy::new(|| parking_lot::Mutex::new(LoginFailureWindows::default()));

fn check_login_rate_limit(username: &str, ip: Option<std::net::IpAddr>) -> Result<(), ApiError> {
    if username.len() > MAX_USERNAME_LEN {
        return Err(ApiError::bad_request("username too long"));
    }
    {
        let guard = LOGIN_FAILURES.lock();
        if let Some(&(count, first_at)) = guard.get(username) {
            if count >= MAX_LOGIN_FAILURES {
                let elapsed = first_at.elapsed().as_secs();
                if elapsed < LOGIN_LOCKOUT_SECS {
                    return Err(ApiError::with_code(
                        codes::RATE_LIMITED,
                        format!(
                            "too many login failures, try again in {}s",
                            LOGIN_LOCKOUT_SECS - elapsed
                        ),
                    ));
                }
            }
        }
    }
    LOGIN_FAILURE_WINDOWS.lock().check(ip)
}

/// 为当前用户名腾出计数桶：表满时先清过期，仍满则淘汰最旧的非受保护桶。
///
/// 旧实现表满后直接 `return` 丢弃本次失败记录：攻击者用随机用户名把 1024 个桶
/// 填满后，目标用户名（如 admin）的失败永远不会被计数，5 次锁定可被完全绕过。
/// 进一步：表满时按最旧淘汰会允许攻击者继续用随机名把已累计失败次数的配置账号
/// 桶挤掉从而重置锁定——因此 `protected`（当前配置账号）永不参与淘汰。
fn make_room_for_failure(
    guard: &mut std::collections::HashMap<String, (u32, std::time::Instant)>,
    username: &str,
    protected: &str,
) {
    if guard.len() < MAX_RATE_BUCKETS || guard.contains_key(username) {
        return;
    }
    guard.retain(|_, (_, first_at)| first_at.elapsed().as_secs() < LOGIN_LOCKOUT_SECS);
    if guard.len() < MAX_RATE_BUCKETS {
        return;
    }
    if let Some(oldest_key) = guard
        .iter()
        .filter(|(k, _)| k.as_str() != username && k.as_str() != protected)
        .min_by_key(|(_, (_, first_at))| *first_at)
        .map(|(k, _)| k.clone())
    {
        guard.remove(&oldest_key);
    }
}

fn record_login_failure(username: &str, protected: &str, ip: Option<std::net::IpAddr>) {
    if username.len() > MAX_USERNAME_LEN {
        LOGIN_FAILURE_WINDOWS.lock().record(ip);
        return;
    }
    {
        let mut guard = LOGIN_FAILURES.lock();
        // #11: 有界内存优先，但不能丢弃当前用户名的失败计数——否则表满即绕过锁定。
        make_room_for_failure(&mut guard, username, protected);
        let entry = guard
            .entry(username.to_string())
            .or_insert((0, std::time::Instant::now()));
        if entry.0 == 0 {
            entry.1 = std::time::Instant::now();
        }
        entry.0 = entry.0.saturating_add(1);
        // 锁定期满后自动重置
        if entry.0 > MAX_LOGIN_FAILURES && entry.1.elapsed().as_secs() > LOGIN_LOCKOUT_SECS {
            guard.remove(username);
        }
    }
    LOGIN_FAILURE_WINDOWS.lock().record(ip);
}

fn clear_login_failures(username: &str) {
    LOGIN_FAILURES.lock().remove(username);
}

/// POST /api/auth/password — 修改密码（需鉴权：主 token 或 Cookie 会话，仅 admin 角色）
///
/// 主账号改密：校验旧密码 → 轮换 `api_token` → 写入新 `password_hash` → 清空全部旧会话。
/// 主 token 客户端返回新 token；Cookie 会话客户端为其重签新会话 Cookie。
/// 多用户成员改密（仅 admin 角色成员）：更新 `web.users[].password_hash`，清空旧会话并重签。
pub(crate) async fn change_password(
    State(state): State<Arc<AppState>>,
    Extension(auth_ctx): Extension<AuthContext>,
    headers: HeaderMap,
    peer: Option<axum::extract::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
    Json(req): Json<ChangePasswordRequest>,
) -> Result<Response, ApiError> {
    use gateway_core::config::{UserRole, WebUser};
    // Bug 140: 密码长度双侧校验——下限 6，上限 64。
    if req.new_password.len() < 6 {
        return Err(ApiError::bad_request("password too short (min 6 chars)"));
    }
    if req.new_password.len() > 64 {
        return Err(ApiError::bad_request("password too long (max 64 chars)"));
    }

    let primary_username = {
        let cfg = state.config.load_full();
        cfg.web
            .as_ref()
            .map(|w| w.username.clone())
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| "admin".to_string())
    };
    let session_username = match &auth_ctx {
        AuthContext::PrimaryToken => primary_username.clone(),
        AuthContext::Session { username, .. } => username.clone(),
    };
    let is_primary_account = session_username == primary_username;
    let api_token = crate::web::middleware::api_token(&state);

    // D2/R3: 统一配置写事务（加锁 → 快照克隆 → 校验修改 → commit 落盘热应用）
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    // #11: 服务端校验当前密码。此前仅由前端"再登录一次"在客户端代偿，服务端只要
    // 拿到有效 token 就能直接改密——一旦 token 泄漏（无需知道原密码）攻击者即可永久
    // 接管账号。这里必须服务端验证 old_password。
    let (stored_hash, allow_default, member_role) = {
        let cfg = tx.new_cfg();
        let web = cfg
            .web
            .as_ref()
            .ok_or_else(|| ApiError::internal("web config not set"))?;
        if is_primary_account {
            (web.password_hash.clone(), web.allow_default_token, None)
        } else {
            let user = web
                .users
                .iter()
                .find(|u| u.username == session_username && u.enabled)
                .ok_or_else(|| ApiError::unauthorized("account no longer exists"))?;
            (user.password_hash.clone(), false, Some(user.role_id))
        }
    };
    let old_password = req.old_password.clone();
    let old_ok = tokio::task::spawn_blocking(move || {
        if stored_hash.is_empty() {
            // 仍是默认密码：仅在允许默认凭据时才认 admin
            allow_default && constant_time_eq(old_password.as_bytes(), b"admin")
        } else {
            gateway_core::crypto::verify_password(&old_password, &stored_hash)
        }
    })
    .await
    .map_err(|e| ApiError::internal(format!("password verification task failed: {e}")))?;
    if !old_ok {
        tracing::warn!("web password change rejected: current password mismatch");
        return Err(ApiError::unauthorized("current password incorrect"));
    }
    let new_password = req.new_password.clone();
    let new_hash =
        tokio::task::spawn_blocking(move || gateway_core::crypto::hash_password(&new_password))
            .await
            .map_err(|e| ApiError::internal(format!("password hash task failed: {e}")))?;

    let (new_token, new_role, member_after): (String, UserRole, Option<WebUser>) = {
        let cfg = tx.new_cfg();
        if is_primary_account {
            // #11: 主账号改密成功后轮换 api_token——旧 token 立即失效，避免长期静态凭证泄漏后
            // 仍可继续使用，使"改密"这个止损动作失去意义。
            let new_token = gateway_core::crypto::generate_api_token();
            let web = cfg
                .web
                .as_mut()
                .ok_or_else(|| ApiError::internal("web config not set"))?;
            web.password_hash = new_hash.clone();
            web.api_token = new_token.clone();
            (new_token, UserRole::Admin, None)
        } else {
            let role = member_role.unwrap_or(UserRole::Viewer);
            let web = cfg
                .web
                .as_mut()
                .ok_or_else(|| ApiError::internal("web config not set"))?;
            let user = web
                .users
                .iter_mut()
                .find(|u| u.username == session_username && u.enabled)
                .ok_or_else(|| ApiError::unauthorized("account no longer exists"))?;
            user.password_hash = new_hash.clone();
            (api_token.clone(), role, Some(user.clone()))
        }
    };
    tx.commit(&state).await?;
    // 改密后所有旧会话立即失效（含当前会话依据凭据代际变化自动失效）；随后按需重签。
    state.sessions.clear();
    // 改密属账号安全事件，必须留痕
    let (audit_detail, log_msg) = if is_primary_account {
        (
            "web password changed; api_token rotated; all sessions revoked",
            "web password changed; api_token rotated; sessions revoked",
        )
    } else {
        (
            "member password changed; all sessions revoked",
            "member password changed; sessions revoked",
        )
    };
    state
        .platform
        .audit
        .log("auth.password_change", "gateway", audit_detail, "api");
    tracing::info!("{log_msg}");
    let policy = session::current_policy(&state);
    let mut resp_headers = HeaderMap::new();
    let body = if auth_ctx.is_primary() {
        // 主 token 客户端：保持原契约返回轮换后的新 token
        serde_json::json!({"status":"ok","token": new_token})
    } else {
        // Cookie 会话客户端：重签当前会话，不向浏览器暴露长期主 token
        let generation = match member_after.as_ref() {
            Some(user) => session::user_generation(&api_token, user),
            None => session::credential_generation(&new_token, &new_hash),
        };
        let (sid, info) = state.sessions.create(
            &session_username,
            new_role,
            &generation,
            policy.idle,
            policy.abs,
        );
        let peer_ip = peer.map(|axum::extract::Extension(ci)| ci.0.ip());
        let secure = policy.cookie_secure(&headers, peer_ip);
        let max_age = policy.abs.as_secs();
        resp_headers.insert(
            header::SET_COOKIE,
            session::session_cookie_header(&sid, max_age, secure),
        );
        serde_json::json!({
            "status":"ok",
            "role": session::role_key(new_role),
            "csrf_token": info.csrf_token,
            "expires_in_secs": max_age,
        })
    };
    Ok((resp_headers, Json(body)).into_response())
}

/// 恒定时间比较，防止时序攻击
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

///
/// GET /api/auth/whoami — 校验当前凭证并返回用户身份
///
/// 用于前端路由守卫：页面启动/刷新后调用（自动携带 HttpOnly 会话 Cookie），
/// 成功则进入工作台，401 则显示登录层。
///
/// 走 require_auth 中间件（主 token 或 Cookie 会话；即使 allow_anon_read=true，
/// whoami 也强制鉴权，因为它的语义就是"我是谁"）。
///
/// 额外返回 `credential` / `scopes`：主 token → `primary`，Cookie 会话 → `session`；
/// 会话凭证还会返回 `csrf_token` 供后续写请求使用（只保存在 JS 内存，不落 localStorage）。
pub(crate) async fn whoami(
    State(state): State<Arc<AppState>>,
    Extension(auth_ctx): Extension<AuthContext>,
) -> Result<Json<WhoAmIResponse>, ApiError> {
    use gateway_core::config::UserRole;
    let (credential, role, csrf_token, session_username) = match &auth_ctx {
        AuthContext::PrimaryToken => ("primary".to_string(), UserRole::Admin, None, None),
        AuthContext::Session {
            username,
            role,
            csrf_token,
        } => (
            "session".to_string(),
            *role,
            Some(csrf_token.clone()),
            Some(username.clone()),
        ),
    };

    let cfg = state.config.load_full();
    let web = cfg.web.as_ref();
    let primary_username = web
        .map(|w| w.username.clone())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| "admin".to_string());
    let username = session_username.unwrap_or_else(|| primary_username.clone());
    let is_primary_account = role == UserRole::Admin && username == primary_username;
    Ok(Json(WhoAmIResponse {
        username,
        // 透出当前是否还在使用默认密码（主账号 hash 为空 = 仍是 admin/admin），
        // 前端可据此在登录后弹一次"请尽快修改密码"的提醒；成员账号恒为 false。
        using_default_password: is_primary_account
            && web.map(|w| w.password_hash.is_empty()).unwrap_or(true),
        security_warnings: web.map(|w| w.security_warnings()).unwrap_or_default(),
        credential,
        role: session::role_key(role).to_string(),
        scopes: session::scopes_for_role(role),
        csrf_token,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    fn full_buckets() -> HashMap<String, (u32, Instant)> {
        let now = Instant::now();
        let mut guard = HashMap::new();
        for i in 0..MAX_RATE_BUCKETS {
            // 让 u0 成为最旧条目，其余条目均未过期（仍在 60s 锁定窗口内）
            let at = if i == 0 {
                now - Duration::from_secs(5)
            } else {
                now
            };
            guard.insert(format!("u{i}"), (1u32, at));
        }
        guard
    }

    /// P0-1：失败计数表被随机用户名打满后，仍必须为新用户名（如 admin）腾出桶，
    /// 否则表满即绕过登录失败锁定。
    #[test]
    fn full_failure_table_evicts_oldest_for_new_username() {
        let mut guard = full_buckets();
        make_room_for_failure(&mut guard, "admin", "admin");
        assert_eq!(guard.len(), MAX_RATE_BUCKETS - 1);
        assert!(!guard.contains_key("u0"), "应淘汰最旧桶");
        assert!(!guard.contains_key("admin"), "新用户名尚未计数，只腾位置");
        // 后续 entry 插入可落库（模拟 record_login_failure 后续流程）
        let entry = guard
            .entry("admin".to_string())
            .or_insert((0, Instant::now()));
        entry.0 += 1;
        assert_eq!(guard.len(), MAX_RATE_BUCKETS);
        assert!(guard.contains_key("admin"));
    }

    /// 已存在的用户名不得被淘汰逻辑误删。
    #[test]
    fn existing_username_keeps_its_bucket_when_table_full() {
        let now = Instant::now();
        let mut guard = HashMap::new();
        guard.insert("admin".to_string(), (3u32, now - Duration::from_secs(5)));
        for i in 0..MAX_RATE_BUCKETS - 1 {
            guard.insert(format!("u{i}"), (1u32, now));
        }
        make_room_for_failure(&mut guard, "admin", "admin");
        assert_eq!(guard.len(), MAX_RATE_BUCKETS, "不得删除已有桶");
        assert_eq!(
            guard.get("admin").map(|(c, _)| *c),
            Some(3),
            "已有用户名的失败计数必须保留"
        );
    }

    /// P1：随机用户名灌满计数表时，配置账号（admin）的已有失败桶不得被淘汰，
    /// 否则攻击者可借此重置 admin 的 5 次失败锁定。
    #[test]
    fn full_failure_table_never_evicts_configured_account() {
        let now = Instant::now();
        let mut guard = HashMap::new();
        // admin 是最旧条目，但属于受保护账号
        guard.insert("admin".to_string(), (4u32, now - Duration::from_secs(30)));
        for i in 0..MAX_RATE_BUCKETS - 1 {
            guard.insert(format!("random{i}"), (1u32, now - Duration::from_secs(1)));
        }
        for i in 0..10 {
            let attacker = format!("attacker-{i}");
            make_room_for_failure(&mut guard, &attacker, "admin");
            let _ = guard.entry(attacker).or_insert((0, Instant::now()));
        }
        assert_eq!(
            guard.get("admin").map(|(c, _)| *c),
            Some(4),
            "配置账号的失败桶必须保留，锁定不得被随机用户名冲刷重置"
        );
        assert!(guard.len() <= MAX_RATE_BUCKETS, "计数表仍应有界");
    }

    /// P1：按来源 IP 与全局的失败滑窗必须挡住“轮换随机 username”绕过。
    #[test]
    fn login_failure_windows_block_ip_and_global_rotation() {
        use std::net::IpAddr;
        let mut w = LoginFailureWindows::default();
        let ip1: IpAddr = "10.0.0.1".parse().expect("ip");
        // 单 IP 连续失败达到上限后，该 IP 的后续尝试被拒绝
        for _ in 0..MAX_LOGIN_FAILS_PER_IP {
            assert!(w.check(Some(ip1)).is_ok());
            w.record(Some(ip1));
        }
        assert!(
            w.check(Some(ip1)).is_err(),
            "同一 IP 失败达上限后必须被限流（即使每次换 username）"
        );
        // 换 IP 可在全局预算内继续，直到全局上限
        let mut total = MAX_LOGIN_FAILS_PER_IP;
        for i in 2..=MAX_LOGIN_FAILS_GLOBAL + 10 {
            if total >= MAX_LOGIN_FAILS_GLOBAL {
                break;
            }
            let ip = IpAddr::from([10, 1, 0, i as u8]);
            assert!(w.check(Some(ip)).is_ok());
            w.record(Some(ip));
            total += 1;
        }
        assert_eq!(total, MAX_LOGIN_FAILS_GLOBAL, "全局预算应按配置次数耗尽");
        let fresh: IpAddr = "192.168.1.1".parse().expect("ip");
        assert!(
            w.check(Some(fresh)).is_err(),
            "全局失败达上限后新来源也必须被限流"
        );
    }
}
