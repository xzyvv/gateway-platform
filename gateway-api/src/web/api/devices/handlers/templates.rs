//! 设备模板 handler
//!
//! 原实现寄居在 `api/history`（模板属设备域，不属历史域，容易让改端点的人多跑一处
//! grep），路由与 handler 一并迁入设备域；**URL 与鉴权策略保持不变**：
//! - GET    /api/templates        -> list_templates
//! - POST   /api/templates        -> save_template
//! - DELETE /api/templates/:name  -> delete_template

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    response::{IntoResponse, Json},
};
use gateway_core::config::{DeviceConfig, DeviceTemplate, PointConfig};

use crate::web::types::{ApiError, AppState};

/// 模板保存前的 DI 增量检查。
///
/// 直接把候选模板写进管理器再展开会污染进程内状态，因此这里用当前模板快照
/// 构造候选点位：被引用模板通过“旧展开结果 vs 新展开结果”比较；尚未被设备
/// 引用的模板没有运行期身份，仅检查模板内部的规范化 DI 是否重复。
fn validate_template_data_id_conflicts(
    state: &Arc<AppState>,
    candidate: &DeviceTemplate,
) -> Result<(), ApiError> {
    let cfg = state.config.load_full();
    let devices: Vec<DeviceConfig> = cfg
        .devices
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|device| device.template == candidate.name)
        .cloned()
        .collect();

    if devices.is_empty() {
        let points: Vec<PointConfig> = candidate
            .points
            .iter()
            .map(|pt| {
                let mut p = PointConfig::default();
                p.id = pt.name.clone();
                p.protocol = candidate.protocol.clone();
                p.bus = String::new();
                p.address = String::new();
                p.data_id = pt.data_id.clone();
                p
            })
            .collect();
        let conflicts = gateway_core::config::find_increased_data_id_conflicts(&[], &points);
        if conflicts.is_empty() {
            return Ok(());
        }
        return Err(crate::web::config_apply::data_id_conflict_error(&conflicts));
    }

    // 候选模板尚未写入管理器：逐台用临时单点设备无法替换模板，故先比较
    // “该模板当前展开的点位”和“按候选内容手工展开的点位”，再替换全集对应项。
    // 这里只需要 DI 身份字段，不必复制完整模板展开/地址映射逻辑。
    let old_expanded = crate::web::config_apply::expand_points(state, &cfg);
    // expand_points 不带来源标记；显式点位 ID 集合可避免把同设备的手工点位
    // 误当成待替换的模板展开点过滤掉。
    let explicit_ids: std::collections::HashSet<&str> =
        cfg.points.iter().map(|p| p.id.as_str()).collect();
    let mut candidate_points = Vec::new();
    for device in &devices {
        for pt in &candidate.points {
            let mut p = PointConfig::default();
            p.id = format!("{}_{}", device.name, pt.name);
            p.device_id = Some(device.id.clone());
            p.bus = device.bus.clone();
            p.protocol = device.protocol.clone();
            // 与 TemplateManager::expand_device 一致：表计 address 是设备通信地址。
            p.address = device.address.clone();
            p.data_id = pt.data_id.clone();
            candidate_points.push(p);
        }
    }

    let new_expanded: Vec<PointConfig> = old_expanded
        .iter()
        .filter(|p| {
            if explicit_ids.contains(p.id.as_str()) {
                return true;
            }
            !devices.iter().any(|d| {
                d.id == p.device_id.as_deref().unwrap_or("")
                    || (p.device_id.is_none() && p.id.starts_with(&format!("{}_", d.name)))
            })
        })
        .cloned()
        .chain(candidate_points)
        .collect();
    let conflicts =
        gateway_core::config::find_increased_data_id_conflicts(&old_expanded, &new_expanded);
    if conflicts.is_empty() {
        Ok(())
    } else {
        Err(crate::web::config_apply::data_id_conflict_error(&conflicts))
    }
}

pub(crate) async fn list_templates(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let templates: Vec<_> = state.config.templates.list();
    Json(templates)
}

pub(crate) async fn save_template(
    State(state): State<Arc<AppState>>,
    Json(template): Json<DeviceTemplate>,
) -> Result<impl IntoResponse, ApiError> {
    // 与设备/点位配置写路径串行化，避免预检后、保存前设备引用发生变化。
    let _guard = state.config.config_reload_lock.lock().await;
    let name = template.name.clone();
    let point_count = template.points.len();
    validate_template_data_id_conflicts(&state, &template)?;
    state
        .config
        .templates
        .save_custom(template)
        .map_err(ApiError::from)?;
    // 模板是设备点位的展开来源，覆盖保存会影响引用它的全部设备，必须留痕
    state.platform.audit.log(
        "template.save",
        &format!("template:{}", name),
        &format!("points={}", point_count),
        "api",
    );
    Ok(Json(serde_json::json!({"status": "saved"})))
}

/// D5: 删除设备模板
pub(crate) async fn delete_template(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> Result<impl IntoResponse, ApiError> {
    state
        .config
        .templates
        .delete(&name)
        .map_err(ApiError::from)?;
    state.platform.audit.log(
        "template.delete",
        &format!("template:{}", name),
        "delete template",
        "api",
    );
    Ok(Json(serde_json::json!({"status": "deleted"})))
}
