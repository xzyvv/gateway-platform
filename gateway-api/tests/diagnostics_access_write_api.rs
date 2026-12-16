//! 访问控制写接口集成测试
//!
//! 覆盖：DELETE /api/access/rate-rules/:id 与防自锁校验。

mod common;

use axum::body::Body;
use axum::http::{header, Request};
use serde_json::json;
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

async fn call(
    app: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<serde_json::Value>,
) -> serde_json::Value {
    let resp = app.clone().oneshot(req(method, uri, body)).await.unwrap();
    json_body(resp).await
}

#[tokio::test]
async fn rate_rule_delete_and_admin_cover_guard() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state.clone());

    // 覆盖 /api/access 的规则必须拒绝（否则误配后无法进入面板解除限流）
    let body = call(
        &app,
        "POST",
        "/api/access/rate-rules",
        Some(json!({
            "name": "自锁", "path": "/api/access/rate-rules", "method": "GET",
            "limitPerMinute": 10, "limitPerHour": 100
        })),
    )
    .await;
    assert_eq!(body["code"], 4000);
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("不能覆盖 /api/access"),
        "实际响应: {body}"
    );

    let body = call(
        &app,
        "POST",
        "/api/access/rate-rules",
        Some(json!({
            "name": "历史查询限流", "path": "/api/history", "method": "get",
            "limitPerMinute": 60, "limitPerHour": 1000, "burst": 10
        })),
    )
    .await;
    assert_eq!(body["code"], 0, "创建限流规则失败: {body}");
    let id = body["data"]["id"].as_str().unwrap().to_string();
    assert_eq!(body["data"]["method"], "GET", "method 应被归一化为大写");

    let body = call(
        &app,
        "DELETE",
        &format!("/api/access/rate-rules/{}", id),
        None,
    )
    .await;
    assert_eq!(body["code"], 0, "删除限流规则失败: {body}");
    assert_eq!(body["data"], json!(true));
    assert!(state.platform.rate_rules.list_rules().unwrap().is_empty());

    let body = call(
        &app,
        "DELETE",
        &format!("/api/access/rate-rules/{}", id),
        None,
    )
    .await;
    assert_eq!(body["code"], 4004);
    assert!(body["message"].as_str().unwrap().contains("不存在"));
}
