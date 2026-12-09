//! 配置域路由组：`/api/config*` + `/api/buses/*`
//!
//! **这两个前缀的唯一注册点**。设备/点位的 CRUD 路由已迁到
//! `web/api/devices/routes.rs` 与 `web/api/points/routes.rs`（同一前缀必须只有一个
//! 注册点，否则改端点要在多个文件里翻）。handler 仍在 `config` 子域内，路由与实现
//! 分居两处是有意为之：本文件是**按 URL 前缀**组织的入口层。
//!
//! 路由清单：
//! - POST   /api/config/reload           -> reload_config
//! - POST   /api/config/validate         -> validate_config_report（只校验不落盘）
//! - GET    /api/config                  -> get_config（原 `system` 路由组）
//! - POST   /api/config                  -> post_config（原 `system` 路由组）
//! - POST   /api/config/diff             -> config_diff
//! - GET    /api/buses/paused            -> list_paused_buses（E1）
//! - POST   /api/buses/{name}/pause      -> pause_bus_collect（E1，幂等）
//! - POST   /api/buses/{name}/resume     -> resume_bus_collect（E1，幂等）
//!
//! 分类标记刻意**不一致**，这是既有行为不是疏漏：
//! - `/api/config/{reload,validate}` 打 `ConfigManagement`；
//! - `/api/config`、`/api/config/diff` 来自 `system` 路由组，
//!   历史上没有分类标记，迁移时保持无标记，指标/审计口径才可跨版本比对；
//! - `/api/buses/*` 打 `ConfigEntry`（总线暂停/恢复属配置入口的调试动作）。
//!
//! F1: 按 配置入口(CRUD) vs 配置管理(reload) 拆路由 + 中间件

use std::sync::Arc;

use axum::{
    middleware::{from_fn, from_fn_with_state},
    routing::{get, post},
    Router,
};

use super::{
    list_paused_buses, pause_bus_collect, reload_config, resume_bus_collect,
    validate_config_report,
};
use crate::web::api::{config_diff, get_config, post_config};
use crate::web::types::{require_auth, require_auth_if_anon_disabled, AppState};

/// F1: Config entry (buses) + config management (reload) routes
pub fn config_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    // === Config entry：总线暂停/恢复（调试需独占总线）===
    let entry_read = Router::new()
        .route("/api/buses/paused", get(list_paused_buses))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ))
        .route_layer(from_fn(crate::web::middleware::tag_config_entry));

    let entry_write = Router::new()
        // E1：暂停/恢复幂等，可反复调用
        .route("/api/buses/:name/pause", post(pause_bus_collect))
        .route("/api/buses/:name/resume", post(resume_bus_collect))
        .route_layer(from_fn_with_state(state.clone(), require_auth))
        .route_layer(from_fn(crate::web::middleware::tag_config_entry));

    // === Config management: reload（始终要求 token）===
    let mgmt = Router::new()
        .route("/api/config/reload", post(reload_config))
        // P4：只校验不落盘（前端校验规则唯一来源）
        .route("/api/config/validate", post(validate_config_report))
        .route_layer(from_fn_with_state(state.clone(), require_auth))
        .route_layer(from_fn(crate::web::middleware::tag_config_management));

    // === 整份配置读取/写入（原 `system` 路由组，无分类标记）===
    let sys_read = Router::new()
        .route("/api/config", get(get_config))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let sys_write = Router::new()
        .route("/api/config", post(post_config))
        .route("/api/config/diff", post(config_diff))
        .route_layer(from_fn_with_state(state, require_auth));

    Router::new()
        .merge(entry_read)
        .merge(entry_write)
        .merge(mgmt)
        .merge(sys_read)
        .merge(sys_write)
}
