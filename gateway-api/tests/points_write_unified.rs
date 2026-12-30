//! B2 点位写入统一入口（POST /api/point-tools/write）集成测试
//!
//! 契约：请求体 `{ "writes": [ { "id": "<point_id>", "value": <f64> } ] }`
//! （`id` / `point_id` 等价）。
//!
//! 须验证：
//! - 鉴权与既有写路由一致：无 token → 401，错误 token → 401；
//! - 1 条走**单写**业务：成功返回统一摘要；点位不存在 → 404（而非逐项失败）、
//!   写失败 → 业务码 5101（与 `/:id/write`、`/devices/control/send` 一致）；
//! - ≥2 条走**批写**业务：按 bus 分组 write_multi，失败项独立返回、不影响其它条；
//! - 成功项逐条落审计 `point.write`。

mod common;

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::mock_state::{
    mock_app_state, mock_app_state_with_collectors, MockCollector, MockWriteOutcome,
};
use gateway_api::web::{build_router, AppState};
use gateway_core::config::PointConfig;
use gateway_core::south::protocol::Collector;
use tower::ServiceExt;

const TOKEN: &str = "Bearer test-token-0123456789abcdef";

fn point(id: &str, bus: &str) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        name: Some(id.to_uppercase()),
        bus: bus.to_string(),
        protocol: "modbus".to_string(),
        address: "1".to_string(),
        interval: 10,
        // S11: 写入测试的点位需在白名单内
        writable: true,
        ..Default::default()
    }
}

fn store(state: &Arc<AppState>, p: PointConfig) {
    let mut cfg = state.config.load_full().as_ref().clone();
    cfg.points.push(p);
    state.config.store(Arc::new(cfg));
}

fn write_req(body: &str, token: Option<&str>) -> Request<Body> {
    let mut b = Request::builder()
        .method("POST")
        .uri("/api/point-tools/write")
        .header("content-type", "application/json");
    if let Some(t) = token {
        b = b.header("authorization", t);
    }
    b.body(Body::from(body.to_string())).unwrap()
}

async fn body_json(res: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(res.into_body(), 65536).await.unwrap();
    serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null)
}

fn collectors_bus0(ok: bool) -> HashMap<String, Arc<dyn Collector>> {
    let mut collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    collectors.insert(
        "bus0".to_string(),
        Arc::new(MockCollector::new("bus0").with_write_result(ok)),
    );
    collectors
}

/// 按写结果三态装配 bus0 的 collector（G-02）
///
/// 读回一律失败：这些用例验证的是「写结果未知时保持 5102」，而 G-03 的读回
/// 消歧会尝试读回核实。若读回恰好拿到与写入值相同的数据，就会被判定为成功，
/// 与「结果未知」的前提矛盾。写超时后链路通常尚未恢复，读回失败是最贴近现场
/// 的建模；「读回成功」的正向收敛由专门用例覆盖。
fn collectors_bus0_outcome(outcome: MockWriteOutcome) -> HashMap<String, Arc<dyn Collector>> {
    let mut collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    collectors.insert(
        "bus0".to_string(),
        Arc::new(
            MockCollector::new("bus0")
                .with_write_outcome(outcome)
                .with_read_failure(),
        ),
    );
    collectors
}

/// 写结果未知、但读回成功（G-03 读回消歧用）
fn collectors_bus0_uncertain_with_readback(value: f64) -> HashMap<String, Arc<dyn Collector>> {
    let mut collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    collectors.insert(
        "bus0".to_string(),
        Arc::new(
            MockCollector::new("bus0")
                .with_write_outcome(MockWriteOutcome::Uncertain)
                .with_read_value(value),
        ),
    );
    collectors
}

