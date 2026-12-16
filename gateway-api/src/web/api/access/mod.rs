//! 访问控制域：API 限流规则、访问日志
//!
//! - `handlers`：HTTP handler（校验 + 审计 + 调 store）
//! - `routes`：路由装配（读/写鉴权分层）

mod handlers;
mod routes;

pub(crate) use routes::access_routes;
