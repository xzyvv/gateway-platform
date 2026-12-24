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
            .map(|pt| PointConfig {
                id: pt.name.clone(),
                protocol: candidate.protocol.clone(),
                data_id: pt.data_id.clone(),
                ..PointConfig::default()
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
            candidate_points.push(PointConfig {
                id: format!("{}_{}", device.name, pt.name),
                device_id: Some(device.id.clone()),
                bus: device.bus.clone(),
                protocol: device.protocol.clone(),
                // 与 TemplateManager::expand_device 一致：表计 address 是设备通信地址。
                address: device.address.clone(),
                data_id: pt.data_id.clone(),
                ..PointConfig::default()
            });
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
    let mut candidate = template;
    candidate.name = candidate.name.trim().to_string();
    let name = candidate.name.clone();
    let point_count = candidate.points.len();
    validate_template_data_id_conflicts(&state, &candidate)?;
    // 保存前用候选模板执行与启动/配置保存相同的严格展开+跨源校验：
    // 任何模板/协议/点位冲突都必须在这里 400 拒绝，不能先落盘再靠只读宽松回退。
    let cfg = state.config.load_full();
    let expanded = gateway_core::config::expand_and_validate_config_points_with_template_override(
        &cfg,
        &state.config.templates,
        &candidate,
    )
    .map_err(|errs| {
        let first = errs.first().cloned().unwrap_or_default();
        let message = if errs.len() <= 1 {
            first
        } else {
            format!("{}；另有 {} 处展开点位配置错误", first, errs.len() - 1)
        };
        ApiError::bad_request(format!("设备模板展开校验失败: {message}"))
    })?;
    // P1-5：模板文件写入是同步磁盘 IO，放阻塞线程池避免占住 tokio worker。
    let templates = state.config.templates.clone();
    tokio::task::spawn_blocking(move || templates.save_custom(candidate))
        .await
        .map_err(|e| ApiError::internal(format!("save template task failed: {e}")))?
        .map_err(ApiError::from)?;
    // 模板是设备点位的展开来源：保存后立即按严格展开结果刷新运行中采集点位。
    let expanded: Vec<PointConfig> = expanded.into_iter().filter(|p| p.enabled).collect();
    state
        .north
        .gateway
        .reload_expanded_points(expanded)
        .await
        .map_err(|e| {
            ApiError::internal(format!(
                "模板已保存，但热更新采集点位失败，当前运行态可能仍使用旧模板: {e}"
            ))
        })?;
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
    // 与设备/点位配置写路径串行化：避免校验引用后、删除前有设备新增对该模板的引用。
    let _guard = state.config.config_reload_lock.lock().await;
    let cfg = state.config.load_full();
    // 被设备引用的模板不可删除：删除后设备展开失败，且下一次配置保存会因
    // validate_template_expansion 报模板缺失而被阻塞，必须由用户先处理设备。
    let referencing: Vec<String> = cfg
        .devices
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|d| d.template == name)
        .map(|d| {
            if d.name.trim().is_empty() {
                d.id.clone()
            } else {
                d.name.clone()
            }
        })
        .collect();
    if !referencing.is_empty() {
        return Err(ApiError::bad_request(format!(
            "模板 '{}' 正被 {} 台设备引用（{}），请先修改或删除这些设备后再删除模板",
            name,
            referencing.len(),
            referencing.join("、")
        )));
    }
    if state.config.templates.get(&name).is_none() {
        return Err(ApiError::not_found(format!("模板 '{}' 不存在", name)));
    }
    // P1-5：模板文件删除是同步磁盘 IO，放阻塞线程池。
    let templates = state.config.templates.clone();
    let name_for_delete = name.clone();
    tokio::task::spawn_blocking(move || templates.delete(&name_for_delete))
        .await
        .map_err(|e| ApiError::internal(format!("delete template task failed: {e}")))?
        .map_err(ApiError::from)?;
    state.platform.audit.log(
        "template.delete",
        &format!("template:{}", name),
        "delete template",
        "api",
    );
    Ok(Json(serde_json::json!({"status": "deleted"})))
}
