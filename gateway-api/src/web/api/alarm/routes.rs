//! 报警规则 / 事件路由组
//!
//! 路由清单：
//! - GET    /api/alarm-rules       -> list_alarm_rules
//! - GET    /api/alarm-events      -> get_alarm_events
//! - GET    /api/alarm-events/active -> get_active_alarms（当前告警，概览专用）
//! - PUT    /api/alarm-rules       -> replace_alarm_rules（整表替换）
//! - POST   /api/alarm-rules       -> create_alarm_rule
//! - PUT    /api/alarm-rules/:id   -> update_alarm_rule
//! - DELETE /api/alarm-rules/:id   -> delete_alarm_rule

use std::sync::Arc;

use axum::{
    middleware::from_fn_with_state,
    routing::{get, put},
    Router,
};

use super::handlers::*;
use crate::web::types::{require_auth, require_auth_if_anon_disabled, AppState};

pub fn alarm_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let read_routes = Router::new()
        .route("/api/alarm-rules", get(list_alarm_rules))
        .route("/api/alarm-events", get(get_alarm_events))
        .route("/api/alarm-events/active", get(get_active_alarms))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let write_routes = Router::new()
        .route(
            "/api/alarm-rules",
            put(replace_alarm_rules).post(create_alarm_rule),
        )
        .route(
            "/api/alarm-rules/:id",
            put(update_alarm_rule).delete(delete_alarm_rule),
        )
        .route_layer(from_fn_with_state(state.clone(), require_auth));

    Router::new().merge(read_routes).merge(write_routes)
}