/// 无 token → 401（与既有写路由同一 require_auth 保护层）
#[tokio::test]
async fn unified_write_without_token_returns_401() {
    let app = build_router(mock_app_state());
    let res = app
        .oneshot(write_req(r#"{"writes":[{"id":"p1","value":1.0}]}"#, None))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

/// 错误 token 调用写路由 → 401（只有主 token 能写）
#[tokio::test]
async fn unified_write_with_invalid_token_returns_401() {
    let app = build_router(mock_app_state());
    let req = Request::builder()
        .method("POST")
        .uri("/api/point-tools/write")
        .header("content-type", "application/json")
        .header("x-api-token", "not-the-main-token")
        .body(Body::from(r#"{"writes":[{"id":"p1","value":1.0}]}"#))
        .unwrap();
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

/// 空 writes → 400
#[tokio::test]
async fn unified_write_empty_returns_400() {
    let app = build_router(mock_app_state());
    let res = app
        .oneshot(write_req(r#"{"writes":[]}"#, Some(TOKEN)))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

/// 1 条成功 → 走单写业务，返回统一摘要（results 与入参逐位对应）
#[tokio::test]
async fn unified_write_single_entry_success() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":42.5}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["status"], "ok");
    assert_eq!(v["total"], 1);
    assert_eq!(v["succeeded"], 1);
    assert_eq!(v["failed"], 0);
    assert_eq!(v["results"][0]["point_id"], "p1");
    assert_eq!(v["results"][0]["status"], "ok");
    assert_eq!(v["results"][0]["value"], 42.5);
}

/// 1 条时 `point_id` 与 `id` 等价
#[tokio::test]
async fn unified_write_single_entry_accepts_point_id_alias() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"point_id":"p1","value":5.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["data"]["results"][0]["status"], "ok");
}

/// 1 条但点位不存在 → 404（单写语义，与 send_command / 旧单写接口一致）
#[tokio::test]
async fn unified_write_single_entry_unknown_point_returns_404() {
    let app = build_router(mock_app_state());
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"ghost","value":1.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    let body = body_json(res).await;
    assert!(
        body.to_string().contains("ghost"),
        "应提示点位不存在: {body}"
    );
}

/// 1 条但 collector 写失败 → 业务码 5101（与旧单写 / 远程控制同一错误码）
#[tokio::test]
async fn unified_write_single_entry_write_failure_returns_5101() {
    let state = mock_app_state_with_collectors(collectors_bus0(false));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    // R1：单写失败与 send_command 一致返回 500，不再被 Json 包装成 200
    assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let v = body_json(res).await;
    assert_eq!(v["code"], 5101, "单写失败应返回 5101: {v}");
    assert!(v["data"].is_null(), "写失败时不应带 data: {v}");
}

/// 单写且写结果未知 → 业务码 5102（结果未知，禁止自动重试）
///
/// G-02：5101 与 5102 的区别就是「能不能证明写没有生效」。
/// 结果未知时上游必须先读回核实，不能当普通失败重试。
#[tokio::test]
async fn unified_write_single_entry_uncertain_returns_5102() {
    let state =
        mock_app_state_with_collectors(collectors_bus0_outcome(MockWriteOutcome::Uncertain));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    // R1：5102 属服务端失败段，HTTP 500；客户端靠 body.code 区分「结果未知」
    assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let v = body_json(res).await;
    assert_eq!(v["code"], 5102, "写结果未知应返回 5102: {v}");
    let msg = v["message"].as_str().unwrap_or_default();
    assert!(
        msg.contains("设备可能已执行"),
        "5102 提示应包含「设备可能已执行」: {msg}"
    );
    assert!(
        msg.contains("不要自动重试"),
        "5102 提示应包含「不要自动重试」: {msg}"
    );
}

/// 单写且明确失败 → 仍是 5101（可安全重试），不得被结果未知口径污染
#[tokio::test]
async fn unified_write_single_entry_definite_failure_stays_5101() {
    let state = mock_app_state_with_collectors(collectors_bus0_outcome(MockWriteOutcome::Failed));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    // R1：明确失败仍是 500（业务码 5101 与 send_command 保持一致）
    assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let v = body_json(res).await;
    assert_eq!(v["code"], 5101, "明确失败应返回 5101: {v}");
    let msg = v["message"].as_str().unwrap_or_default();
    assert!(
        !msg.contains("不要自动重试"),
        "明确失败不应带「不要自动重试」提示: {msg}"
    );
}

/// 批写逐条 outcome 三态：ok / failed / uncertain，且顶层给出 uncertain 计数
#[tokio::test]
async fn unified_write_multi_entry_reports_per_item_outcome() {
    let state =
        mock_app_state_with_collectors(collectors_bus0_outcome(MockWriteOutcome::Uncertain));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["status"], "error");
    assert_eq!(v["succeeded"], 0);
    assert_eq!(v["failed"], 2);
    assert_eq!(
        v["uncertain"], 2,
        "顶层 uncertain 计数应反映结果未知条数: {v}"
    );
    assert_eq!(v["results"][0]["outcome"], "uncertain");
    assert_eq!(v["results"][1]["outcome"], "uncertain");
    assert!(v["results"][0]["error"]
        .as_str()
        .unwrap()
        .contains("设备可能已执行"));
}

/// 批写成功项的 outcome 为 ok
#[tokio::test]
async fn unified_write_multi_entry_success_outcome_is_ok() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["uncertain"], 0);
    assert_eq!(v["results"][0]["outcome"], "ok");
    assert_eq!(v["results"][1]["outcome"], "ok");
}

/// 批写里「白名单外 / 点位不存在」属于未下发 → outcome=failed，不是 uncertain
#[tokio::test]
async fn unified_write_multi_entry_preflight_failures_are_failed_outcome() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    let mut p2 = point("p2", "bus0");
    p2.writable = false;
    store(&state, p2);
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0},{"id":"ghost","value":3.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["uncertain"], 0, "未下发类失败不应计入 uncertain: {v}");
    assert_eq!(v["results"][0]["outcome"], "ok");
    assert_eq!(v["results"][1]["outcome"], "failed");
    assert_eq!(v["results"][2]["outcome"], "failed");
}

/// ≥2 条走批写：白名单外 / 不存在点位作为**该项失败**独立返回，成功项不受影响
#[tokio::test]
async fn unified_write_multi_entry_per_item_failures() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    let mut p2 = point("p2", "bus0");
    p2.writable = false;
    store(&state, p2);

    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[
                {"id":"p1","value":1.0},
                {"id":"p2","value":2.0},
                {"id":"ghost","value":3.0}
            ]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["status"], "partial");
    assert_eq!(v["total"], 3);
    assert_eq!(v["succeeded"], 1);
    assert_eq!(v["failed"], 2);
    assert_eq!(v["results"][0]["status"], "ok");
    assert_eq!(v["results"][1]["status"], "error");
    assert!(v["results"][1]["error"]
        .as_str()
        .unwrap()
        .contains("写入白名单"));
    assert_eq!(v["results"][2]["status"], "error");
    assert!(v["results"][2]["error"].as_str().unwrap().contains("ghost"));
}

