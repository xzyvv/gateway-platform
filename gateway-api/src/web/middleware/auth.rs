//! 鉴权中间件：token 提取 / 恒定时间比对 / 主 token 鉴权 / Cookie 会话鉴权 /
//! CSRF 与 Origin 校验 / 匿名只读放行。

use std::sync::Arc;

use axum::{
    http::{header, HeaderMap},
    response::{IntoResponse, Response},
};

use crate::web::error::ApiError;
use crate::web::error_codes as codes;
use crate::web::session::{self, AuthContext, SessionInfo};
use crate::web::types::AppState;

/// 从请求头中提取 token：支持 `Authorization: Bearer <token>` 或 `X-API-Token: <token>`
pub(crate) fn extract_token_from_headers(headers: &axum::http::HeaderMap) -> Option<String> {
    if let Some(auth) = headers.get(header::AUTHORIZATION) {
        if let Ok(s) = auth.to_str() {
            if let Some(rest) = s.strip_prefix("Bearer ") {
                return Some(rest.trim().to_string());
            }
            if let Some(rest) = s.strip_prefix("bearer ") {
                return Some(rest.trim().to_string());
            }
        }
    }
    if let Some(t) = headers.get("x-api-token") {
        if let Ok(s) = t.to_str() {
            return Some(s.trim().to_string());
        }
    }
    None
}

/// 从 WebSocket Upgrade 协商的 `Sec-WebSocket-Protocol` 子协议中提取 token。
///
/// 浏览器原生 WebSocket 无法设置 `Authorization` 头，但可通过第二参数传入子协议。
/// 前端约定用形如 `bearer.<token>` 的子协议传 token；后端从握手头解析。
///
/// 仅识别 `bearer.` 前缀的子协议——其他子协议（`graphql-ws` / `soap` / `wamp` 等）
/// 一律忽略，避免误用公共子协议名造成 token 泄露。
///
/// 注意：子协议为客户端可声明的字符串，需做长度上限（防止异常大的子协议头）
/// 与字符集限制（避免 NUL / 控制字符污染日志）。
pub(crate) fn extract_token_from_ws_protocol(headers: &axum::http::HeaderMap) -> Option<String> {
    const MAX_PROTOCOL_LEN: usize = 512;
    const PREFIX: &str = "bearer.";
    let raw = headers.get("sec-websocket-protocol")?;
    let s = raw.to_str().ok()?;
    for proto in s.split(',') {
        let p = proto.trim();
        if p.len() > MAX_PROTOCOL_LEN {
            // 异常长的子协议直接拒，防 DoS / 日志膨胀
            continue;
        }
        // 字符集白名单：可见 ASCII 字母数字 + 常见 base64/url-safe 符号
        if !p.bytes().all(|b| b.is_ascii_graphic() || b == b' ') {
            continue;
        }
        if let Some(rest) = p.strip_prefix(PREFIX) {
            let token = rest.trim();
            if !token.is_empty() {
                return Some(token.to_string());
            }
        }
    }
    None
}

/// 从 WebSocket Upgrade 请求的 URL query string 中提取 `token=<value>`。
///
/// 仅在 `allow_anon_read=true` 时接受（query string 易落反代 access log，
/// 严格模式下应改用 `Sec-WebSocket-Protocol` 子协议传 token）。
/// token 长度上限 4 KB，字符集白名单（避免 NUL / 控制字符）。
///
/// 手写 percent-decode 以避免引入 `percent-encoding` 依赖（只识别
/// `%XX` hex 形式；`+` 视为字面量，因为 token 通常不含空格）。
pub(crate) fn extract_token_from_ws_query(uri: &axum::http::Uri) -> Option<String> {
    const MAX_TOKEN_LEN: usize = 4096;
    let q = uri.query()?;
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k != "token" {
            continue;
        }
        // 手写 percent-decode
        let bytes = v.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push((h * 16 + l) as u8);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        }
        let token = match String::from_utf8(out) {
            Ok(s) => s,
            Err(_) => continue,
        };
        if token.is_empty() || token.len() > MAX_TOKEN_LEN {
            continue;
        }
        if !token.bytes().all(|b| b.is_ascii_graphic() || b == b' ') {
            continue;
        }
        return Some(token);
    }
    None
}

