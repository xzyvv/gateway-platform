//! 认证路由组（登录 / 登出 / 身份校验 / 改密）
//!
//! 路由清单：
//! - POST /api/auth/login    -> login（公开，无需鉴权；签发 HttpOnly 会话 Cookie）
//! - POST /api/auth/logout   -> logout（公开，幂等；销毁会话并清 Cookie）
//! - GET  /api/auth/whoami   -> whoami（始终要求鉴权：主 token 或 Cookie 会话）
//! - POST /api/auth/password -> change_password（始终要求鉴权）
//!
//! 鉴权策略：login/logout 不挂中间件（logout 自带 Origin 校验）；
//! whoami/password 始终挂 `require_auth`（Cookie 会话写请求还需 CSRF Token）。

use std::sync::Arc;

use axum::{
    middleware::from_fn_with_state,
    routing::{get, post},
    Router,
};

use super::{change_password, login, logout, whoami};
use crate::web::types::{require_auth, AppState};

/// 构建认证路由组（公开登录/登出 + 受保护的 whoami/password）
pub fn auth_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let public = Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout));

    let protected = Router::new()
        .route("/api/auth/whoami", get(whoami))
        .route("/api/auth/password", post(change_password))
        .route_layer(from_fn_with_state(state, require_auth));

    Router::new().merge(public).merge(protected)
}