/// ≥2 条但整条总线无 collector → 每项独立失败，整体 status=error（HTTP 仍 200）
#[tokio::test]
async fn unified_write_multi_entry_missing_collector_is_per_item_error() {
    let state = mock_app_state();
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["status"], "error");
    assert_eq!(v["succeeded"], 0);
    assert_eq!(v["failed"], 2);
    assert!(v["results"][0]["error"].as_str().unwrap().contains("bus0"));
    assert!(v["results"][1]["error"].as_str().unwrap().contains("bus0"));
}

/// 批写成功项逐条落审计 `point.write`，可经 /api/audit/logs 读回
#[tokio::test]
async fn unified_write_multi_entry_logs_audit_per_item() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);

    let res = app
        .clone()
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // 审计异步落盘：轮询等待最多 ~2s
    let mut found = 0usize;
    for _ in 0..40 {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/audit/logs?action=point.write")
                    .header("authorization", TOKEN)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        found = v["data"]["logs"]
            .as_array()
            .map(|a| a.iter().filter(|e| e["action"] == "point.write").count())
            .unwrap_or(0);
        if found >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(found >= 2, "批写应逐条落审计 point.write，实际 {found} 条");
}

// === G-03：写结果未知时的读回消歧 ===

/// 单写：写结果未知，但读回值与写入值一致 → 判定写已生效，按成功返回
#[tokio::test]
async fn unified_write_verify_readback_marks_verified() {
    let mut collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    collectors.insert(
        "bus0".to_string(),
        Arc::new(
            MockCollector::new("bus0")
                .with_write_result(true)
                .with_read_value(42.5),
        ),
    );
    let state = mock_app_state_with_collectors(collectors);
    let mut p = point("p1", "bus0");
    p.verify_readback = true;
    store(&state, p);
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":42.5}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();

    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    assert_eq!(v["code"], 0, "{v}");
    assert_eq!(v["data"]["status"], "ok", "{v}");
    assert_eq!(v["data"]["results"][0]["outcome"], "ok", "{v}");
    assert_eq!(v["data"]["results"][0]["verified"], true, "{v}");
    assert_eq!(v["data"]["results"][0]["readback"], 42.5, "{v}");
}

