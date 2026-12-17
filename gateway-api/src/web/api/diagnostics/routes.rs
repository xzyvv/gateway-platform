//! 诊断运维路由组
//!
//! 路由清单（共 7 条，全部 GET）：
//! - GET  /api/diagnostics/bus-load              -> list_bus_loads
//! - GET  /api/diagnostics/stats                  -> get_stats_report
//! - GET  /api/diagnostics/trend                  -> get_collect_trend
//! - GET  /api/diagnostics/gateway                -> get_gateway_diag
//! - GET  /api/diagnostics/logs/archives          -> list_log_archives
//! - GET  /api/diagnostics/logs/download          -> download_logs
//! - GET  /api/diagnostics/logs                   -> diagnostics_logs_ws（原 `realtime` 路由组）
//!
//! 抓包不再提供诊断侧入口：`/api/protocol-tools/packet-capture/*` 是唯一实现。
//!
//! 鉴权策略：GET 类在 `allow_anon_read=false` 时要求 token；诊断/性能监控功能不挂额外授权/配额中间件。

use std::sync::Arc;

use axum::{
    middleware::{from_fn, from_fn_with_state},
    routing::get,
    Router,
};

use super::{
    download_logs, get_collect_trend, get_gateway_diag, get_stats_report, list_bus_loads,
    list_log_archives,
};
// 日志流 handler 原属 `realtime` 子域，经 `web::api` 扁平重导出取用。
use crate::web::api::diagnostics_logs_ws;
use crate::web::types::{require_auth_if_anon_disabled, AppState};

/// 构建诊断运维路由组
pub fn diagnostics_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    // ===== 诊断/性能监控（v2.0 全部免费）=====
    let perf_read = Router::new()
        .route("/api/diagnostics/bus-load", get(list_bus_loads))
        .route("/api/diagnostics/stats", get(get_stats_report))
        .route("/api/diagnostics/trend", get(get_collect_trend))
        .route("/api/diagnostics/logs/download", get(download_logs))
        .route("/api/diagnostics/logs/archives", get(list_log_archives))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    // ===== gateway 总览（运维基线，core 即可）=====
    let gateway_read = Router::new()
        .route("/api/diagnostics/gateway", get(get_gateway_diag))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    // ===== 日志流（原  路由组）=====
    let log_stream = Router::new()
        .route("/api/diagnostics/logs", get(diagnostics_logs_ws))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    Router::new()
        .merge(perf_read)
        .merge(gateway_read)
        .route_layer(from_fn(crate::web::middleware::tag_diagnostic))
        // 这条必须在  **之后** merge：它历史上就不带诊断分类标记，
        // 顺手补上会让指标/审计的分类统计在今昔之间断开。
        .merge(log_stream)
}
