//! 系统配置安全子集写接口与报警规则/事件查询集成测试。

mod common;

use axum::body::Body;
use axum::http::{header, Request};
use serde_json::{json, Value};
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

fn req(method: &str, uri: &str, body: Option<Value>) -> Request<Body> {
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

async fn call(app: &axum::Router, method: &str, uri: &str, body: Option<Value>) -> (u16, Value) {
    let resp = app.clone().oneshot(req(method, uri, body)).await.unwrap();
    let status = resp.status().as_u16();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

#[tokio::test]
async fn system_settings_validates_and_updates_subset() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state);

    // 空 patch 是 noop，并返回当前设置摘要
    let (status, body) = call(&app, "POST", "/api/system/settings", Some(json!({}))).await;
    assert_eq!(status, 200, "noop 应成功: {body}");
    assert_eq!(body["code"], 0);
    assert_eq!(body["data"]["status"], "noop");
    assert!(body["data"]["settings"]["ntp_server"].is_string());

    // 非法值逐项拒绝
    for bad in [
        json!({"log_level": "verbose"}),
        json!({"retention_days": 0}),
        json!({"raw_retention_days": 0}),
        json!({"aggregated_retention_days": 4000}),
        json!({"queue_max_aggregated_rows": 100000}),
        json!({"queue_max_aggregated_rows": 25000000}),
        json!({"ntp_sync_interval": 1}),
        json!({"ntp_server": "bad host"}),
        json!({"realtime_buffer": 1}),
    ] {
        let (status, body) = call(&app, "POST", "/api/system/settings", Some(bad)).await;
        assert_eq!(status, 400, "非法设置必须 400: {body}");
        assert_ne!(body["code"], 0);
    }

    // 合法子集更新
    let (status, body) = call(
        &app,
        "POST",
        "/api/system/settings",
        Some(json!({
            "log_level": "debug",
            "ntp_server": "127.0.0.1:1",
            "ntp_sync_interval": 60,
            "realtime_max_subscribers": 8
        })),
    )
    .await;
    assert_eq!(status, 200, "合法设置更新失败: {body}");
    assert_eq!(body["code"], 0);
    let updated = body["data"]["updated"].as_array().expect("updated array");
    assert!(updated.iter().any(|v| v == "log_level"));
    assert!(updated.iter().any(|v| v == "ntp_server"));
    assert_eq!(body["data"]["settings"]["realtime_max_subscribers"], 8);

    // 原始 / 聚合保留天数分离更新
    let (status, body) = call(
        &app,
        "POST",
        "/api/system/settings",
        Some(json!({
            "raw_retention_days": 10,
            "aggregated_retention_days": 60
        })),
    )
    .await;
    assert_eq!(status, 200, "分离保留天数更新失败: {body}");
    let updated = body["data"]["updated"].as_array().expect("updated array");
    assert!(updated.iter().any(|v| v == "raw_retention_days"));
    assert!(updated.iter().any(|v| v == "aggregated_retention_days"));
    assert_eq!(body["data"]["settings"]["raw_retention_days"], 10);
    assert_eq!(body["data"]["settings"]["aggregated_retention_days"], 60);

    // 聚合表行数上限可配置并在线生效
    let (status, body) = call(
        &app,
        "POST",
        "/api/system/settings",
        Some(json!({"queue_max_aggregated_rows": 8000000})),
    )
    .await;
    assert_eq!(status, 200, "聚合表行数上限更新失败: {body}");
    let updated = body["data"]["updated"].as_array().expect("updated array");
    assert!(updated.iter().any(|v| v == "queue_max_aggregated_rows"));
    assert_eq!(
        body["data"]["settings"]["queue_max_aggregated_rows"],
        8000000
    );

    // 旧客户端字段 retention_days 仍兼容：同时设置原始与聚合
    let (status, body) = call(
        &app,
        "POST",
        "/api/system/settings",
        Some(json!({"retention_days": 14})),
    )
    .await;
    assert_eq!(status, 200, "旧字段兼容更新失败: {body}");
    assert_eq!(body["data"]["settings"]["raw_retention_days"], 14);
    assert_eq!(body["data"]["settings"]["aggregated_retention_days"], 14);
}

#[tokio::test]
async fn alarm_rules_replace_and_query_endpoints() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state);

    // 查询事件/活动告警（即使无数据也应返回结构化响应）
    let (status, body) = call(&app, "GET", "/api/alarm-events?limit=10", None).await;
    assert_eq!(status, 200, "alarm-events 失败: {body}");
    assert_eq!(body["code"], 0);
    assert!(body["data"]["active"].is_array());

    let (status, body) = call(&app, "GET", "/api/alarm-events/active?limit=10", None).await;
    assert_eq!(status, 200, "active alarms 失败: {body}");
    assert_eq!(body["code"], 0);
    assert!(body["data"]["items"].is_array());

    // 非法规则（类型/阈值缺失）必须 400
    let (status, body) = call(
        &app,
        "PUT",
        "/api/alarm-rules",
        Some(json!({"rules": [{"id": "r1", "name": "bad", "cond": "gt"}]})),
    )
    .await;
    assert_eq!(status, 400, "非法报警规则必须 400: {body}");
    assert_ne!(body["code"], 0);

    // 空规则表替换成功
    let (status, body) = call(&app, "PUT", "/api/alarm-rules", Some(json!({"rules": []}))).await;
    assert_eq!(status, 200, "空规则表应保存成功: {body}");
    assert_eq!(body["code"], 0);
}
