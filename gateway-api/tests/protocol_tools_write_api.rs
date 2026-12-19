//! 协议工具写接口集成测试（决策清单 P1-4 补差集）
//!
//! 覆盖 `docs/api-surface.md` 中协议工具写端点：
//! - 抓包：POST /api/protocol-tools/packet-capture/clear
//! - 报文编辑器：POST /api/protocol-tools/packet-editor/send
//! - 自动探测：POST /api/protocol-tools/auto-detect/run/:id/stop
//! - 寄存器扫描：POST .../:id/suggestions（坏扫描 id → 404）
//! - 从站模拟器：POST start / stop、PUT /simulator/registers/:addr
//! - IEC104 按 IOA 直读：POST /api/protocol-tools/iec104/ioa-read

mod common;

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use gateway_core::config::GatewayConfig;
use serde_json::{json, Value};
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

fn req(method: &str, uri: &str, body: Option<Value>) -> Request<Body> {
    req_as(TOKEN, method, uri, body)
}

fn req_as(token: &str, method: &str, uri: &str, body: Option<Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {}", token));
    match body {
        Some(v) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    }
}

async fn json_body(resp: axum::response::Response) -> Value {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

async fn call(app: &axum::Router, method: &str, uri: &str, body: Option<Value>) -> Value {
    call_as(app, TOKEN, method, uri, body).await
}

async fn call_as(
    app: &axum::Router,
    token: &str,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> Value {
    let resp = app
        .clone()
        .oneshot(req_as(token, method, uri, body))
        .await
        .unwrap();
    json_body(resp).await
}

fn current_config(state: &Arc<gateway_api::web::AppState>) -> GatewayConfig {
    state.config.load_full().as_ref().clone()
}

/// 夹具：bus0（modbus），用于报文下发/寄存器扫描等需要真实总线的分支。
async fn app_with_bus() -> (Arc<gateway_api::web::AppState>, axum::Router) {
    let state = common::mock_state::mock_app_state();
    let mut v = serde_json::to_value(current_config(&state)).unwrap();
    v["buses"] = json!([{ "port_name": "bus0", "protocol": "modbus" }]);
    let cfg: GatewayConfig = serde_json::from_value(v).expect("夹具配置应可反序列化");
    state.config.config_loader.save(&cfg).expect("写入夹具配置");

    let app = gateway_api::web::build_router(state.clone());
    let body = call(
        &app,
        "POST",
        "/api/config/reload",
        Some(json!({ "config": {} })),
    )
    .await;
    assert_eq!(body["code"], 0, "夹具配置 reload 失败: {body}");
    (state, app)
}

#[tokio::test]
async fn packet_editor_send_reports_bus_and_frame_errors() {
    let (_state, app) = app_with_bus().await;

    // 缺 bus → 4001，明确要求指定总线
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/packet-editor/send",
        Some(json!({ "hex": "01030000000101" })),
    )
    .await;
    assert_eq!(body["code"], 4001);
    assert!(body["message"]
        .as_str()
        .unwrap()
        .contains("缺少必填参数 bus"));

    // 非法 hex → 4000（参数校验先于总线准入）
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/packet-editor/send",
        Some(json!({ "hex": "zz", "bus": "bus0" })),
    )
    .await;
    assert_eq!(body["code"], 4000);

    // 总线不存在 → 4004
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/packet-editor/send",
        Some(json!({ "hex": "010300000001", "bus": "ghost-bus" })),
    )
    .await;
    assert_eq!(body["code"], 4004);

    // 配置内总线但端口不可用（mock 无串口/网口）→ 4503，HTTP 200 且带现场指引
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/packet-editor/send",
        Some(json!({ "hex": "010300000001", "bus": "bus0", "timeout_ms": 200 })),
    )
    .await;
    assert_eq!(body["code"], 4503, "body={body}");
    assert!(!body["message"].as_str().unwrap().is_empty());
}

#[tokio::test]
async fn packet_capture_clear_is_idempotent() {
    let (_state, app) = app_with_bus().await;
    for _ in 0..2 {
        let body = call(
            &app,
            "POST",
            "/api/protocol-tools/packet-capture/clear",
            None,
        )
        .await;
        assert_eq!(body["code"], 0, "清空抓包失败: {body}");
    }
}