#[tokio::test]
async fn unified_write_verify_readback_mismatch_becomes_uncertain() {
    let mut collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    collectors.insert(
        "bus0".to_string(),
        Arc::new(
            MockCollector::new("bus0")
                .with_write_result(true)
                .with_read_value(40.0),
        ),
    );
    let state = mock_app_state_with_collectors(collectors);
    let mut p = point("p1", "bus0");
    p.verify_readback = true;
    store(&state, p);
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":42.5}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();

    let v = body_json(res).await;
    // 单写校验未通过：保持 5102 结果未知语义（不假装成功、不自动重试）
    assert_eq!(v["code"], 5102, "{v}");
    let msg = v["message"].as_str().unwrap_or_default();
    assert!(msg.contains("写后校验未通过"), "{msg}");
    assert!(msg.contains("读回值 40"), "{msg}");
}

#[tokio::test]
async fn unified_write_accepts_reversible_formula_preset_and_rejects_custom() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    let mut p = point("p1", "bus0");
    p.scale = 2.0;
    p.offset = 5.0;
    p.formula = Some("raw / scale + offset".into());
    store(&state, p);
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":25}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK, "可逆预设公式应允许写入");

    let state = mock_app_state_with_collectors(collectors_bus0(true));
    let mut p = point("p2", "bus0");
    p.formula = Some("raw * 0.1 + offset".into());
    store(&state, p);
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p2","value":25}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(
        res.status(),
        StatusCode::BAD_REQUEST,
        "自定义公式无法反推，仍应拒绝写入"
    );
    let v = body_json(res).await;
    assert!(v["message"]
        .as_str()
        .unwrap_or_default()
        .contains("自定义公式"));
}

#[tokio::test]
async fn unified_write_single_entry_uncertain_readback_confirms_success() {
    let state = mock_app_state_with_collectors(collectors_bus0_uncertain_with_readback(42.5));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":42.5}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();

    assert_eq!(res.status(), StatusCode::OK, "读回一致应判定写已生效");
    let v = body_json(res).await;
    assert_eq!(v["code"], 0);
    let v = &v["data"];
    assert_eq!(v["status"], "ok");
    assert_eq!(v["succeeded"], 1);
    assert_eq!(v["failed"], 0);
    assert_eq!(v["uncertain"], 0, "读回确认后不应再计入 uncertain");
    assert_eq!(v["results"][0]["outcome"], "ok");
}

/// 单写：写结果未知且读回值不一致 → 仍为「结果未知」，错误信息带读回值
#[tokio::test]
async fn unified_write_single_entry_uncertain_readback_mismatch_stays_5102() {
    let state = mock_app_state_with_collectors(collectors_bus0_uncertain_with_readback(40.0));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":42.5}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();

    // 读回不等**证明不了**写没生效（设备可能限幅/联锁复位），因此保持 5102。
    // R1 起单写失败与 send_command 一致走 ApiResponse::IntoResponse → HTTP 500。
    let status = res.status();
    let v = body_json(res).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "body = {v}");
    assert_eq!(v["code"], 5102);
    let msg = v["message"].as_str().unwrap();
    assert!(msg.contains("读回值 40"), "应把读回值带给操作员: {msg}");
    assert!(msg.contains("42.5"), "应同时给出写入值: {msg}");
    assert!(
        msg.contains("不要自动重试"),
        "未知态仍须保留处置提示: {msg}"
    );
}

/// 批写：读回值与写入值一致的那条收敛为成功，不一致的那条仍是「结果未知」
#[tokio::test]
async fn unified_write_multi_entry_readback_confirms_only_matching_items() {
    // 读回固定 1.0：p1 写 1.0 → 一致；p2 写 2.0 → 不一致（差 1.0 > 半量化单位 0.5）
    let state = mock_app_state_with_collectors(collectors_bus0_uncertain_with_readback(1.0));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();

    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["status"], "partial");
    assert_eq!(v["succeeded"], 1);
    assert_eq!(v["failed"], 1);
    assert_eq!(v["uncertain"], 1, "只有读回不一致的那条保持结果未知");
    assert_eq!(v["results"][0]["outcome"], "ok");
    assert_eq!(v["results"][1]["outcome"], "uncertain");
    assert!(
        v["results"][1]["error"]
            .as_str()
            .unwrap()
            .contains("读回值 1"),
        "不一致条目应附读回值"
    );
}

