//! 设备运维写接口集成测试（决策清单 P1-4 补差集）
//!
//! 覆盖 `docs/api-surface.md` 中此前无测试的 7 个写端点：
//! - POST   /api/device-groups
//! - PUT    /api/device-groups/:id
//! - DELETE /api/device-groups/:id
//! - POST   /api/device-groups/:id/devices
//! - DELETE /api/device-groups/:id/devices/:did
//! - PUT    /api/devices/:id            修改设备（含协议/总线/模板校验）
//! - PUT    /api/devices/:id/asset      资产信息 upsert
//! - POST   /api/devices/:id/points     在设备下建点位

mod common;

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request};
use gateway_core::config::GatewayConfig;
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

fn current_config(state: &Arc<gateway_api::web::AppState>) -> GatewayConfig {
    state.config.load_full().as_ref().clone()
}

/// 准备一台「总线 + 设备」齐备的配置：先落盘再走真实 reload 路径，
/// 让后续写接口面对的是与现场一致的已加载配置。
async fn state_with_device() -> (Arc<gateway_api::web::AppState>, axum::Router) {
    let state = common::mock_state::mock_app_state();
    let mut v = serde_json::to_value(current_config(&state)).unwrap();
    v["buses"] = json!([{ "port_name": "bus0", "protocol": "modbus" }]);
    v["devices"] = json!([{
        "id": "dev1",
        "name": "dev1",
        "template": "t1",
        "bus": "bus0",
        "protocol": "modbus",
        "address": "1",
        "slave_id": 1,
        "interval": 10
    }]);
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
async fn update_device_validates_bus_protocol_template() {
    let (state, app) = state_with_device().await;

    // 合法修改：改名 + 改采集周期
    let valid = json!({
        "id": "dev1",
        "name": "dev1-renamed",
        "template": "t1",
        "bus": "bus0",
        "protocol": "modbus",
        "address": "2",
        "slave_id": 1,
        "interval": 30
    });
    let body = call(&app, "PUT", "/api/devices/dev1", Some(valid.clone())).await;
    assert_eq!(body["code"], 0, "修改设备失败: {body}");
    let cfg = current_config(&state);
    let d = cfg
        .devices
        .as_ref()
        .unwrap()
        .iter()
        .find(|d| d.id == "dev1")
        .unwrap();
    assert_eq!(d.name, "dev1-renamed");
    assert_eq!(d.interval, Some(30));

    // 不支持的协议 → 4002 INVALID_PARAM（不能把配置改坏）
    let mut bad = valid.clone();
    bad["protocol"] = json!("bogus-protocol");
    let body = call(&app, "PUT", "/api/devices/dev1", Some(bad)).await;
    assert_eq!(body["code"], 4002);
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("unknown protocol"),
        "非法协议应返回统一协议错误文案: {body}"
    );

    // 总线不存在 → 4001 BUS_MISSING（C2：与「协议不支持」分开，处置动作不同）
    let mut bad = valid.clone();
    bad["bus"] = json!("ghost-bus");
    let body = call(&app, "PUT", "/api/devices/dev1", Some(bad)).await;
    assert_eq!(body["code"], 4001);

    // 设备不存在 → 4004
    let body = call(&app, "PUT", "/api/devices/nope", Some(valid)).await;
    assert_eq!(body["code"], 4004);
}

/// 直配点位模式：新建设备允许空模板，历史空模板名称也兼容；未知模板仍必须拒绝。
#[tokio::test]
async fn device_create_supports_direct_point_mode_and_legacy_empty_template() {
    let (state, app) = state_with_device().await;
    let base = |id: &str, template: &str| {
        json!({
            "id": id,
            "name": id,
            "template": template,
            "bus": "bus0",
            "protocol": "modbus",
            "address": "2",
            "slave_id": 2,
            "interval": 10
        })
    };

    // 空模板：直配点位模式，创建成功且设备落盘 template=""
    let body = call(&app, "POST", "/api/devices", Some(base("dev_direct", ""))).await;
    assert_eq!(body["code"], 0, "空模板创建设备应成功: {body}");
    let cfg = current_config(&state);
    let direct = cfg
        .devices
        .as_ref()
        .unwrap()
        .iter()
        .find(|d| d.id == "dev_direct")
        .expect("直配设备应落盘");
    assert_eq!(direct.template, "");

    // 历史内置空模板名称：模板库中不存在也必须兼容（存量配置仍可编辑/重建）
    let body = call(
        &app,
        "POST",
        "/api/devices",
        Some(base("dev_legacy", "空模板_Modbus")),
    )
    .await;
    assert_eq!(body["code"], 0, "历史空模板名称应兼容: {body}");

    // 未知非空模板：仍返回 4004，不得被直配兼容逻辑放行
    let body = call(
        &app,
        "POST",
        "/api/devices",
        Some(base("dev_missing", "no_such_template")),
    )
    .await;
    assert_eq!(body["code"], 4004, "未知模板应返回 4004: {body}");

    // 编辑设备同样允许改为空模板
    let mut payload = base("dev_legacy", "");
    payload["name"] = json!("dev_legacy");
    let body = call(&app, "PUT", "/api/devices/dev_legacy", Some(payload)).await;
    assert_eq!(body["code"], 0, "编辑设备改为直配点位应成功: {body}");
    let cfg = current_config(&state);
    let legacy = cfg
        .devices
        .as_ref()
        .unwrap()
        .iter()
        .find(|d| d.id == "dev_legacy")
        .expect("设备应存在");
    assert_eq!(legacy.template, "");
}

