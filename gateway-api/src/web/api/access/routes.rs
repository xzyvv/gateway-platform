//! 访问控制域路由：限流规则 / 访问日志
//!
//! 路由清单：
//! - GET    /api/access/rate-rules            -> list_rate_rules（读）
//! - POST   /api/access/rate-rules            -> create_rate_rule（写）
//! - PUT    /api/access/rate-rules/{id}       -> update_rate_rule（写）
//! - DELETE /api/access/rate-rules/:id        -> delete_rate_rule（写）
//! - GET    /api/access/rate-stats            -> rate_stats（读）
//! - GET    /api/access/rate-logs             -> rate_logs（读）
//!
//! 鉴权分层与 config 域一致：读走 require_auth_if_anon_disabled，写走 require_auth。
//! 写操作必须经主 token。

use std::sync::Arc;

use axum::{
    middleware::from_fn_with_state,
    routing::{get, post, put},
    Router,
};

use super::handlers::{
    create_rate_rule, delete_rate_rule, list_rate_rules, rate_logs, rate_stats, update_rate_rule,
};
use crate::web::types::{require_auth, require_auth_if_anon_disabled, AppState};

pub fn access_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let read = Router::new()
        .route("/api/access/rate-rules", get(list_rate_rules))
        .route("/api/access/rate-stats", get(rate_stats))
        .route("/api/access/rate-logs", get(rate_logs))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let write = Router::new()
        .route("/api/access/rate-rules", post(create_rate_rule))
        .route(
            "/api/access/rate-rules/:id",
            put(update_rate_rule).delete(delete_rate_rule),
        )
        .route_layer(from_fn_with_state(state.clone(), require_auth));

    Router::new().merge(read).merge(write)
}