/// P3：同一批 writes 中重复点位 ID 必须整批拒绝（4000），不得向设备连续写两次。
#[tokio::test]
async fn unified_write_duplicate_point_id_is_rejected() {
    let (collector, map) = counting_collector();
    let state = mock_app_state_with_collectors(map);
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p1","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let v = body_json(res).await;
    assert_eq!(v["code"], 4000);
    assert!(
        v["message"]
            .as_str()
            .unwrap_or_default()
            .contains("duplicate point id"),
        "应明确指出重复点位: {v}"
    );
    assert_eq!(collector.write_calls(), 0, "重复请求不得下发任何写帧");
}

/// P2：批量 `write_multi` 返回条数不足时，不得静默丢项；缺失项按结果未知补齐，
/// 响应 `results` 必须与入参等长且逐位对应。
#[tokio::test]
async fn unified_write_multi_short_result_vector_keeps_contract() {
    struct ShortBatchCollector;
    impl Collector for ShortBatchCollector {
        fn name(&self) -> &'static str {
            "short-batch"
        }
        fn bus_name(&self) -> &str {
            "bus0"
        }
        fn read<'a>(
            &'a self,
            _point: &'a PointConfig,
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<
                        Output = gateway_core::south::protocol::CollectorResult<
                            gateway_core::engine::model::DataPoint,
                        >,
                    > + Send
                    + 'a,
            >,
        > {
            Box::pin(async { Err(gateway_core::south::protocol::CollectorError::NoReply) })
        }
        fn write_multi<'a>(
            &'a self,
            _points: &'a [(&'a PointConfig, f64)],
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<
                        Output = Vec<gateway_core::south::protocol::CollectorResult<()>>,
                    > + Send
                    + 'a,
            >,
        > {
            // 故意只返回 1 条结果（入参 2 条），模拟协议实现回归
            Box::pin(async { vec![Ok(())] })
        }
    }

    let mut map: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    map.insert("bus0".to_string(), Arc::new(ShortBatchCollector));
    let state = mock_app_state_with_collectors(map);
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["total"], 2, "总条数必须等于入参条数");
    assert_eq!(v["succeeded"], 1);
    assert_eq!(v["failed"], 1);
    assert_eq!(
        v["uncertain"], 1,
        "缺失结果无法证明未下发，应保守按 uncertain"
    );
    let results = v["results"].as_array().expect("results 数组");
    assert_eq!(results.len(), 2, "results 必须与入参等长且逐位对应");
    assert_eq!(results[0]["outcome"], "ok");
    assert_eq!(results[1]["outcome"], "uncertain");
    let msg = results[1]["error"].as_str().unwrap_or_default();
    assert!(
        msg.contains("returned 1 results for 2"),
        "缺失项错误信息应暴露协议返回条数异常: {msg}"
    );
}

/// P2：读回核实失败与“读回值不一致”在错误信息中必须可区分。
#[tokio::test]
async fn unified_write_readback_failure_is_distinguished_from_mismatch() {
    // 单写：写结果未知 + 读回失败
    let state =
        mock_app_state_with_collectors(collectors_bus0_outcome(MockWriteOutcome::Uncertain));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    let v = body_json(res).await;
    let msg = v["message"].as_str().unwrap_or_default();
    assert!(
        msg.contains("读回核实失败"),
        "读回失败不应伪装成值不一致: {msg}"
    );

    // 批写：写结果未知 + 读回失败
    let state =
        mock_app_state_with_collectors(collectors_bus0_outcome(MockWriteOutcome::Uncertain));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    let v = body_json(res).await;
    for i in 0..2 {
        let msg = v["data"]["results"][i]["error"]
            .as_str()
            .unwrap_or_default();
        assert!(
            msg.contains("读回核实失败"),
            "批量读回失败应写明原因（下标 {i}）: {msg}"
        );
    }
}

// === ROI-09：批量语义声明 + 幂等键 ===

/// 可观测下发次数的 collector（幂等键用例）
fn counting_collector() -> (Arc<MockCollector>, HashMap<String, Arc<dyn Collector>>) {
    let c = Arc::new(MockCollector::new("bus0"));
    let mut map: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    map.insert("bus0".to_string(), c.clone());
    (c, map)
}

