//! Web 登录端点：用户名/密码校验 -> 返回 API Token

use crate::web::types::{ApiError, AppState};
use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Deserialize)]
pub(crate) struct LoginRequest {
    pub(crate) username: String,
    pub(crate) password: String,
}

#[derive(Serialize)]
pub(crate) struct LoginResponse {
    /// 登录用户名
    pub(crate) username: String,
    /// 登录账号角色（admin / operator / viewer），服务端逐请求强制授权
    pub(crate) role: String,
    /// 当前会话的 CSRF Token（Cookie 会话写请求需通过 `X-CSRF-Token` 回传）
    pub(crate) csrf_token: String,
    /// 是否仍在使用默认凭据（admin/admin）
    pub(crate) using_default_password: bool,
    /// 会话有效期（秒）
    pub(crate) expires_in_secs: u64,
}

/// POST /api/auth/ws-ticket 响应：60 秒一次性 WebSocket 握手 ticket。
#[derive(Serialize)]
pub(crate) struct WsTicketResponse {
    pub(crate) ticket: String,
    pub(crate) expires_in_secs: u64,
}

#[derive(Deserialize)]
pub(crate) struct ChangePasswordRequest {
    /// #11: 当前密码——服务端据此二次校验（此前仅前端"再登录一次"代偿，服务端无这道关）。
    pub(crate) old_password: String,
    pub(crate) new_password: String,
}

mod handlers;
mod routes;

pub(crate) use handlers::*;
pub(crate) use routes::auth_routes;

#[derive(Serialize)]
pub(crate) struct WhoAmIResponse {
    pub(crate) username: String,
    pub(crate) using_default_password: bool,
    /// 当前配置的安全风险项（默认凭据 / 匿名只读 / 开放 CORS / 全网卡监听）
    /// 前端登录后据此提示一次；空数组表示无风险项
    pub(crate) security_warnings: Vec<String>,
    /// 调用者凭证类型：`primary` = 主 api_token（流量/自动化）；
    /// `session` = 浏览器 HttpOnly 会话。前端据此决定管理类入口的显隐，
    /// 取代原先「前端恒为 admin」。
    pub(crate) credential: String,
    /// 当前角色（admin / operator / viewer）；主 token 恒为 admin
    pub(crate) role: String,
    /// 角色对应的权限范围：admin=`["*"]`、operator=`["read","operate"]`、viewer=`["read"]`
    pub(crate) scopes: Vec<String>,
    /// 仅 Cookie 会话返回：该会话的 CSRF Token（刷新后由 whoami 重新获取，保存在内存中）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) csrf_token: Option<String>,
}