#[tokio::test]
async fn register_scan_suggestions_guard() {
    let (_state, app) = app_with_bus().await;

    // 总线端口不可用 → 扫描拒绝启动（4503），不得登记一个永远「运行中」的空任务
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/register-scan",
        Some(json!({
            "bus": "bus0",
            "slave_id": 1,
            "reg_type": "holding",
            "start_addr": 40001,
            "end_addr": 40003,
            "timeout_ms": 50,
            "interval_ms": 20
        })),
    )
    .await;
    assert_eq!(body["code"], 4503, "body={body}");
    assert!(body["message"].as_str().unwrap().contains("不可用"));

    // 未登记的扫描 → 生成建议必须 404，而不是返回一份编造的空建议
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/register-scan/scan_ghost/suggestions",
        None,
    )
    .await;
    assert_eq!(body["code"], 4004);
    assert!(body["message"].as_str().unwrap().contains("scan not found"));
}

#[tokio::test]
async fn auto_detect_stop_is_idempotent() {
    let (_state, app) = app_with_bus().await;
    for _ in 0..2 {
        let body = call(
            &app,
            "POST",
            "/api/protocol-tools/auto-detect/run/detect_it1/stop",
            None,
        )
        .await;
        assert_eq!(body["code"], 0, "停止探测失败: {body}");
    }
}

#[tokio::test]
async fn simulator_start_update_register_stop() {
    let (_state, app) = app_with_bus().await;

    // port=0 让系统分配端口，避免与现场 1502 冲突
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/simulator/start",
        Some(json!({ "slave_id": 1, "port": 0 })),
    )
    .await;
    assert_eq!(body["code"], 0, "启动从站模拟器失败: {body}");

    // 重复启动 → 4000，提示先停止
    let body = call(
        &app,
        "POST",
        "/api/protocol-tools/simulator/start",
        Some(json!({ "slave_id": 1, "port": 0 })),
    )
    .await;
    assert_eq!(body["code"], 4000);
    assert!(body["message"].as_str().unwrap().contains("已在运行"));

    // 更新已存在的寄存器
    let body = call(
        &app,
        "PUT",
        "/api/protocol-tools/simulator/registers/0",
        Some(json!({ "value": 42 })),
    )
    .await;
    assert_eq!(body["code"], 0, "更新模拟寄存器失败: {body}");

    // 不存在的寄存器 → 4004
    let body = call(
        &app,
        "PUT",
        "/api/protocol-tools/simulator/registers/9999",
        Some(json!({ "value": 1 })),
    )
    .await;
    assert_eq!(body["code"], 4004);

    let body = call(&app, "POST", "/api/protocol-tools/simulator/stop", None).await;
    assert_eq!(body["code"], 0, "停止从站模拟器失败: {body}");
}

/// DD-57：`POST /api/protocol-tools/iec104/ioa-read` 此前是全量端点里唯一
/// 没有测试覆盖的写端点。这里覆盖**不需要真实 IEC104 从站**的四个分支
/// （缺 bus / ioas 为空 / 总线不存在 / 协议不匹配）——全部在触碰网络之前
/// 就返回，断言 HTTP 状态码与机器可读的 `error` 分类。
#[tokio::test]
async fn iec104_ioa_read_validates_request_before_touching_the_wire() {
    let (_state, app) = app_with_bus().await;

    // 1) 缺 bus → 400 / missing_bus
    let resp = app
        .clone()
        .oneshot(req(
            "POST",
            "/api/protocol-tools/iec104/ioa-read",
            Some(json!({ "ioas": [100] })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let body = json_body(resp).await;
    assert_eq!(body["error"], "missing_bus");
    assert!(body["message"].as_str().unwrap().contains("bus"));

    // 2) ioas 为空 → 400（参数校验，消息为现场可读中文）
    let resp = app
        .clone()
        .oneshot(req(
            "POST",
            "/api/protocol-tools/iec104/ioa-read",
            Some(json!({ "bus": "bus0", "ioas": [] })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let body = json_body(resp).await;
    assert!(body["message"].as_str().unwrap().contains("ioas 不能为空"));

    // 3) 总线不在配置中 → 404 / bus_not_found
    let resp = app
        .clone()
        .oneshot(req(
            "POST",
            "/api/protocol-tools/iec104/ioa-read",
            Some(json!({ "bus": "no_such_bus", "ioas": [100] })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    let body = json_body(resp).await;
    assert_eq!(body["error"], "bus_not_found");

    // 4) 总线协议不是 iec104 → 400 / unsupported_protocol（夹具 bus0 是 modbus）
    let resp = app
        .clone()
        .oneshot(req(
            "POST",
            "/api/protocol-tools/iec104/ioa-read",
            Some(json!({ "bus": "bus0", "ioas": [100] })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let body = json_body(resp).await;
    assert_eq!(body["error"], "unsupported_protocol");
}
