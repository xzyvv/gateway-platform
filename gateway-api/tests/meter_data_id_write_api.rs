//! FE-N23：DLT645/CJT188 DI 唯一性写入回执集成测试。
//!
//! 使用真实 Axum 路由、临时配置和 mock AppState，不连接现场设备。
//! 重点验证 HTTP 契约与落盘状态，而不是只测核心判重函数。

mod common;

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use gateway_core::config::{GatewayConfig, PointConfig};
use serde_json::{json, Value};
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

fn request(method: &str, uri: &str, body: Option<Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"));
    match body {
        Some(value) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(value.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    }
}

async fn call(
    app: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(request(method, uri, body))
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

fn point(id: &str, data_id: &str) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        name: Some(id.to_string()),
        device_id: Some("dev1".to_string()),
        bus: "bus0".to_string(),
        protocol: "dlt645".to_string(),
        address: "123456789012".to_string(),
        interval: 10,
        data_id: Some(data_id.to_string()),
        ..Default::default()
    }
}

fn payload(p: &PointConfig) -> Value {
    let mut value = serde_json::to_value(p).unwrap();
    // PointPayload 的创建/编辑契约要求 scale 等字段可空；PointConfig 序列化
    // 已包含全部字段，这里仅确保请求体不是裸 PointConfig 的省略版本。
    value["id"] = json!(p.id);
    value["bus"] = json!(p.bus);
    value["protocol"] = json!(p.protocol);
    value["address"] = json!(p.address);
    value["interval"] = json!(p.interval);
    value
}

