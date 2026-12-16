//! 批量地址偏移（仅 Modbus 点位）
//!
//! 修改 PointConfig.address_num 并同步重建展示地址 `address`，热重载。
//! 其他协议以 `address` 字符串寻址（格式因协议而异），不能按 `address_num`
//! 做数值偏移——旧实现照样返回 updated=N 却完全不影响寻址，属假成功。

use std::sync::Arc;

use axum::{extract::State, Json};
use gateway_core::config::{modbus_display_address, PointConfig};
use serde::{Deserialize, Serialize};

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
        // B11：仅 Modbus 点位支持 address_num 偏移；列出不支持偏移的点位会诱导误选。
        .filter(|p| offset_supported(p))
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

/// 该点位是否支持按 `address_num` 做数值偏移（仅 Modbus）。
pub(super) fn offset_supported(p: &PointConfig) -> bool {
    p.protocol.eq_ignore_ascii_case("modbus")
}

/// 偏移前置校验：协议必须支持、结果不得越界；整批校验失败则整批不写盘。
pub(super) fn validate_offset_targets(
    points: &[PointConfig],
    ids: &[String],
    offset: i64,
) -> Result<(), ApiError> {
    // 先整批校验：越界一律拒绝，不做限幅。限幅会把多个点位悄悄压到 0 / 65535
    // （撞同一寄存器地址、采集错乱）且接口仍报成功，与 WRITE_OUT_OF_RANGE
    // 「限幅会悄悄改写用户意图，直接拒绝」的既定原则相反。
    for p in points {
        if !ids.contains(&p.id) {
            continue;
        }
        if !offset_supported(p) {
            return Err(ApiError::bad_request(format!(
                "点位 {} 使用协议 {}，不支持按 address_num 偏移（仅 Modbus 点位支持地址偏移）",
                p.id, p.protocol
            )));
        }
        // 用 i128 运算：offset 来自用户输入，i64 下 `cur + offset` 可能溢出
        // （debug 构建直接 panic），必须先扩位再判界。
        let cur = p.address_num.unwrap_or(0) as i128;
        let next = cur + offset as i128;
        if next < 0 || next > u16::MAX as i128 {
            return Err(ApiError::with_code(
                codes::WRITE_OUT_OF_RANGE,
                format!(
                    "点位 {} 地址偏移后越界：{} {:+} = {}（允许 0–{}）",
                    p.id,
                    cur,
                    offset,
                    next,
                    u16::MAX
                ),
            ));
        }
    }
    Ok(())
}

pub(crate) async fn offset_apply(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ApplyOffsetRequest>,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    // D2/R3: 统一配置写事务（加锁 → 快照克隆 → 修改 → commit 落盘热应用）
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    let count = {
        let new_cfg = tx.new_cfg();
        validate_offset_targets(&new_cfg.points, &req.ids, req.offset)?;
        let mut count = 0usize;
        for p in &mut new_cfg.points {
            if !req.ids.contains(&p.id) {
                continue;
            }
            let next = (p.address_num.unwrap_or(0) as i128 + req.offset as i128) as u16;
            if p.address_num != Some(next) {
                p.address_num = Some(next);
                // B11：同步重建 Modbus 展示地址，避免界面仍显示偏移前地址。
                p.address = modbus_display_address(p.function_code, Some(next))
                    .unwrap_or_else(|| next.to_string());
                count += 1;
            }
        }
        count
    };
    tx.commit(&state).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn point(id: &str, protocol: &str, address_num: Option<u16>) -> PointConfig {
        PointConfig {
            id: id.into(),
            protocol: protocol.into(),
            address_num,
            function_code: Some(3),
            ..Default::default()
        }
    }

    #[test]
    fn only_modbus_points_are_offset_supported() {
        assert!(offset_supported(&point("m", "modbus", Some(0))));
        assert!(offset_supported(&point("M", "MODBUS", Some(0))));
        assert!(!offset_supported(&point("d", "dlt645", Some(0))));
        assert!(!offset_supported(&point("i", "iec104", Some(0))));
    }

    #[test]
    fn offset_rejects_non_modbus_selected_points() {
        let ids = vec!["d".to_string()];
        match validate_offset_targets(&[point("d", "dlt645", Some(10))], &ids, 1) {
            Err(e) => assert!(
                e.message.contains("不支持按 address_num 偏移"),
                "应明确拒绝非 Modbus 点位: {}",
                e.message
            ),
            Ok(()) => panic!("非 Modbus 点位必须被拒绝，不能假成功"),
        }
        assert!(
            validate_offset_targets(&[point("m", "modbus", Some(10))], &["m".into()], 1).is_ok()
        );
        assert!(
            validate_offset_targets(&[point("m", "modbus", Some(10))], &["m".into()], -11).is_err()
        );
        // 未选中的非 Modbus 点位不影响批次
        assert!(validate_offset_targets(
            &[
                point("d", "dlt645", Some(1)),
                point("m", "modbus", Some(10))
            ],
            &["m".into()],
            1
        )
        .is_ok());
    }
}
