//! 批量点位克隆
//!
//! 从源设备复制点位到目标设备。
//!
//! D-02：原 `GET /api/points/clone/sources` 与 `/clone/targets` 逐行等价
//! （同一份设备列表、同一份 point_count 统计，仅响应类型名不同），
//! 已合并为单一 `GET /api/point-tools/clone/devices`；前端源/目标两个下拉共用同一名单。

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};

use crate::web::types::{ApiError, ApiResponse, AppState};
use gateway_core::config::{DeviceConfig, PointConfig};

/// 可参与克隆的设备（源与目标共用同一列表）。
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct CloneDevice {
    pub id: String,
    pub name: String,
    pub point_count: usize,
}

#[derive(Deserialize)]
pub(crate) struct CloneApplyRequest {
    pub source_device_id: String,
    pub target_device_ids: Vec<String>,
    /// 克隆后点位名后缀（如 "_copy"），允许为空
    #[serde(default)]
    pub name_suffix: String,
}

/// GET /api/point-tools/clone/devices — 克隆源/目标设备名单
pub(crate) async fn clone_devices(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<Vec<CloneDevice>>>, ApiError> {
    let cfg = state.config.load_full();
    let devices = cfg.devices.clone().unwrap_or_default();
    let views = devices
        .iter()
        .map(|d| CloneDevice {
            id: d.id.clone(),
            name: d.name.clone(),
            point_count: cfg
                .points
                .iter()
                .filter(|p| p.device_id.as_deref() == Some(d.id.as_str()))
                .count(),
        })
        .collect();
    Ok(Json(ApiResponse::ok(views)))
}

pub(crate) async fn clone_apply(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CloneApplyRequest>,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    // D2/R3: 统一配置写事务（加锁 → 快照克隆 → 修改 → commit 落盘热应用）
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    let total = {
        let new_cfg = tx.new_cfg();

        // 1. 取源设备所有点位（克隆定义）
        let src_points: Vec<gateway_core::config::PointConfig> = new_cfg
            .points
            .iter()
            .filter(|p| p.device_id.as_deref() == Some(req.source_device_id.as_str()))
            .cloned()
            .collect();
        if src_points.is_empty() {
            return Err(ApiError::not_found(format!(
                "no points on device {}",
                req.source_device_id
            )));
        }

        // 2. 校验目标设备存在
        let devices = new_cfg.devices.clone().unwrap_or_default();
        for tid in &req.target_device_ids {
            if !devices.iter().any(|d| &d.id == tid) {
                return Err(ApiError::not_found(format!(
                    "target device {} not found",
                    tid
                )));
            }
        }

        // 3. 对每个目标设备，克隆源点位（重命名 + 调整 id）
        let mut total = 0usize;
        let suffix = if req.name_suffix.is_empty() {
            String::new()
        } else {
            req.name_suffix
        };
        for tid in &req.target_device_ids {
            let target = devices
                .iter()
                .find(|d| &d.id == tid)
                .ok_or_else(|| ApiError::not_found(format!("target device {} not found", tid)))?;
            for src in &src_points {
                let mut new_p = src.clone();
                // id = 源 id + "_" + 目标设备 id（保证唯一）
                new_p.id = format!("{}_{}", src.id, tid);
                if let Some(n) = &mut new_p.name {
                    *n = format!("{}{}", n, suffix);
                }
                new_p.device_id = Some(tid.clone());
                // B10：改绑到目标设备的寻址上下文（总线/从站/设备级地址），
                // 否则克隆点仍从源总线/源从站轮询，目标设备永远拿不到数据。
                rebind_cloned_point(&mut new_p, target)?;
                // 跳过已存在
                if new_cfg.points.iter().any(|p| p.id == new_p.id) {
                    continue;
                }
                new_cfg.points.push(new_p);
                total += 1;
            }
        }
        total
    };

    tx.commit(&state).await?;
    state.platform.audit.log(
        "point.clone",
        &req.source_device_id,
        &format!(
            "克隆 {} 个点位 → {}",
            total,
            req.target_device_ids.join(",")
        ),
        "api",
    );
    Ok(Json(ApiResponse::ok(serde_json::json!({
        "total": total,
        "targets": req.target_device_ids,
    }))))
}

/// B10：把克隆点位改绑到目标设备的寻址上下文。
///
/// - 协议必须与目标设备一致（不同协议参数/帧语义不同，克隆只会得到坏点位）；
/// - `bus` / `slave_id` 始终取目标设备；
/// - Modbus 的 `address`/`address_num`（寄存器偏移）与 IEC104 的 `address_num`
///   （点位 IOA）是点位级地址，保留源值；
/// - 其余协议 `address` 是设备级地址（设备模板展开口径与 `device.address` 同源），
///   改绑为目标设备地址。
fn rebind_cloned_point(new_p: &mut PointConfig, target: &DeviceConfig) -> Result<(), ApiError> {
    if !new_p.protocol.eq_ignore_ascii_case(&target.protocol) {
        return Err(ApiError::bad_request(format!(
            "目标设备 {} 协议为 {}，与源点位 {} 的协议 {} 不一致，无法克隆",
            target.name, target.protocol, new_p.id, new_p.protocol
        )));
    }
    new_p.bus = target.bus.clone();
    new_p.slave_id = target.slave_id;
    if !new_p.protocol.eq_ignore_ascii_case("modbus")
        && !new_p.protocol.eq_ignore_ascii_case("iec104")
    {
        new_p.address = target.address.clone();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(protocol: &str, bus: &str, address: &str, slave_id: Option<u8>) -> DeviceConfig {
        serde_json::from_value(serde_json::json!({
            "id": "target",
            "name": "目标设备",
            "template": "空模板",
            "bus": bus,
            "protocol": protocol,
            "address": address,
            "slave_id": slave_id,
            "interval": 10
        }))
        .expect("构造目标设备配置")
    }

    fn point(protocol: &str, bus: &str, address: &str, slave_id: Option<u8>) -> PointConfig {
        PointConfig {
            id: "src".into(),
            protocol: protocol.into(),
            bus: bus.into(),
            address: address.into(),
            slave_id,
            address_num: if protocol.eq_ignore_ascii_case("modbus") {
                Some(0)
            } else {
                None
            },
            ..Default::default()
        }
    }

    #[test]
    fn clone_modbus_rebinds_bus_and_slave_but_keeps_register_address() {
        let mut p = point("modbus", "bus-src", "30001", Some(1));
        let target = target("modbus", "bus-dst", "5", Some(9));
        if rebind_cloned_point(&mut p, &target).is_err() {
            panic!("同协议应可克隆");
        }
        assert_eq!(p.bus, "bus-dst", "必须改绑目标总线");
        assert_eq!(p.slave_id, Some(9), "必须改绑目标从站");
        assert_eq!(p.address, "30001", "Modbus 寄存器展示地址是点位级，保留");
        assert_eq!(p.address_num, Some(0), "Modbus 寄存器偏移是点位级，保留");
    }

    #[test]
    fn clone_non_modbus_rebinds_device_level_address() {
        let mut p = point("dlt645", "bus-src", "000000000001", Some(1));
        let target = target("dlt645", "bus-dst", "000000000002", Some(2));
        if rebind_cloned_point(&mut p, &target).is_err() {
            panic!("同协议应可克隆");
        }
        assert_eq!(p.bus, "bus-dst");
        assert_eq!(p.slave_id, Some(2));
        assert_eq!(p.address, "000000000002", "设备级地址必须改绑目标设备");
    }

    #[test]
    fn clone_rejects_protocol_mismatch() {
        let mut p = point("modbus", "bus-src", "30001", Some(1));
        let target = target("dlt645", "bus-dst", "000000000002", Some(2));
        match rebind_cloned_point(&mut p, &target) {
            Err(err) => assert!(
                err.message.contains("协议"),
                "错误应说明协议不一致: {}",
                err.message
            ),
            Ok(()) => panic!("跨协议克隆必须拒绝"),
        }
        assert_eq!(p.bus, "bus-src", "失败时不得部分改写");
    }
}
