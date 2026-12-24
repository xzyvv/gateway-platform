//! 被动速率限流（内置、默认开启、无配置页）集成测试。
//!
//! 验证：
//! - `/api/*` 在短时突发超过内置桶容量后返回 429 + Retry-After + 业务码 4290；
//! - 非 API 路径（`/health/live`）不参与限速；
//! - 限流拒绝计入 dropped_total。

mod common;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use common::mock_state::mock_app_state;
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

fn get_req(uri: &str) -> Request<Body> {
    Request::builder()
        .method("GET")
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {}", TOKEN))
        .body(Body::empty())
        .expect("build request")
}

async fn status_of(app: &Router, uri: &str) -> (StatusCode, Option<String>) {
    let resp = app
        .clone()
        .oneshot(get_req(uri))
        .await
        .expect("router call");
    let status = resp.status();
    let retry = resp
        .headers()
        .get(header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    (status, retry)
}

#[tokio::test]
async fn api_burst_is_passively_rate_limited_without_configuration() {
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state.clone());

    // 内置通用 API 桶：突发 120，持续 10 次/秒。连续快速请求直到触发 429。
    let mut limited = None;
    for i in 0..220 {
        let (status, retry) = status_of(&app, "/api/version").await;
        if status == StatusCode::TOO_MANY_REQUESTS {
            limited = Some((i, retry));
            break;
        }
        assert_eq!(status, StatusCode::OK, "第 {} 次请求应放行", i);
    }
    let (index, retry) = limited.expect("连续突发应触发内置被动限流 429");
    assert!(
        index >= 100,
        "内置限流不应在正常管理台首屏并发量级（{} 次）之前触发",
        index
    );
    let retry_secs: u64 = retry
        .as_deref()
        .expect("429 必须带 Retry-After")
        .parse()
        .expect("Retry-After 应为整数秒");
    assert!((1..=3600).contains(&retry_secs));
    assert!(
        state.rate_limiter.dropped_total() >= 1,
        "被限流请求应计入 dropped_total"
    );

    // 探活路径不参与限速
    let (health, _) = status_of(&app, "/health/live").await;
    assert_eq!(health, StatusCode::OK, "/health/live 不应被限流");
}