pub(crate) fn token_matches(provided: &str, expected: &str) -> bool {
    // S8: 先做恒定时间按位比较，仅在末尾才比对长度，
    // 避免长度不等立即返回带来的长度侧信道（可枚举 token 长度）。
    let mut diff: u8 = 0;
    let mut pb = provided.bytes();
    let mut eb = expected.bytes();
    // 恒定时间比较：遍历到较长者结束，缺失字节视为 0（混入 diff），
    // 避免长度不等时提前返回导致的长度侧信道。
    loop {
        match (pb.next(), eb.next()) {
            (Some(a), Some(b)) => diff |= a ^ b,
            (Some(_), None) => diff |= 1,
            (None, Some(_)) => diff |= 1,
            (None, None) => break,
        }
    }
    diff == 0
}

/// 从 Cookie 提取并校验浏览器会话（sid + 过期时间 + 账号凭据代际 + 角色一致）。
pub(crate) fn session_from_cookie(
    state: &Arc<AppState>,
    headers: &HeaderMap,
) -> Option<SessionInfo> {
    let sid = session::session_cookie(headers)?;
    let cfg = state.config.load_full();
    let web = cfg.web.as_ref();
    let policy = session::SessionPolicy::from_web(web);
    let api_token = api_token(state);
    state
        .sessions
        .lookup(&sid, policy.idle, policy.abs, |info| {
            session::expected_generation_for(web, &api_token, &info.username, info.role)
        })
}

/// 从 `Sec-WebSocket-Protocol` 提取一次性 ticket 子协议 `gw-ticket.<ticket>`。
pub(crate) fn extract_ws_ticket_from_protocol(headers: &HeaderMap) -> Option<String> {
    const MAX_TICKET_LEN: usize = 256;
    let raw = headers.get("sec-websocket-protocol")?;
    let s = raw.to_str().ok()?;
    for proto in s.split(',') {
        let p = proto.trim();
        if p.len() > MAX_TICKET_LEN + session::WS_TICKET_PREFIX.len() {
            continue;
        }
        if !p.bytes().all(|b| b.is_ascii_graphic() || b == b' ') {
            continue;
        }
        if let Some(rest) = p.strip_prefix(session::WS_TICKET_PREFIX) {
            let ticket = rest.trim();
            if !ticket.is_empty() && ticket.len() <= MAX_TICKET_LEN {
                return Some(ticket.to_string());
            }
        }
    }
    None
}

/// 核销一次性 WebSocket ticket 并校验账号凭据代际（已禁用/改密/角色变化即失效）。
pub(crate) fn authenticate_ws_ticket(
    state: &Arc<AppState>,
    headers: &HeaderMap,
    ticket: &str,
) -> Result<(), ApiError> {
    // 先核销再校验 Origin/代际：ticket 一旦出示即作废（无论本次握手成败），防止重放。
    let info = state
        .sessions
        .redeem_ticket(ticket)
        .ok_or_else(|| ApiError::unauthorized("invalid or expired websocket ticket"))?;
    if headers.contains_key(header::ORIGIN)
        && !session::origin_matches_host(headers, &state.web.cors_origins)
    {
        return Err(ApiError::with_code(
            codes::ORIGIN_DENIED,
            "cross-origin websocket rejected",
        ));
    }
    let cfg = state.config.load_full();
    let web = cfg.web.as_ref();
    let api_token = api_token(state);
    match session::expected_generation_for(web, &api_token, &info.username, info.role) {
        Some(expected) if expected == info.generation => Ok(()),
        _ => Err(ApiError::unauthorized(
            "websocket ticket no longer valid (credentials changed)",
        )),
    }
}

