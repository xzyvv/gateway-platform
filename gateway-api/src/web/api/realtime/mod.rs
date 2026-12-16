//! Web API 实时端点：WebSocket 实时数据、日志流

use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;

use crate::web::types::AppState;

const WS_PING_INTERVAL: Duration = Duration::from_secs(30);
const WS_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

mod handlers;
mod routes;

pub(crate) use handlers::*;
pub(crate) use routes::realtime_routes;