fn counting_collector_with_outcome(
    outcome: MockWriteOutcome,
) -> (Arc<MockCollector>, HashMap<String, Arc<dyn Collector>>) {
    let c = Arc::new(
        MockCollector::new("bus0")
            .with_write_outcome(outcome)
            .with_read_failure(),
    );
    let mut map: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    map.insert("bus0".to_string(), c.clone());
    (c, map)
}

/// ROI-09：批量写响应显式声明 `atomic=false`，并按「是否所有条目明确失败」
/// 给出 `retryable`——上游不必猜「整批重发安不安全」。
#[tokio::test]
async fn unified_write_declares_atomic_and_retryable_semantics() {
    // 全部成功：有已生效条目，整批重发会重复写 → retryable=false
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["atomic"], false, "批量写逐条独立生效，不存在整批回滚");
    assert_eq!(v["retryable"], false, "已成功条目重发会重复写");

    // 全部明确失败（白名单外 + 点位不存在）：可安全整批重试 → retryable=true
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    let mut locked = point("locked", "bus0");
    locked.writable = false;
    store(&state, locked);
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"locked","value":1.0},{"id":"ghost","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["succeeded"], 0);
    assert_eq!(v["uncertain"], 0);
    assert_eq!(v["atomic"], false);
    assert_eq!(v["retryable"], true, "全部明确失败时整批重试是安全的");
}

/// P1：同一幂等键复用于不同 writes 必须 409 冲突，不得静默回放旧结果（也不下发）。
#[tokio::test]
async fn unified_write_idempotency_key_reused_with_different_payload_conflicts() {
    let (collector, map) = counting_collector();
    let state = mock_app_state_with_collectors(map);
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let first_body = r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}],"idempotency_key":"order-43"}"#;
    let first = app
        .clone()
        .oneshot(write_req(first_body, Some(TOKEN)))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(collector.write_calls(), 2);

    // 同一 key，但 p2 的值不同（不同业务动作误用同一个 key）
    let conflict_body = r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":9.0}],"idempotency_key":"order-43"}"#;
    let conflict = app
        .oneshot(write_req(conflict_body, Some(TOKEN)))
        .await
        .unwrap();
    assert_eq!(
        conflict.status(),
        StatusCode::CONFLICT,
        "同 key 不同请求应返回 409"
    );
    let v = body_json(conflict).await;
    assert_eq!(v["code"], 4010);
    assert_eq!(collector.write_calls(), 2, "冲突请求不得下发写帧");
}

/// P1：幂等键指纹包含 operator——不同操作人复用同一 key 也必须冲突。
#[tokio::test]
async fn unified_write_idempotency_key_operator_mismatch_conflicts() {
    let (collector, map) = counting_collector();
    let state = mock_app_state_with_collectors(map);
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let alice = r#"{"writes":[{"id":"p1","value":1.0}],"operator":"alice","idempotency_key":"shared-op-key"}"#;
    let bob = r#"{"writes":[{"id":"p1","value":1.0}],"operator":"bob","idempotency_key":"shared-op-key"}"#;

    let first = app
        .clone()
        .oneshot(write_req(alice, Some(TOKEN)))
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(collector.write_calls(), 1);

    let conflict = app.oneshot(write_req(bob, Some(TOKEN))).await.unwrap();
    assert_eq!(
        conflict.status(),
        StatusCode::CONFLICT,
        "不同 operator 复用同 key 不应看到/回放别人的响应"
    );
    assert_eq!(collector.write_calls(), 1);
}

/// P1 单飞：同 key 同指纹并发提交时只有一个请求真正下发，另一个等待并回放首次结果。
#[tokio::test]
async fn unified_write_idempotency_key_concurrent_single_flight() {
    let c =
        Arc::new(MockCollector::new("bus0").with_write_delay(std::time::Duration::from_millis(80)));
    let mut map: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    map.insert("bus0".to_string(), c.clone());
    let state = mock_app_state_with_collectors(map);
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let body =
        r#"{"writes":[{"id":"p1","value":1.0}],"idempotency_key":"concurrent-single-flight"}"#;

    let (r1, r2) = tokio::join!(
        app.clone().oneshot(write_req(body, Some(TOKEN))),
        app.oneshot(write_req(body, Some(TOKEN))),
    );
    let r1 = r1.unwrap();
    let r2 = r2.unwrap();
    assert_eq!(r1.status(), StatusCode::OK);
    assert_eq!(r2.status(), StatusCode::OK);
    let v1 = body_json(r1).await;
    let v2 = body_json(r2).await;
    assert_eq!(v1, v2, "等待者应回放首次响应");
    assert_eq!(
        c.write_calls(),
        1,
        "并发同 key 只能真正下发一次（单飞），否则脉冲/累加点位会重复动作"
    );
}