/// 管理类路径（仅 admin 角色可访问）：
/// 审计日志、访问控制、系统配置、改密。
pub(crate) fn is_admin_only_path(path: &str) -> bool {
    let p = path.trim_end_matches('/');
    p == "/api/audit"
        || p.starts_with("/api/audit/")
        || p == "/api/access"
        || p.starts_with("/api/access/")
        || p == "/api/system"
        || p.starts_with("/api/system/")
        || p == "/api/auth/password"
}

/// 会话辅助路径（非业务写操作）：所有已认证角色可调用，仍受 CSRF/Origin 约束。
/// `/api/auth/ws-ticket` 只签发 60 秒一次性 WS 握手票据，viewer 只读看板/实时流同样需要。
fn is_session_helper_path(path: &str) -> bool {
    path.trim_end_matches('/') == "/api/auth/ws-ticket"
}

/// 会话角色授权：admin 全权；operator 拒绝管理类路径；viewer 只读（拒绝写方法与管理类路径）。
pub(crate) fn authorize_session(
    info: &SessionInfo,
    method: &axum::http::Method,
    path: &str,
) -> Result<(), ApiError> {
    use gateway_core::config::UserRole;
    match info.role {
        UserRole::Admin => Ok(()),
        UserRole::Operator => {
            if is_admin_only_path(path) {
                return Err(ApiError::with_code(
                    codes::FORBIDDEN,
                    "admin role required for this resource",
                ));
            }
            Ok(())
        }
        UserRole::Viewer => {
            if is_admin_only_path(path) {
                return Err(ApiError::with_code(
                    codes::FORBIDDEN,
                    "admin role required for this resource",
                ));
            }
            if session::is_unsafe_method(method) && !is_session_helper_path(path) {
                return Err(ApiError::with_code(
                    codes::FORBIDDEN,
                    "viewer role is read-only",
                ));
            }
            Ok(())
        }
    }
}

/// 从 Cookie 提取并校验会话，同时强制要求同源 `Origin`（Cookie 认证的 WebSocket 升级用，
/// 防跨站 WebSocket 劫持 CSWSH）。返回 `None` 表示无有效会话或 Origin 不合法。
pub(crate) fn ws_session_from_cookie(
    state: &Arc<AppState>,
    headers: &HeaderMap,
) -> Result<Option<SessionInfo>, ApiError> {
    let Some(info) = session_from_cookie(state, headers) else {
        return Ok(None);
    };
    // 浏览器发起 WebSocket 握手必带 Origin；缺失或跨站一律拒绝 Cookie 认证升级。
    let has_origin = headers.contains_key(header::ORIGIN);
    if !has_origin || !session::origin_matches_host(headers, &state.web.cors_origins) {
        return Err(ApiError::with_code(
            codes::ORIGIN_DENIED,
            "cross-origin websocket rejected",
        ));
    }
    Ok(Some(info))
}

pub(crate) async fn require_auth(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    mut req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let headers = req.headers();
    // 1) 主 token（Header）优先：非环境凭据，不受 CSRF/Origin 限制
    if let Some(token) = extract_token_from_headers(headers) {
        if token_matches(&token, &api_token(&state)) {
            req.extensions_mut().insert(AuthContext::PrimaryToken);
            return next.run(req).await;
        }
        return ApiError::unauthorized("invalid api token").into_response();
    }
    // 2) 浏览器 Cookie 会话：写请求必须带同源 Origin/Referer + X-CSRF-Token；
    //    并按会话角色做 RBAC 授权（admin / operator / viewer）。
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    if let Some(info) = session_from_cookie(&state, headers) {
        if session::is_unsafe_method(&method) {
            if !session::origin_matches_host(headers, &state.web.cors_origins) {
                return ApiError::with_code(
                    codes::ORIGIN_DENIED,
                    "origin not allowed for session-authenticated request",
                )
                .into_response();
            }
            let provided = headers
                .get(session::CSRF_HEADER)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if provided.is_empty() || !token_matches(provided, &info.csrf_token) {
                return ApiError::with_code(codes::CSRF_FAILED, "missing or invalid csrf token")
                    .into_response();
            }
        }
        if let Err(err) = authorize_session(&info, &method, &path) {
            return err.into_response();
        }
        req.extensions_mut().insert(AuthContext::Session {
            username: info.username,
            role: info.role,
            csrf_token: info.csrf_token,
        });
        return next.run(req).await;
    }
    ApiError::unauthorized(
        "missing api token (use Authorization: Bearer <token> or X-API-Token) or session cookie",
    )
    .into_response()
}

