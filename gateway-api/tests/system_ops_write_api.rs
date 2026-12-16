//! 系统运维写接口集成测试（决策清单 P1-4 收尾）
//!
//! 覆盖 `docs/api-surface.md` 中最后 5 个无测试写端点：
//! - POST /api/certificates/upload
//! - POST /api/certificates/renew
//! - POST /api/ntp/sync
//! - POST /api/watchdog/services/:name/restart
//! - POST /api/webhook/test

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

async fn json_body(resp: axum::response::Response) -> Value {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

async fn call(app: &axum::Router, method: &str, uri: &str, body: Option<Value>) -> Value {
    let resp = app.clone().oneshot(req(method, uri, body)).await.unwrap();
    json_body(resp).await
}

#[tokio::test]
async fn certificate_upload_then_renew_replaces_pair() {
    let state = common::mock_state::mock_app_state();
    // 证书路径由 mock 按实例落到临时目录，测试从 CertManager 读回真实路径，
    // 不再依赖 CWD 下的固定文件名（原实现会在仓库里留下未跟踪的 pem 垃圾）。
    let cert_path = state.north.cert_manager.cert_path().to_path_buf();
    let key_path = state.north.cert_manager.key_path().to_path_buf();
    let app = gateway_api::web::build_router(state);

    let body = call(
        &app,
        "POST",
        "/api/certificates/upload",
        Some(json!({
            "name": "现场证书",
            "cert_pem": "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
            "key_pem": "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n"
        })),
    )
    .await;
    assert_eq!(body["code"], 0, "上传证书失败: {body}");
    assert!(
        cert_path.exists() && key_path.exists(),
        "上传必须把证书与私钥都落到磁盘"
    );

    // 重新生成自签名证书：覆盖上面上传的占位内容
    let body = call(&app, "POST", "/api/certificates/renew", None).await;
    assert_eq!(body["code"], 0, "重新生成证书失败: {body}");

    // 列表应能解析出重新生成的证书（上传的占位内容无法解析，因此这里验证的是 renew 生效）
    let body = call(&app, "GET", "/api/certificates", None).await;
    assert_eq!(body["code"], 0);
    let certs = body["data"].as_array().unwrap();
    assert_eq!(certs.len(), 1);
    assert!(certs[0]["days_remaining"].as_i64().unwrap() > 0);
    assert_eq!(certs[0]["enabled"], true);

    let _ = std::fs::remove_file(cert_path);
    let _ = std::fs::remove_file(key_path);
}

/// B14：手动校时遇到 NTP 失败（回退 RTC）必须如实返回错误，不能报 synced。
#[tokio::test]
async fn ntp_sync_failure_returns_service_unavailable_and_keeps_rtc_untrusted() {
    let state = common::mock_state::mock_app_state();
    // 指向必然立即失败的地址，避免依赖外网/真实 NTP 服务器
    state
        .platform
        .ntp
        .update_config(gateway_core::config::NtpConfig {
            server: "127.0.0.1:1".to_string(),
            sync_interval: 3600,
        });
    let app = gateway_api::web::build_router(state);

    let body = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        call(&app, "POST", "/api/ntp/sync", None),
    )
    .await
    .expect("校时接口不应挂起超过 30s");
    assert_ne!(body["code"], 0, "NTP 失败不得返回成功: {body}");
    assert!(
        body["message"]
            .as_str()
            .unwrap_or("")
            .contains("NTP 同步失败"),
        "应说明 NTP 同步失败并回退 RTC: {body}"
    );

    let body = call(&app, "GET", "/api/ntp/status", None).await;
    assert_eq!(body["code"], 0);
    assert_eq!(
        body["data"]["source"], "RTC",
        "失败后时间源应为 RTC: {body}"
    );
    assert!(
        body["data"]["status"]
            .as_str()
            .unwrap_or("")
            .starts_with("error:"),
        "状态必须保留可读失败原因: {body}"
    );
    assert!(
        body["data"]["last_sync"].is_null(),
        "失败不得伪造同步时间戳: {body}"
    );
}

/// P1-17：配置无变化时没有组件会被真正重启，接口必须如实报错而不是假成功。
#[tokio::test]
async fn watchdog_restart_without_config_change_reports_not_restarted() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state.clone());

    let body = call(&app, "POST", "/api/watchdog/services/gateway/restart", None).await;
    assert_ne!(
        body["code"], 0,
        "配置未变更时不得报重启成功（实际未重启任何组件）: {body}"
    );
    assert!(
        body["message"]
            .as_str()
            .unwrap_or("")
            .contains("未执行重启"),
        "应明确说明未执行重启: {body}"
    );

    let body = call(&app, "GET", "/api/watchdog/services", None).await;
    assert_eq!(body["code"], 0);

    // 手动重启失败也必须留下 failed 自愈事件（便于事后审计真实结果）
    let events = state.platform.heal_events.recent(10);
    let summary: Vec<String> = events
        .iter()
        .map(|e| format!("{}:{}:{}", e.id, e.target, e.result))
        .collect();
    assert!(
        events
            .iter()
            .any(|e| e.target == "gateway" && e.result == "failed"),
        "应记录一条失败的自愈事件: {summary:?}"
    );
}

/// P2-10：未知服务名 / 主进程不得静默执行一次配置重载并报成功。
#[tokio::test]
async fn watchdog_restart_rejects_unknown_service() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state.clone());

    let body = call(
        &app,
        "POST",
        "/api/watchdog/services/no-such-service/restart",
        None,
    )
    .await;
    assert_eq!(body["code"], 4000, "未知服务名应返回 400: {body}");
    assert!(
        body["message"]
            .as_str()
            .unwrap_or("")
            .contains("不支持重启"),
        "应明确说明不支持该重启目标: {body}"
    );
    assert!(
        state.platform.heal_events.recent(10).is_empty(),
        "被拒绝的无效目标不应记录重启事件"
    );
}

#[tokio::test]
async fn webhook_test_rejects_bad_scheme_and_private_target_without_network() {
    let state = common::mock_state::mock_app_state();
    let app = gateway_api::web::build_router(state);

    // 非 http(s) → 拒绝，但不抛出错误（前端拿到可读原因）
    let body = call(
        &app,
        "POST",
        "/api/webhook/test",
        Some(json!({ "url": "ftp://example.com/hook", "method": "POST" })),
    )
    .await;
    assert_eq!(body["code"], 0);
    assert_eq!(body["data"]["ok"], false);
    assert_eq!(body["data"]["status_text"], "Invalid URL");

    // 链路本地地址（云元数据端点）→ 无论 block_private 开关如何都拦截，
    // 且不发起任何网络请求（默认策略允许环回/私网，故这里必须选恒拒目标）
    let body = call(
        &app,
        "POST",
        "/api/webhook/test",
        Some(json!({
            "url": "http://169.254.169.254/latest/meta-data",
            "method": "POST"
        })),
    )
    .await;
    assert_eq!(body["code"], 0);
    assert_eq!(body["data"]["ok"], false);
    assert_eq!(body["data"]["status_text"], "Blocked Target");
    assert_eq!(body["data"]["status"], 0);
    assert!(
        body["data"]["response_body"].as_str().unwrap().is_empty(),
        "被拦截的目标不应有响应体: {body}"
    );
}