async fn setup() -> (Arc<gateway_api::web::AppState>, axum::Router) {
    let state = common::mock_state::mock_app_state();
    state
        .config
        .templates
        .save_custom(
            serde_json::from_value(json!({
                "name": "empty-meter",
                "protocol": "dlt645",
                "default_interval": 10,
                "points": []
            }))
            .unwrap(),
        )
        .unwrap();
    let config = GatewayConfig {
        buses: serde_json::from_value(json!([{
            "port_name": "bus0",
            "protocol": "dlt645"
        }]))
        .unwrap(),
        devices: Some(
            serde_json::from_value(json!([{
                "id": "dev1",
                "name": "表计1",
                "template": "empty-meter",
                "bus": "bus0",
                "protocol": "dlt645",
                "address": "123456789012",
                "interval": 10
            }]))
            .unwrap(),
        ),
        ..GatewayConfig::default()
    };
    state.config.config_loader.save(&config).unwrap();
    let app = gateway_api::web::build_router(state.clone());
    let (status, body) = call(
        &app,
        "POST",
        "/api/config/reload",
        Some(json!({ "config": {} })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "夹具 reload: {body}");
    assert_eq!(body["code"], 0, "夹具 reload: {body}");
    (state, app)
}

fn stored_ids(state: &Arc<gateway_api::web::AppState>) -> Vec<String> {
    state
        .config
        .load_full()
        .points
        .iter()
        .map(|p| p.id.clone())
        .collect()
}

#[tokio::test]
async fn create_and_update_reject_duplicate_di_with_structured_details() {
    let (state, app) = setup().await;
    for (id, di) in [("p1", "00010000"), ("p2", "00020000")] {
        let (status, body) = call(
            &app,
            "POST",
            "/api/devices/dev1/points",
            Some(payload(&point(id, di))),
        )
        .await;
        assert_eq!(body["code"], 0, "创建 {id} 失败: {body}");
        assert_eq!(status, StatusCode::OK);
    }

    let (status, body) = call(
        &app,
        "POST",
        "/api/devices/dev1/points",
        Some(payload(&point("p3", "0x00 01 00 00"))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], 4002);
    assert_eq!(body["details"]["reason_code"], "point_data_id_dup");
    assert_eq!(body["details"]["conflicts"][0]["point_id"], "p3");
    assert_eq!(body["details"]["conflicts"][0]["conflict_with"], "p1");
    assert!(body["message"]
        .as_str()
        .unwrap()
        .contains("不要修改设备通信地址"));
    assert_eq!(stored_ids(&state), vec!["p1", "p2"], "冲突条目不得落盘");

    let mut changed = point("p2", "00010000");
    changed.name = Some("试图占用 p1 的 DI".into());
    let (status, body) = call(&app, "PUT", "/api/points/p2", Some(payload(&changed))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["details"]["reason_code"], "point_data_id_dup");
    assert_eq!(body["details"]["conflicts"][0]["point_id"], "p2");
    assert_eq!(body["details"]["conflicts"][0]["conflict_with"], "p1");

    // 保留自身 DI、只改名称必须成功；更新检查不能把自身当成冲突。
    let mut renamed = point("p2", "00020000");
    renamed.name = Some("新名称".into());
    let (_, body) = call(&app, "PUT", "/api/points/p2", Some(payload(&renamed))).await;
    assert_eq!(body["code"], 0, "自身 DI 不应误报: {body}");
}

#[tokio::test]
async fn batch_edit_rejects_only_conflicting_item_and_keeps_other_changes() {
    let (state, app) = setup().await;
    for (id, di) in [("p1", "00010000"), ("p2", "00020000")] {
        let (_, body) = call(
            &app,
            "POST",
            "/api/devices/dev1/points",
            Some(payload(&point(id, di))),
        )
        .await;
        assert_eq!(body["code"], 0, "创建夹具失败: {body}");
    }

    let (_, body) = call(
        &app,
        "POST",
        "/api/point-tools/batch",
        Some(json!({
            "action": "edit",
            "add": [payload(&point("p3", "00010000")), payload(&point("p4", "00040000"))],
            "update": [],
            "delete": []
        })),
    )
    .await;
    let data = &body["data"];
    assert_eq!(data["status"], "partial", "批量结果: {body}");
    assert_eq!(data["accepted"], 1);
    assert_eq!(data["errors"], 1);
    let results = data["results"].as_array().unwrap();
    let p3 = results.iter().find(|r| r["id"] == "p3").unwrap();
    let p4 = results.iter().find(|r| r["id"] == "p4").unwrap();
    assert_eq!(p3["status"], "error");
    assert_eq!(p3["reason_code"], "point_data_id_dup");
    assert_eq!(p3["conflict_with"], "p1");
    assert_eq!(p4["status"], "accepted");
    assert_eq!(stored_ids(&state), vec!["p1", "p2", "p4"]);
}

#[tokio::test]
async fn upsert_import_is_atomic_when_any_new_di_conflicts() {
    let (state, app) = setup().await;
    let (_, body) = call(
        &app,
        "POST",
        "/api/devices/dev1/points",
        Some(payload(&point("p1", "00010000"))),
    )
    .await;
    assert_eq!(body["code"], 0);

    let (status, body) = call(
        &app,
        "POST",
        "/api/point-tools/batch",
        Some(json!({
            "action": "upsert",
            "points": [payload(&point("p2", "00020000")), payload(&point("p3", "00010000"))]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["details"]["reason_code"], "point_data_id_dup");
    assert_eq!(body["details"]["conflicts"][0]["point_id"], "p3");
    assert_eq!(stored_ids(&state), vec!["p1"], "整批导入必须原子回滚");
}

#[tokio::test]
async fn unused_template_rejects_internal_duplicate_di_before_save() {
    let (state, app) = setup().await;
    let template = json!({
        "name": "new-meter-template",
        "protocol": "dlt645",
        "default_interval": 10,
        "points": [
            {"name": "energy", "data_id": "00010000"},
            {"name": "voltage", "data_id": "0x00 01 00 00"}
        ]
    });
    let (status, body) = call(&app, "POST", "/api/templates", Some(template.clone())).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["details"]["reason_code"], "point_data_id_dup");
    assert!(state.config.templates.get("new-meter-template").is_none());

    let mut valid = template;
    valid["points"][1]["data_id"] = json!("00020000");
    let (_, body) = call(&app, "POST", "/api/templates", Some(valid)).await;
    assert_eq!(body["code"], 0, "DI 唯一的模板应允许保存: {body}");
    assert!(state.config.templates.get("new-meter-template").is_some());
}

#[tokio::test]
async fn referenced_template_checks_expanded_conflict_and_unchanged_resave_is_allowed() {
    let (state, app) = setup().await;
    let empty = state.config.templates.get("empty-meter").unwrap();
    let (_, body) = call(
        &app,
        "POST",
        "/api/templates",
        Some(serde_json::to_value(&empty).unwrap()),
    )
    .await;
    assert_eq!(body["code"], 0, "被引用空模板原样保存不应误报: {body}");

    let (_, body) = call(
        &app,
        "POST",
        "/api/devices/dev1/points",
        Some(payload(&point("p1", "00010000"))),
    )
    .await;
    assert_eq!(body["code"], 0);

    let candidate = json!({
        "name": "empty-meter",
        "protocol": "dlt645",
        "default_interval": 10,
        "points": [{"name": "energy", "data_id": "00010000"}]
    });
    let (status, body) = call(&app, "POST", "/api/templates", Some(candidate)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["details"]["reason_code"], "point_data_id_dup");
    assert_eq!(body["details"]["conflicts"][0]["point_id"], "表计1_energy");
    assert_eq!(body["details"]["conflicts"][0]["conflict_with"], "p1");
    assert!(
        state
            .config
            .templates
            .get("empty-meter")
            .unwrap()
            .points
            .is_empty(),
        "冲突模板必须在写入前拒绝"
    );
}

#[tokio::test]
async fn batch_update_rejects_conflicting_di_and_preserves_original_row() {
    let (state, app) = setup().await;
    for (id, di) in [("p1", "00010000"), ("p2", "00020000")] {
        let (_, body) = call(
            &app,
            "POST",
            "/api/devices/dev1/points",
            Some(payload(&point(id, di))),
        )
        .await;
        assert_eq!(body["code"], 0);
    }
    let mut changed = point("p2", "00010000");
    changed.name = Some("批量改成冲突 DI".into());
    let (_, body) = call(
        &app,
        "POST",
        "/api/point-tools/batch",
        Some(json!({"action": "edit", "add": [], "update": [payload(&changed)], "delete": []})),
    )
    .await;
    let data = &body["data"];
    assert_eq!(data["errors"], 1, "批量 update: {body}");
    assert_eq!(data["results"][0]["reason_code"], "point_data_id_dup");
    let stored = state.config.load_full();
    let p2 = stored.points.iter().find(|p| p.id == "p2").unwrap();
    assert_eq!(p2.data_id.as_deref(), Some("00020000"));
    assert_eq!(
        p2.name.as_deref(),
        Some("p2"),
        "整行必须恢复，不能只回滚 DI"
    );
}

#[tokio::test]
async fn replacing_legacy_duplicate_id_cannot_reset_the_conflict_count() {
    let (state, app) = setup().await;
    {
        let mut config = state.config.load_full().as_ref().clone();
        config.points = vec![point("old1", "00010000"), point("old2", "00010000")];
        state.config.config_loader.save(&config).unwrap();
    }
    let (_, body) = call(
        &app,
        "POST",
        "/api/config/reload",
        Some(json!({ "config": {} })),
    )
    .await;
    assert_eq!(body["code"], 0);

    // 整份保存删除 old2、换成 new3：重复总数仍是 2，但 new3 是一次新的冲突写入。
    let mut next = state.config.load_full().as_ref().clone();
    next.points = vec![point("old1", "00010000"), point("new3", "00010000")];
    let (status, body) = call(
        &app,
        "POST",
        "/api/config",
        Some(serde_json::to_value(&next).unwrap()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["details"]["reason_code"], "point_data_id_dup");
    assert!(state
        .config
        .load_full()
        .points
        .iter()
        .all(|p| p.id != "new3"));
}

#[tokio::test]
async fn legacy_duplicate_rows_can_be_renamed_but_new_duplicate_is_rejected() {
    let (state, app) = setup().await;
    {
        let mut config = state.config.load_full().as_ref().clone();
        config.points = vec![point("old1", "00010000"), point("old2", "00010000")];
        state.config.config_loader.save(&config).unwrap();
    }
    let (_, body) = call(
        &app,
        "POST",
        "/api/config/reload",
        Some(json!({ "config": {} })),
    )
    .await;
    assert_eq!(body["code"], 0, "历史重复 DI 不得阻断热重载: {body}");

    let mut renamed = point("old2", "00010000");
    renamed.name = Some("历史点位改名".into());
    let (_, body) = call(&app, "PUT", "/api/points/old2", Some(payload(&renamed))).await;
    assert_eq!(body["code"], 0, "不增加重复的修改应允许: {body}");

    let (_, body) = call(
        &app,
        "POST",
        "/api/devices/dev1/points",
        Some(payload(&point("new3", "00010000"))),
    )
    .await;
    assert_eq!(body["code"], 4002);
    assert_eq!(body["details"]["reason_code"], "point_data_id_dup");
    assert_eq!(stored_ids(&state), vec!["old1", "old2"]);
}