/// ROI-09：同一幂等键重复提交返回首次结果，**不再次下发**。
#[tokio::test]
async fn unified_write_idempotency_key_does_not_dispatch_twice() {
    let (collector, map) = counting_collector();
    let state = mock_app_state_with_collectors(map);
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let body = r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}],"idempotency_key":"order-42"}"#;

    let first = app
        .clone()
        .oneshot(write_req(body, Some(TOKEN)))
        .await
        .unwrap();
    let v1 = body_json(first).await;
    assert_eq!(collector.write_calls(), 2, "首次请求应逐条下发");

    let second = app.oneshot(write_req(body, Some(TOKEN))).await.unwrap();
    let v2 = body_json(second).await;
    assert_eq!(
        collector.write_calls(),
        2,
        "命中幂等键不得再次下发（否则累加/脉冲类点位会重复动作）"
    );
    assert_eq!(v1["data"], v2["data"], "重复提交应返回首次结果");
}

/// P1：单写结果未知（5102）也必须受幂等键保护——同一 key 重试重放首次响应，
/// 不得再次下发写帧（累加/脉冲点位重复动作），且状态码/业务码保持一致。
#[tokio::test]
async fn unified_write_single_uncertain_idempotency_key_does_not_dispatch_twice() {
    let (collector, map) = counting_collector_with_outcome(MockWriteOutcome::Uncertain);
    let state = mock_app_state_with_collectors(map);
    store(&state, point("p1", "bus0"));
    let app = build_router(state);
    let body = r#"{"writes":[{"id":"p1","value":1.0}],"idempotency_key":"single-uncertain-1"}"#;

    let first = app
        .clone()
        .oneshot(write_req(body, Some(TOKEN)))
        .await
        .unwrap();
    assert_eq!(
        first.status(),
        StatusCode::INTERNAL_SERVER_ERROR,
        "首次 5102 应返回 500"
    );
    let v1 = body_json(first).await;
    assert_eq!(v1["code"], 5102);
    assert_eq!(collector.write_calls(), 1, "首次请求应下发一次写帧");

    let second = app.oneshot(write_req(body, Some(TOKEN))).await.unwrap();
    assert_eq!(
        second.status(),
        StatusCode::INTERNAL_SERVER_ERROR,
        "幂等命中重放时也必须保留首次的 500 状态码"
    );
    let v2 = body_json(second).await;
    assert_eq!(
        collector.write_calls(),
        1,
        "结果未知的写帧禁止因同 key 重试而重复下发"
    );
    assert_eq!(v1, v2, "重复提交应返回首次响应体");
}

