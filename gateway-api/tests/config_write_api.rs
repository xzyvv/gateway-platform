//! 配置写接口集成测试（决策清单 P1-4 补差集）
//!
//! 覆盖写端点：
//! - POST /api/config/reload      热重载（磁盘配置缺失 / 正常两条路径）

mod common;

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use gateway_core::config::GatewayConfig;
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

fn req(method: &str, uri: &str, body: Option<serde_json::Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {}", TOKEN));
    match body {
        Some(v) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(v.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    }
}

async fn json_body(resp: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null)
}

/// 兼容两种响应形态：裸 JSON（diff）与统一信封 `{code,data}`（reload / import）。
fn payload(v: serde_json::Value) -> serde_json::Value {
    if v.get("code").is_some() {
        v.get("data").cloned().unwrap_or(serde_json::Value::Null)
    } else {
        v
    }
}

fn current_config(state: &Arc<gateway_api::web::AppState>) -> GatewayConfig {
    state.config.load_full().as_ref().clone()
}

#[tokio::test]
async fn config_reload_returns_500_when_config_file_missing() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state.clone());

    // mock 状态未落盘 config.json，显式 reload 必须报错而不是静默生成默认配置
    // （临时目录里的同名文件可能由上一轮测试残留，先删除以保证「文件缺失」前提）
    let path = state.config.config_loader.path().to_path_buf();
    let _ = std::fs::remove_file(&path);
    assert!(!path.exists(), "前置条件：配置文件不存在");
    let resp = app
        .oneshot(req(
            "POST",
            "/api/config/reload",
            Some(serde_json::json!({ "config": {} })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let body = json_body(resp).await;
    assert!(
        body["message"]
            .as_str()
            .unwrap_or("")
            .contains("reload failed"),
        "应提示 reload failed，实际: {body}"
    );
}

#[tokio::test]
async fn config_reload_applies_saved_config_from_disk() {
    let state = common::mock_state::mock_app_state();
    let cfg = current_config(&state);
    state.config.config_loader.save(&cfg).expect("保存磁盘配置");

    let app = gateway_api::web::build_router(state.clone());
    let resp = app
        .oneshot(req(
            "POST",
            "/api/config/reload",
            Some(serde_json::json!({ "config": {} })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = payload(json_body(resp).await);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["applied"], serde_json::json!([]));
    assert_eq!(body["restart_required"], serde_json::json!([]));
}

/// 体检接口的模板存在性必须以服务端 TemplateManager 真实清单为准：
/// 请求体里的 templates 仅为旧前端兼容字段，不能伪造/漏传。
#[tokio::test]
async fn config_validate_uses_backend_template_manager_names() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state.clone());

    let mut cfg = current_config(&state);
    cfg.buses = serde_json::from_value(serde_json::json!([{
        "port_name": "bus0",
        "protocol": "modbus"
    }]))
    .unwrap();
    cfg.devices = Some(
        serde_json::from_value(serde_json::json!([{
            "id": "d1",
            "name": "dev1",
            "template": "ghost",
            "bus": "bus0",
            "protocol": "modbus",
            "address": "1"
        }]))
        .unwrap(),
    );

    // 即使请求体谎称 ghost 存在，后端仍应报 tpl_missing
    let resp = app
        .clone()
        .oneshot(req(
            "POST",
            "/api/config/validate",
            Some(serde_json::json!({
                "config": cfg,
                "templates": ["ghost"]
            })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = payload(json_body(resp).await);
    let issues = body["issues"].as_array().expect("issues array");
    assert!(
        issues
            .iter()
            .any(|i| i["code"] == "tpl_missing" && i["field"] == "devices[0].template"),
        "后端模板库没有 ghost，应报 tpl_missing: {issues:?}"
    );

    // 后端真实存在 t1：旧前端不传 templates 也不应误报 tpl_missing
    cfg.devices.as_mut().unwrap()[0].template = "t1".into();
    let resp = app
        .oneshot(req(
            "POST",
            "/api/config/validate",
            Some(serde_json::json!({ "config": cfg, "templates": [] })),
        ))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = payload(json_body(resp).await);
    let issues = body["issues"].as_array().expect("issues array");
    assert!(
        !issues.iter().any(|i| i["code"] == "tpl_missing"),
        "后端已有 t1，不应误报 tpl_missing: {issues:?}"
    );
}
