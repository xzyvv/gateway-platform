//! 设备域路由组：`/api/devices*` + `/api/templates`
//!
//! **`/api/devices*` 前缀的唯一注册点**。当前仅保留设备 CRUD（config 域）与模板路由；
//! 原 device_ops（分组/资产/健康）及派生只读接口（拓扑/影子/质量/退避/控制列表）已下线。
//!
//! 路由清单：
//! - GET    /api/devices                          -> list_devices（config）
//! - POST   /api/devices                          -> create_device（config）
//! - PUT    /api/devices/{id}                     -> update_device（config）
//! - DELETE /api/devices/{id}                     -> delete_device（config）
//! - GET    /api/devices/{id}/points              -> list_points（config）
//! - POST   /api/devices/{id}/points              -> create_point（config）
//! - GET    /api/templates                        -> list_templates
//! - POST   /api/templates                        -> save_template
//! - DELETE /api/templates/{name}                 -> delete_template

use std::sync::Arc;

use axum::{
    middleware::{from_fn, from_fn_with_state},
    routing::{delete, get, post, put},
    Router,
};

use super::{delete_template, list_templates, save_template};
use crate::web::api::{
    create_device, create_point, delete_device, list_devices, list_points, update_device,
};
use crate::web::types::{require_auth, require_auth_if_anon_disabled, AppState};

/// 构建设备域路由组
pub fn devices_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    // === 设备 CRUD（原 config 路由组，保留 ConfigEntry 分类标记）===
    let crud_read = Router::new()
        .route("/api/devices", get(list_devices))
        .route("/api/devices/:id/points", get(list_points))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ))
        .route_layer(from_fn(crate::web::middleware::tag_config_entry));

    let crud_write = Router::new()
        .route("/api/devices", post(create_device))
        .route("/api/devices/:id", put(update_device).delete(delete_device))
        .route("/api/devices/:id/points", post(create_point))
        .route_layer(from_fn_with_state(state.clone(), require_auth))
        .route_layer(from_fn(crate::web::middleware::tag_config_entry));

    // === 设备模板（本模块自有）===
    let template_read = Router::new()
        .route("/api/templates", get(list_templates))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let template_write = Router::new()
        .route("/api/templates", post(save_template))
        .route("/api/templates/:name", delete(delete_template))
        .route_layer(from_fn_with_state(state, require_auth));

    Router::new()
        .merge(crud_read)
        .merge(crud_write)
        .merge(template_read)
        .merge(template_write)
}