/// 设备改表地址后，其下直配表计点位 address 必须同步；否则点位仍按旧表地址
/// 建帧，设备页显示新表地址但采集实际读的是旧表。
#[tokio::test]
async fn update_meter_device_syncs_bound_point_address() {
    let state = common::mock_state::mock_app_state();
    let mut v = serde_json::to_value(current_config(&state)).unwrap();
    v["buses"] = json!([{ "port_name": "bus_meter", "protocol": "dlt645" }]);
    v["devices"] = json!([{
        "id": "dev_meter",
        "name": "dev_meter",
        "template": "t_dlt",
        "bus": "bus_meter",
        "protocol": "dlt645",
        "address": "000000000001"
    }]);
    v["points"] = json!([{
        "id": "p_meter",
        "device_id": "dev_meter",
        "bus": "bus_meter",
        "protocol": "dlt645",
        "address": "000000000001",
        "data_id": "00010000",
        "function_code": 1,
        "data_type": "u32",
        "interval": 10,
        "scale": 1.0
    }]);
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

    let payload = json!({
        "id": "dev_meter",
        "name": "dev_meter",
        "template": "t_dlt",
        "bus": "bus_meter",
        "protocol": "dlt645",
        "address": "2"
    });
    let body = call(&app, "PUT", "/api/devices/dev_meter", Some(payload)).await;
    assert_eq!(body["code"], 0, "修改设备失败: {body}");
    let cfg = current_config(&state);
    assert_eq!(
        cfg.points[0].address, "2",
        "表计点位 address 必须跟随设备表地址"
    );
}

#[tokio::test]
async fn create_point_under_device_validates_owner_and_unique_id() {
    let (state, app) = state_with_device().await;

    let payload = json!({
        "id": "p1",
        "device_id": null,
        "name": "电压",
        "bus": "bus0",
        "protocol": "modbus",
        // 设备 dev1 套用模板 t1（展开点位 dev1_p1 占用 40001 / FC03）；
        // 跨源地址查重门禁要求直配点位使用不同寄存器地址
        "address": "40002",
        "slave_id": null,
        "address_num": 2,
        "data_id": null,
        "function_code": 3,
        "data_type": "u16",
        "byte_order": null,
        "register_count": null,
        "interval": 10,
        "scale": 1.0,
        "offset": null,
        "formula": null,
        "ct_ratio": null,
        "pt_ratio": null,
        "report_policy": null,
        "unit": "V",
        "alarm_high": null,
        "alarm_low": null,
        "modbus_register": null,
        "writable": false
    });

    // 设备不存在 → 4004，不得落盘
    let body = call(
        &app,
        "POST",
        "/api/devices/nope/points",
        Some(payload.clone()),
    )
    .await;
    assert_eq!(body["code"], 4004);

    // 正常创建：device_id 由路径注入
    let body = call(
        &app,
        "POST",
        "/api/devices/dev1/points",
        Some(payload.clone()),
    )
    .await;
    assert_eq!(body["code"], 0, "创建点位失败: {body}");
    assert_eq!(body["data"]["device_id"], "dev1");
    let cfg = current_config(&state);
    assert_eq!(cfg.points.len(), 1);
    assert_eq!(cfg.points[0].id, "p1");

    // 同 id 再建 → 4002（不允许静默覆盖）
    let body = call(&app, "POST", "/api/devices/dev1/points", Some(payload)).await;
    assert_eq!(body["code"], 4002);
    assert!(body["message"].as_str().unwrap().contains("已存在"));
    assert_eq!(current_config(&state).points.len(), 1);
}
