//! `/api/diagnostics/gateway` 集成测试
//!
//! 核心回归点：该端点曾用伪随机数生成 CPU 温度/使用率、内存、磁盘、负载、进程数，
//! 页面上的数字与设备真实状态无关。这里断言返回的是真实采集值（仅读取失败/不支持时
//! 才允许为 null），并校验百分比区间。

mod common;

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use common::mock_state::mock_app_state;
use gateway_api::web::AppState;
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

/// mock 环境下的一次真实采集请求
async fn fetch_diag(state: Arc<AppState>) -> serde_json::Value {
    let app = gateway_api::web::build_router(state);
    let request = Request::builder()
        .method("GET")
        .uri("/api/diagnostics/gateway")
        .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
        .body(Body::empty())
        .expect("build request");
    let resp = app.oneshot(request).await.expect("router call");
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), 1_000_000)
        .await
        .expect("read body");
    serde_json::from_slice(&bytes).expect("json body")
}

#[tokio::test]
async fn gateway_diag_returns_real_host_metrics() {
    let body = fetch_diag(mock_app_state()).await;
    assert_eq!(body["code"], 0, "接口应成功: {body}");
    let data = &body["data"];

    if cfg!(target_os = "linux") || cfg!(windows) {
        assert!(
            data["mem_usage"].is_number(),
            "内存使用率应为真实值: {data}"
        );
        assert!(data["processes"].is_number(), "进程数应为真实值: {data}");
        assert!(
            data["host_uptime_str"]
                .as_str()
                .map(|s| s != "-")
                .unwrap_or(false),
            "主机运行时长应可读取: {data}"
        );
        // P3-5：进程运行时长必须单独给出，且远小于主机时长（本次进程刚启动）
        let host = data["host_uptime_secs"].as_u64().unwrap_or(0);
        let process = data["process_uptime_secs"]
            .as_u64()
            .expect("进程运行时长应为秒级数字");
        assert!(
            process <= host,
            "进程运行时长 {process}s 不应超过主机开机时长 {host}s"
        );
        // 首次请求内部会热身 CPU 基线后复采，因此也应拿到使用率
        assert!(
            data["cpu_usage"].is_number(),
            "CPU 使用率应为真实值: {data}"
        );
    }

    // 百分比区间：真实采集不可能越界
    for key in ["cpu_usage", "mem_usage"] {
        if let Some(value) = data[key].as_f64() {
            assert!(
                (0.0..=100.0).contains(&value),
                "{key} 应在 0-100 之间，实际 {value}"
            );
        }
    }
    // 温度：若平台支持则必须是合理范围（-20~150℃），不应出现伪随机的固定区间值
    if let Some(temp) = data["cpu_temp"].as_f64() {
        assert!((-20.0..=150.0).contains(&temp), "CPU 温度不合理: {temp}");
    }
}
