//! 远程控制（点位写入）handler
//!
//! 路由：
//! - GET  /api/devices/control/writable  -> list_writable_points
//! - GET  /api/devices/control/commands   -> list_commands
//!
//! 旧 `POST /api/devices/control/send` 已下线（DD-55）。写入统一走
//! `POST /api/point-tools/write`，由 `points::write_points_core` 复用同一套
//! 白名单、三态结果、审计和幂等逻辑。

use std::sync::Arc;

use axum::extract::State;
use axum::Json;

use crate::web::types::{ApiError, ApiResponse, AppState};

use super::super::model::{ControlCommand, WritablePoint};

/// GET /api/devices/control/writable — 可写入点位列表
pub(crate) async fn list_writable_points(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<Vec<WritablePoint>>>, ApiError> {
    let cfg = state.config.load_full();
    let mut writable: Vec<WritablePoint> = Vec::new();
    for p in &cfg.points {
        // S11: 写入白名单——仅返回显式标记 writable=true 的点位，
        // 避免前端/调用方把只读测点当成可控点下发到设备。
        if !p.writable {
            continue;
        }
        let device_name = cfg
            .devices
            .as_ref()
            .and_then(|d| {
                d.iter()
                    .find(|x| x.id == p.device_id.clone().unwrap_or_default())
            })
            .map(|d| d.name.clone())
            .unwrap_or_else(|| p.bus.clone());
        writable.push(WritablePoint {
            id: p.id.clone(),
            name: p.name.clone().unwrap_or_else(|| p.id.clone()),
            data_type: p.data_type.clone().unwrap_or_else(|| "float".to_string()),
            device_id: p.device_id.clone().unwrap_or_default(),
            device_name,
        });
    }
    Ok(Json(ApiResponse::ok(writable)))
}

/// GET /api/devices/control/commands — 控制命令历史
///
/// 从审计日志中提取控制相关操作。审计 detail 格式为 `{name}={value}`
/// （统一写入口写入），失败记录带 ` [失败: ...]` 后缀——解析时拆出真实
/// 写入值与成败状态（此前 write_value 恒 0.0、status 恒 success，属假数据）。
pub(crate) async fn list_commands(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<Vec<ControlCommand>>>, ApiError> {
    use gateway_core::engine::audit::AuditFilter;
    use gateway_core::engine::write::{parse_write_detail, ParsedWriteStatus};
    let cfg = state.config.load_full();
    let entries = state
        .platform
        .audit
        .list(AuditFilter {
            action: Some("point.write".to_string()),
            target: None,
            source: None,
            ts_from: None,
            ts_to: None,
            limit: Some(50),
        })
        .map_err(ApiError::from)?;

    let commands: Vec<ControlCommand> = entries
        .into_iter()
        .map(|e| {
            // ROI-35 / DD-35：统一解析写审计 detail（`[失败:` = 明确失败，
            // `[超时:` = 结果未知）。解析失败的值不再回退成 0，而是标为未知。
            let parsed = parse_write_detail(&e.detail);
            let status = match parsed.status {
                ParsedWriteStatus::Ok => "success",
                ParsedWriteStatus::Failed => "failed",
                ParsedWriteStatus::Uncertain => "uncertain",
            }
            .to_string();
            let point_name = parsed.name;
            // DD-36：「设备名称」列取真实设备名，而不是把 device_id 再抄一遍。
            let device_name = cfg
                .devices
                .as_ref()
                .and_then(|d| d.iter().find(|x| x.id == e.target))
                .map(|d| d.name.clone())
                .unwrap_or_else(|| e.target.clone());
            ControlCommand {
                id: format!("cmd-{}", e.ts),
                device_id: e.target.clone(),
                device_name,
                // 审计未存 point_id（detail 只有点位名），point_id 暂以点位名填充
                point_id: point_name.clone(),
                point_name,
                write_value: parsed.value,
                operator: e.source.clone(),
                status,
                created_at: e.ts,
                executed_at: Some(e.ts),
                result: Some(e.detail),
            }
        })
        .collect();

    Ok(Json(ApiResponse::ok(commands)))
}
