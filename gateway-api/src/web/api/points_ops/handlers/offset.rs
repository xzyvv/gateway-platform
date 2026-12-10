//! 批量地址偏移
//!
//! 修改 PointConfig.address_num，热重载

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};

use super::find_replace::reload_points;
use crate::web::error_codes as codes;
use crate::web::types::{ApiError, ApiResponse, AppState};

#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct OffsetPointView {
    pub id: String,
    pub name: String,
    pub old_addr: u16,
    pub new_addr: u16,
    pub data_type: String,
    pub selected: bool,
}

#[derive(Deserialize)]
pub(crate) struct ApplyOffsetRequest {
    pub ids: Vec<String>,
    /// 地址偏移量，可正可负
    pub offset: i64,
}

pub(crate) async fn offset_list(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<Vec<OffsetPointView>>>, ApiError> {
    let cfg = state.config.load_full();
    let views: Vec<OffsetPointView> = cfg
        .points
        .iter()
        .map(|p| OffsetPointView {
            id: p.id.clone(),
            name: p.name.clone().unwrap_or_else(|| p.id.clone()),
            old_addr: p.address_num.unwrap_or(0),
            new_addr: p.address_num.unwrap_or(0),
            data_type: p.data_type.clone().unwrap_or_else(|| "f32".into()),
            selected: false,
        })
        .collect();
    Ok(Json(ApiResponse::ok(views)))
}

pub(crate) async fn offset_apply(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ApplyOffsetRequest>,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    let _guard = state.config.config_reload_lock.lock().await;
    let old = state.config.load_full();
    let mut new_cfg = old.as_ref().clone();
    // 先整批校验：越界一律拒绝，不做限幅。限幅会把多个点位悄悄压到 0 / 65535
    // （撞同一寄存器地址、采集错乱）且接口仍报成功，与 WRITE_OUT_OF_RANGE
    // 「限幅会悄悄改写用户意图，直接拒绝」的既定原则相反。
    for p in &new_cfg.points {
        if !req.ids.contains(&p.id) {
            continue;
        }
        // 用 i128 运算：offset 来自用户输入，i64 下 `cur + offset` 可能溢出
        // （debug 构建直接 panic），必须先扩位再判界。
        let cur = p.address_num.unwrap_or(0) as i128;
        let next = cur + req.offset as i128;
        if next < 0 || next > u16::MAX as i128 {
            return Err(ApiError::with_code(
                codes::WRITE_OUT_OF_RANGE,
                format!(
                    "点位 {} 地址偏移后越界：{} {:+} = {}（允许 0–{}）",
                    p.id,
                    cur,
                    req.offset,
                    next,
                    u16::MAX
                ),
            ));
        }
    }
    let mut count = 0usize;
    for p in &mut new_cfg.points {
        if !req.ids.contains(&p.id) {
            continue;
        }
        let next = (p.address_num.unwrap_or(0) as i128 + req.offset as i128) as u16;
        if p.address_num != Some(next) {
            p.address_num = Some(next);
            count += 1;
        }
    }
    reload_points(&state, &old, &new_cfg).await?;
    state.platform.audit.log(
        "point.offset",
        &format!("{} 个点位", req.ids.len()),
        &format!("address_num 偏移 {:+}，实际更新 {} 个", req.offset, count),
        "api",
    );
    Ok(Json(ApiResponse::ok(
        serde_json::json!({ "updated": count }),
    )))
}