pub(crate) fn api_token(state: &Arc<AppState>) -> String {
    let cfg_token = state
        .config
        .load_full()
        .web
        .as_ref()
        .map(|w| w.api_token.clone())
        .unwrap_or_default();
    if cfg_token.is_empty() {
        // Bug fix: prepare_web_config 在 api_token 缺失时自动生成并只存入 AppState.web，
        // 运行时 config.web 里仍是空串，直接读会导致登录后所有鉴权接口 401。
        // 回退到启动时生成的 token；热重载若写入了新 token（非空）仍优先使用。
        state.web.api_token.clone()
    } else {
        cfg_token
    }
}

pub(crate) fn allow_anon_read(state: &Arc<AppState>) -> bool {
    state
        .config
        .load_full()
        .web
        .as_ref()
        .map(|w| w.allow_anon_read)
        // Bug T4: 原为 `unwrap_or(true)`（fail-open）——当配置缺少 `web` 节时只读接口
        // 会默认匿名可读，与 Bug 172 将 `WebConfig::allow_anon_read` 默认收敛为 false
        // 的方向相反。统一 fail-closed：无 `web` 配置一律要求 token。
        .unwrap_or(false)
}

/// 敏感读接口：即便 `allow_anon_read=true` 也必须携带 token。
///
/// `allow_anon_read` 的语义是「放行现场看板类的低敏只读数据」，不是「全量配置对外公开」。
/// 以下路径即使开启匿名读也必须鉴权，避免未登记客户端直接拉到凭据结构 / 审计记录 /
/// 现场总线报文：
/// - `/api/config*`：整份配置树（含 token、webhook 头、协议凭据，虽已脱敏但仍暴露拓扑）
/// - `/api/audit*`：审计日志（谁在什么时候改了什么，可被用于反查运维行为）
/// - `/api/access*`：访问限流规则 / 日志（凭据与访问行为）
/// - `/api/certificates*`：证书清单
/// - `/api/devices/health*`：设备健康度（可推断产线停机情况）
/// - `/api/north/status`：北向通道连接态与 server 存活列表（暴露现场拓扑）
/// - `/api/protocol-tools/packet-capture/packets`：现场总线原始报文（设备地址、
///   寄存器布局，以及可能的明文凭据帧）——与已脱敏却强制鉴权的 `/api/config`
///   相比，原先漏掉本项属保护口径自相矛盾
/// - `/api/point-tools/export`：完整点位表（含换算/告警/写入限值，与强制鉴权的
///   `/api/config` 属同源数据），匿名只读模式下同样必须鉴权
/// - `/api/point-trash*`：软删除点位回收站（含完整点位定义，与点位导出同源数据）
/// - `/api/history*`：历史采集数据查询与 CSV 批量导出（含工艺数据/点位值，
///   匿名只读模式下不得读取或批量导出）
/// - `/api/health*`：健康报告 / 磁盘健康史（含设备/总线/点位运行态与问题清单，
///   可推断现场拓扑与故障）
/// - `/api/diagnostics*`：诊断总览 / 统计 / 趋势 / 网关主机信息 / 运行日志
///   （可推断拓扑与主机资源，历史日志行可能含敏感串）
/// - `/api/metrics`：Prometheus 指标（含消费者/连接器与队列标签）
/// - `/api/watchdog*`：自愈事件与服务状态（可推断故障与拓扑）
fn is_sensitive_read_path(path: &str) -> bool {
    let p = path.trim_end_matches('/');
    p == "/api/config"
        || p.starts_with("/api/config/")
        || p.starts_with("/api/audit")
        || p.starts_with("/api/access")
        || p.starts_with("/api/certificates")
        || p == "/api/devices"
        || p.starts_with("/api/devices/")
        || p == "/api/templates"
        || p.starts_with("/api/templates/")
        || p.starts_with("/api/quality")
        || p == "/api/protocol-tools/simulator"
        || p.starts_with("/api/protocol-tools/simulator/")
        || p == "/api/protocol-tools/register-scan"
        || p.starts_with("/api/protocol-tools/register-scan/")
        || p == "/api/protocol-tools/auto-detect"
        || p.starts_with("/api/protocol-tools/auto-detect/")
        || p == "/api/point-tools/virtual"
        || p.starts_with("/api/point-tools/virtual/")
        || p == "/api/point-tools/offset"
        || p.starts_with("/api/point-tools/offset/")
        || p == "/api/point-tools/clone"
        || p.starts_with("/api/point-tools/clone/")
        || p == "/api/north/status"
        || p == "/api/point-tools/export"
        || p == "/api/point-trash"
        || p.starts_with("/api/point-trash/")
        || p == "/api/history"
        || p.starts_with("/api/history/")
        || p == "/api/protocol-tools/packet-capture/packets"
        || (p.starts_with("/api/protocols/") && p.ends_with("/diag"))
        || p == "/api/health"
        || p.starts_with("/api/health/")
        || p == "/api/diagnostics"
        || p.starts_with("/api/diagnostics/")
        || p == "/api/metrics"
        || p == "/api/watchdog"
        || p.starts_with("/api/watchdog/")
}