/// DD-33：被拒（白名单外）的写此前完全不留痕；现在必须落审计且标记失败。
#[tokio::test]
async fn unified_write_rejected_still_leaves_audit_trace() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    let mut locked = point("p_locked", "bus0");
    locked.writable = false;
    store(&state, locked);
    let app = build_router(state);

    let res = app
        .clone()
        .oneshot(write_req(
            r#"{"writes":[{"id":"p_locked","value":1.0},{"id":"p1","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let mut found = false;
    for _ in 0..40 {
        let v = audit_logs(&app).await;
        if v.to_string().contains("写入白名单") {
            found = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(found, "被拒写必须落审计（DD-33），实际审计里找不到拒绝记录");
}

/// DD-56：请求带上操作人后，审计 `source` 记真实操作人而非恒为 `api`。
#[tokio::test]
async fn unified_write_records_operator_as_audit_source() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    store(&state, point("p1", "bus0"));
    let app = build_router(state);

    let res = app
        .clone()
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0}],"operator":"alice"}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let mut sources: Vec<String> = Vec::new();
    for _ in 0..40 {
        let v = audit_logs(&app).await;
        sources = v["data"]["logs"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|e| e["source"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        if sources.iter().any(|s| s == "alice") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        sources.iter().any(|s| s == "alice"),
        "审计 source 应为真实操作人，实际 {sources:?}"
    );
}

/// DD-35：结果未知的审计 detail 用 `[超时:` 前缀，与明确失败可区分。
#[tokio::test]
async fn uncertain_write_audit_uses_timeout_prefix() {
    let state =
        mock_app_state_with_collectors(collectors_bus0_outcome(MockWriteOutcome::Uncertain));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);

    let res = app
        .clone()
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":2.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let mut detail = String::new();
    for _ in 0..40 {
        let v = audit_logs(&app).await;
        let s = v.to_string();
        if s.contains("[超时: ") {
            detail = s;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        detail.contains("[超时: "),
        "结果未知必须以 [超时: 前缀落审计，控制历史才能显示「结果未知」"
    );
    assert!(
        !detail.contains("[失败: mock write result uncertain"),
        "结果未知不得被写成明确失败"
    );
}

/// U-4（决议 A）：写审计必须记录「发起写入时的配置代次」，跨 reload 的写可事后归因；
/// 代次只在配置成功生效（`ConfigRefs::store`）后推进。
#[tokio::test]
async fn write_audit_records_current_config_generation() {
    let state = mock_app_state_with_collectors(collectors_bus0(true));
    // 测试夹具 store 点位本身会推进一代，因此以写入前的实际代次为基准。
    store(&state, point("p1", "bus0"));
    let gen_before = state.config.generation();
    let app = build_router(state.clone());

    // 第 1 次写：必须记当前代次
    let res = app
        .clone()
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.5}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let expected_before = format!("[cfg:{gen_before}]");
    let mut details = Vec::new();
    for _ in 0..40 {
        details = audit_details(&app).await;
        if details.iter().any(|d| d.ends_with(&expected_before)) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        details.iter().any(|d| d.ends_with(&expected_before)),
        "写审计必须带发起时的配置代次 {expected_before}，实际 {details:?}"
    );

    // 模拟一次成功 reload：store 新配置 → 代次 +1
    let mut cfg = state.config.load_full().as_ref().clone();
    cfg.points.push(point("p2", "bus0"));
    state.config.store(Arc::new(cfg));
    let gen_after = state.config.generation();
    assert_eq!(gen_after, gen_before + 1, "成功 store 必须推进配置代次");

    // 第 2 次写：必须记新一代代次
    let res = app
        .clone()
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":2.5}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let expected_after = format!("[cfg:{gen_after}]");
    for _ in 0..40 {
        details = audit_details(&app).await;
        if details.iter().any(|d| d.ends_with(&expected_after)) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        details.iter().any(|d| d.ends_with(&expected_after)),
        "reload 后的写必须记新代次 {expected_after}，实际 {details:?}"
    );
    assert!(
        details.iter().any(|d| d.ends_with(&expected_before)),
        "旧代次的审计记录必须保留，才能跨代归因"
    );
}

async fn audit_logs(app: &axum::Router) -> serde_json::Value {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/api/audit/logs?action=point.write")
                .header("authorization", TOKEN)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    body_json(res).await
}

/// 取审计 detail 列表（U-4 用：断言代次后缀与历史保留）。
async fn audit_details(app: &axum::Router) -> Vec<String> {
    let v = audit_logs(app).await;
    v["data"]["logs"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|e| e["detail"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// 批写：读回全部一致 → 全部收敛为成功，uncertain 归零
#[tokio::test]
async fn unified_write_multi_entry_readback_confirms_all_when_values_match() {
    let state = mock_app_state_with_collectors(collectors_bus0_uncertain_with_readback(1.0));
    store(&state, point("p1", "bus0"));
    store(&state, point("p2", "bus0"));
    let app = build_router(state);
    let res = app
        .oneshot(write_req(
            r#"{"writes":[{"id":"p1","value":1.0},{"id":"p2","value":1.0}]}"#,
            Some(TOKEN),
        ))
        .await
        .unwrap();

    assert_eq!(res.status(), StatusCode::OK);
    let v = body_json(res).await;
    let v = &v["data"];
    assert_eq!(v["status"], "ok");
    assert_eq!(v["succeeded"], 2);
    assert_eq!(v["uncertain"], 0);
    assert_eq!(v["results"][0]["outcome"], "ok");
    assert_eq!(v["results"][1]["outcome"], "ok");
}
