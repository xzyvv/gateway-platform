//! 限速拒绝响应与访问日志入口。
//!
//! 从 `rate_limit.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
};

use crate::web::types::AppState;

use super::access_log::write_access_log;

/// 拒绝请求：累计 dropped 指标 + 写访问日志（limited=true）+ 429 响应。
pub(super) fn reject_request(
    state: &Arc<AppState>,
    method: &axum::http::Method,
    path: &str,
    key: Option<std::net::IpAddr>,
    started: std::time::Instant,
    source: &str,
) -> Response {
    state
        .rate_limiter
        .dropped_total
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    tracing::warn!(
        "rate limit exceeded: source={:?} rule={} ({} {})",
        key,
        source,
        method,
        path
    );
    log_access_limited(state, method, path, key, started);
    // RFC 6585 §4：429 附 Retry-After: 1（秒），固定窗口最坏等待一个窗口。
    // R5：429 也走统一信封，给稳定业务码 4290，避免前端只能靠 HTTP 状态猜。
    use crate::web::error_codes::RATE_LIMITED;
    let body = serde_json::json!({
        "code": RATE_LIMITED,
        "message": "too many requests",
        "error": "too many requests",
    });
    (
        StatusCode::TOO_MANY_REQUESTS,
        [(axum::http::header::RETRY_AFTER, "1")],
        axum::Json(body),
    )
        .into_response()
}

/// 记录访问日志（limited 由调用方场景决定）。同步 SQLite 写放到 blocking 池，
/// 不阻塞 tokio worker；写失败仅告警，绝不影响请求路径。
pub(super) fn log_access(
    state: &Arc<AppState>,
    method: &axum::http::Method,
    path: &str,
    key: Option<std::net::IpAddr>,
    started: std::time::Instant,
    status: u16,
) {
    let limited = status == StatusCode::TOO_MANY_REQUESTS;
    write_access_log(state, method, path, key, started, status, limited);
}

fn log_access_limited(
    state: &Arc<AppState>,
    method: &axum::http::Method,
    path: &str,
    key: Option<std::net::IpAddr>,
    started: std::time::Instant,
) {
    write_access_log(state, method, path, key, started, 429, true);
}