pub(crate) async fn require_auth_if_anon_disabled(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    mut req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path().to_string();
    // 匿名读模式下，敏感读接口仍强制鉴权（见 is_sensitive_read_path）
    let anonymous_ok = allow_anon_read(&state) && !is_sensitive_read_path(&path);
    let headers = req.headers();
    // 浏览器 WebSocket 一次性 ticket 子协议：存在 ticket 时仅按 ticket 鉴权
    // （无效/重放/过期直接 401/403，不回退 Header token 或 Cookie，防降级绕过）；
    // 且 ticket 只对 WebSocket Upgrade 请求有效，不可用于普通 HTTP 读接口。
    if let Some(ticket) = extract_ws_ticket_from_protocol(headers) {
        let is_upgrade = headers
            .get(header::UPGRADE)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.eq_ignore_ascii_case("websocket"))
            .unwrap_or(false);
        if !is_upgrade {
            return ApiError::unauthorized("websocket ticket is only valid for websocket upgrade")
                .into_response();
        }
        if let Err(err) = authenticate_ws_ticket(&state, headers, &ticket) {
            return err.into_response();
        }
        return next.run(req).await;
    }
    // 浏览器 WebSocket 握手无法携带 Authorization 头，token 约定走
    // `bearer.<token>` Sec-WebSocket-Protocol 子协议；此处必须同样识别，
    // 否则 /api/realtime 等 WS 接口会在中间件层被 401，handler 内的
    // 子协议校验永远执行不到。
    let provided =
        extract_token_from_headers(headers).or_else(|| extract_token_from_ws_protocol(headers));
    if let Some(token) = provided {
        if token_matches(&token, &api_token(&state)) {
            return next.run(req).await;
        }
        // 匿名读模式下坏的 token 不阻断看板（与旧行为一致）；严格模式直接拒
        if anonymous_ok {
            return next.run(req).await;
        }
        return ApiError::unauthorized("invalid api token").into_response();
    }
    // 浏览器 Cookie 会话：校验会话有效性与角色权限（viewer/operator 读管理类路径仍拒绝）
    if let Some(info) = session_from_cookie(&state, headers) {
        let method = req.method().clone();
        if let Err(err) = authorize_session(&info, &method, &path) {
            return err.into_response();
        }
        req.extensions_mut().insert(AuthContext::Session {
            username: info.username,
            role: info.role,
            csrf_token: info.csrf_token,
        });
        return next.run(req).await;
    }
    if anonymous_ok {
        return next.run(req).await;
    }
    ApiError::unauthorized(
        "authentication required; provide Authorization: Bearer <token> or X-API-Token",
    )
    .into_response()
}

#[cfg(test)]
mod tests;
