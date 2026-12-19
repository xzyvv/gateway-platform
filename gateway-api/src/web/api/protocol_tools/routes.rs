//! 协议工具路由组
//!
//! 路由清单：按能力分组见下方各 `Router`（协议工具 handler 见 `handlers/`）
//!
//! 鉴权策略：
//! - GET 类：allow_anon_read=false 时要求 token
//! - POST/PUT/DELETE 类：始终要求 token
//!
//! 说明：所有协议工具（packet-capture / step-debug / slave-sim / protocol-scan /
//! packet-editor）均受统一鉴权保护，不挂额外授权/配额中间件。

use std::sync::Arc;

use axum::{
    middleware::{from_fn, from_fn_with_state},
    routing::{get, post, put},
    Router,
};

use super::{
    clear_packets, generate_register_suggestions, get_auto_detect_result, get_point_fields,
    get_protocol_diag, get_register_scan_result, get_simulator_status, list_packets, list_presets,
    list_protocols, list_sim_registers, read_iec104_ioas, scan_slaves, send_frame,
    start_auto_detect, start_register_scan, start_simulator, stop_auto_detect, stop_simulator,
    update_sim_register,
};
use crate::web::types::{require_auth, require_auth_if_anon_disabled, AppState};

/// 构建协议工具路由组
pub fn protocol_tools_routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    // ===== protocol-scan + protocol-convert（v2.0 全部免费）=====
    let protocol_scan_read = Router::new()
        // P0-5：参数探测改为 start→poll，这里查询探测结果
        .route(
            "/api/protocol-tools/auto-detect/run/:id",
            get(get_auto_detect_result),
        )
        .route(
            "/api/protocol-tools/register-scan/:id",
            get(get_register_scan_result),
        )
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let protocol_scan_write = Router::new()
        // P0-5：参数探测真实化（真实发帧验证当前配置下可达性），start→poll
        .route("/api/protocol-tools/auto-detect/run", post(start_auto_detect))
        .route(
            "/api/protocol-tools/auto-detect/run/:id/stop",
            post(stop_auto_detect),
        )
        .route(
            "/api/protocol-tools/register-scan",
            post(start_register_scan),
        )
        .route(
            "/api/protocol-tools/register-scan/:id/suggestions",
            post(generate_register_suggestions),
        )
        .route_layer(from_fn_with_state(state.clone(), require_auth));

    // ===== packet-capture（v2.0 全部免费）=====
    // P3-4：原 /packet-capture/buses 无调用方（前端总线列表统一走 useDebugTargets
    // → GET /api/config，抓包筛选值必须与帧记录口径同源），已删除
    let packet_capture_read = Router::new()
        .route(
            "/api/protocol-tools/packet-capture/packets",
            get(list_packets),
        )
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let packet_capture_write = Router::new()
        .route(
            "/api/protocol-tools/packet-capture/clear",
            post(clear_packets),
        )
        .route_layer(from_fn_with_state(state.clone(), require_auth));

    // ===== packet-editor（v2.0 全部免费）=====
    let packet_editor_read = Router::new()
        .route(
            "/api/protocol-tools/packet-editor/presets",
            get(list_presets),
        )
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let packet_editor_write = Router::new()
        .route("/api/protocol-tools/packet-editor/send", post(send_frame))
        .route_layer(from_fn_with_state(state.clone(), require_auth));

    // step-debug 后端已删除：前端单步调试（StepDebug.vue）改为每步直调
    // /api/protocol-tools/packet-editor/send 真实下发，执行日志存页面本地；
    // 原内存队列（static Mutex 全局态，多用户互相覆盖日志）无调用方。
    //
    // protocol-test（协议一致性测试）同理已删除：面向协议开发者的自测工具，
    // 12 项用例固定打 0xFFFF 非法地址，现场工程师无法处置其结论；
    // 需要验帧请用 packet-capture / packet-editor / 协议扫描。

    // ===== slave-sim（v2.0 全部免费）=====
    let slave_sim_read = Router::new()
        .route(
            "/api/protocol-tools/simulator/registers",
            get(list_sim_registers),
        )
        .route(
            "/api/protocol-tools/simulator/status",
            get(get_simulator_status),
        )
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    let slave_sim_write = Router::new()
        .route(
            "/api/protocol-tools/simulator/registers/:addr",
            put(update_sim_register),
        )
        .route("/api/protocol-tools/simulator/start", post(start_simulator))
        .route("/api/protocol-tools/simulator/stop", post(stop_simulator))
        .route("/api/protocol-tools/slave-scan", post(scan_slaves))
        .route_layer(from_fn_with_state(state.clone(), require_auth));

    // ===== iec104 按 IOA 直读（v2.0 全部免费）=====
    // 现场调试入口：点位配置表里没有该 IOA，也能直接读到该点的实时值。
    // POST（会向现场从站发总召唤）→ 始终要求 token。
    let iec104_ioa_read = Router::new()
        .route(
            "/api/protocol-tools/iec104/ioa-read",
            post(read_iec104_ioas),
        )
        .route_layer(from_fn_with_state(state.clone(), require_auth));

    // ===== 公开 tier 列表（core 即可，列已注册协议清单）=====
    // P1：协议诊断（s7comm SZL / bacnet Who-Is 等）此前无任何生产
    // 调用方，能力位 supports_diag 下发却没入口 —— 这里与协议清单同组暴露，同样免费。
    let public_read = Router::new()
        .route("/api/protocols", get(list_protocols))
        // 点位字段字典：数据类型 / 字节序 / 推荐单位的唯一来源，前端下拉据此填充
        .route("/api/point-fields", get(get_point_fields))
        .route("/api/protocols/:name/diag", get(get_protocol_diag))
        .route_layer(from_fn_with_state(
            state.clone(),
            require_auth_if_anon_disabled,
        ));

    Router::new()
        .merge(protocol_scan_read)
        .merge(protocol_scan_write)
        .merge(packet_capture_read)
        .merge(packet_capture_write)
        .merge(packet_editor_read)
        .merge(packet_editor_write)
        .merge(slave_sim_read)
        .merge(slave_sim_write)
        .merge(iec104_ioa_read)
        .merge(public_read)
        .route_layer(from_fn(crate::web::middleware::tag_protocol_tool))
}
