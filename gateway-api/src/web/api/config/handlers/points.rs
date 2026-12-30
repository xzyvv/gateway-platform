//! 测点 CRUD handler（从原 handlers.rs 拆分）
//!
//! 路由：
//! - GET    /api/devices/:id/points -> list_points
//! - POST   /api/devices/:id/points -> create_point
//! - PUT    /api/points/:id         -> update_point
//! - DELETE /api/points/:id         -> delete_point（软删除，进回收站）
//! - GET    /api/point-trash       -> list_point_trash
//! - DELETE /api/point-trash       -> purge_all_point_trash
//! - DELETE /api/point-trash/:id   -> purge_point
//! - POST   /api/points/:id/restore -> restore_point

use super::*;
use crate::web::clock::now_ms;
use crate::web::error_codes as codes;
use crate::web::services::{is_valid_protocol, normalize_protocol, protocol_error_message};
use gateway_core::engine::error::{GatewayError, GatewayResult};

/// 回收站容量上限：按 `deleted_at_ms` 只保留最新 200 条
pub(crate) const POINT_TRASH_MAX: usize = 200;

/// 回收站保留时长：30 天（毫秒），超期条目在写入时顺带清理
pub(crate) const POINT_TRASH_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// 把某设备下的全部点位移入回收站，返回移入数量（其余点位原样保留）。
///
/// 删除设备时的级联清理必须走这里，而不是直接 `retain` 丢弃：
/// 与 `delete_point` / `edit_points` 保持同一套软删语义，误删设备后
/// 点位仍可按 id 逐个恢复。
pub(crate) fn cascade_points_of_device(cfg: &mut GatewayConfig, device_id: &str) -> usize {
    let mut moved = 0usize;
    let mut kept = Vec::with_capacity(cfg.points.len());
    for point in std::mem::take(&mut cfg.points) {
        if point.device_id.as_deref() == Some(device_id) {
            push_trash(
                cfg,
                PointTrashEntry {
                    point,
                    deleted_at_ms: now_ms(),
                },
            );
            moved += 1;
        } else {
            kept.push(point);
        }
    }
    cfg.points = kept;
    moved
}

/// 写入回收站，并顺带执行 TTL + 容量清理（所有软删除入口共用）。
///
/// 容量裁剪在写入时做（而非读取时），保证落盘配置文件本身不无限膨胀。
pub(crate) fn push_trash(cfg: &mut GatewayConfig, entry: PointTrashEntry) {
    let now = entry.deleted_at_ms;
    let trash = cfg.point_trash.get_or_insert_with(Vec::new);
    trash.push(entry);
    // TTL：早于 now-30 天的条目直接丢弃
    trash.retain(|e| now.saturating_sub(e.deleted_at_ms) <= POINT_TRASH_TTL_MS);
    // 容量：超限时按删除时间保留最新 200 条
    if trash.len() > POINT_TRASH_MAX {
        trash.sort_by_key(|a| std::cmp::Reverse(a.deleted_at_ms));
        trash.truncate(POINT_TRASH_MAX);
    }
}
// ===== 测点 CRUD =====

/// GET /api/devices/:id/points — 列出设备下测点
///
/// BUG-E：设备不存在时返回 404。原先无论设备是否存在都回 200 + 空数组，
/// 前端无法区分「设备没有点位」与「设备根本不存在」，会误判成配置没保存。
/// 点位来源改用 `expand_points`：模板化设备的点位由模板展开生成，不在 `cfg.points` 里，
/// 只查 `cfg.points` 会让模板设备的点位下拉恒为空。
pub async fn list_points(
    State(state): State<Arc<AppState>>,
    Path(device_id): Path<String>,
) -> Result<Json<ApiResponse<Vec<PointConfig>>>, ApiError> {
    let cfg = state.config.load_full();
    let device_exists = cfg
        .devices
        .as_ref()
        .is_some_and(|ds| ds.iter().any(|d| d.id == device_id));
    if !device_exists {
        return Err(ApiError::not_found(format!("设备 {device_id} 不存在")));
    }
    let points: Vec<PointConfig> = crate::web::config_apply::expand_points(&state, &cfg)
        .into_iter()
        .filter(|p| p.device_id.as_deref() == Some(&device_id))
        .collect();
    Ok(Json(ApiResponse::ok(points)))
}

/// POST /api/devices/:id/points — 新增测点
pub async fn create_point(
    State(state): State<Arc<AppState>>,
    Path(device_id): Path<String>,
    Json(mut payload): Json<PointPayload>,
) -> Result<ApiResponse<PointConfig>, ApiError> {
    // 协议名在 DTO 边界归一到规范小写（与 config::validate 同一口径）
    if let Some(p) = normalize_protocol(&payload.protocol) {
        payload.protocol = p.to_string();
    }
    // D2/R3: 统一配置写事务（加锁 → 快照克隆 → 校验修改 → commit 落盘热应用）
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    let point = {
        let cfg = tx.new_cfg();
        // Q17: 校验 device_id 存在性
        let device_exists = cfg
            .devices
            .as_ref()
            .map(|ds| ds.iter().any(|d| d.id == device_id))
            .unwrap_or(false);
        if !device_exists {
            return Ok(ApiResponse::err(codes::NOT_FOUND, "device not found"));
        }
        // Bug 108: 校验 ID 唯一性——避免覆盖已有测点（用户常常没意识到 id 已存在）。
        // BUG-H 同源：模板展开出来的点位虽然不在 cfg.points 里，但同样占用 id 空间，
        // 只查 cfg.points 会让用户建出「与模板点位同 id」的手动点位，展开合并后重复采集。
        if cfg.points.iter().any(|p| p.id == payload.id)
            || crate::web::config_apply::expand_points(&state, cfg)
                .iter()
                .any(|p| p.id == payload.id)
        {
            return Ok(ApiResponse::err(
                codes::INVALID_PARAM,
                format!("point id '{}' 已存在", payload.id),
            ));
        }
        if let Err(e) = validate_point(&payload, cfg) {
            return Ok(ApiResponse::err(codes::INVALID_PARAM, e.message()));
        }
        // N3: 总线/协议/表计地址必须继承所属设备
        if let Err(msg) = validate_point_inherits_device(
            cfg,
            &device_id,
            &payload.bus,
            &payload.protocol,
            &payload.address,
        ) {
            return Ok(ApiResponse::err(codes::INVALID_PARAM, msg));
        }
        let point = PointConfig {
            id: payload.id,
            device_id: Some(device_id),
            name: payload.name,
            bus: payload.bus,
            protocol: payload.protocol,
            address: payload.address,
            slave_id: payload.slave_id,
            address_num: payload.address_num,
            data_id: payload.data_id,
            function_code: payload.function_code,
            data_type: payload.data_type,
            byte_order: payload.byte_order,
            register_count: payload.register_count,
            interval: payload.interval,
            // ROI-11: 点位级读超时，None = 沿用总线
            timeout_ms: payload.timeout_ms,
            scale: payload.scale.unwrap_or(1.0),
            offset: payload.offset.unwrap_or(0.0),
            formula: payload.formula,
            ct_ratio: payload.ct_ratio,
            pt_ratio: payload.pt_ratio,
            report_policy: payload.report_policy.clone(),
            unit: payload.unit,
            alarm_high: payload.alarm_high,
            alarm_low: payload.alarm_low,
            modbus_register: payload.modbus_register,
            // S11: 写入白名单默认拒绝，需显式开启
            writable: payload.writable.unwrap_or(false),
            write_only: payload.write_only.unwrap_or(false),
            // ROI-06: 写入上下限，None=不限制
            write_min: payload.write_min,
            write_max: payload.write_max,
            verify_readback: payload.verify_readback.unwrap_or(false),
            description: payload.description,
            enabled: payload.enabled.unwrap_or(true),
        };
        let expanded = crate::web::config_apply::expand_points(&state, cfg);
        if let Some(conflict) = gateway_core::config::find_data_id_conflict(&expanded, &point, None)
        {
            return Err(crate::web::config_apply::data_id_conflict_error(&[
                conflict,
            ]));
        }
        cfg.points.push(point.clone());
        point
    };
    tx.commit(&state).await?;
    state.platform.audit.log(
        "point.create",
        &point.id,
        &format!(
            "device={} @ {}",
            point.device_id.as_deref().unwrap_or("-"),
            point.address
        ),
        "api",
    );
    Ok(ApiResponse::ok(point))
}

/// PUT /api/points/:id — 修改测点
pub async fn update_point(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(mut payload): Json<PointPayload>,
) -> Result<ApiResponse<()>, ApiError> {
    // 协议名在 DTO 边界归一到规范小写（与 config::validate 同一口径）
    if let Some(p) = normalize_protocol(&payload.protocol) {
        payload.protocol = p.to_string();
    }
    // D2/R3: 统一配置写事务
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    {
        let (old, cfg) = tx.split();
        // 字段级校验与创建同源（protocol/interval/scale/变比/功能码/周期冲突），
        // 只保留一份实现：此前这里内联复制了 7 条规则，改一边忘另一边就会
        // 出现「新增能过、改成同样值被拒」。
        if let Err(e) = validate_point(&payload, cfg) {
            return Ok(ApiResponse::err(codes::INVALID_PARAM, e.message()));
        }
        // Bug 39: validate device_id existence if specified
        if let Some(did) = &payload.device_id {
            let exists = cfg
                .devices
                .as_ref()
                .map(|ds| ds.iter().any(|d| &d.id == did))
                .unwrap_or(false);
            if !exists {
                return Ok(ApiResponse::err(
                    codes::NOT_FOUND,
                    format!("device id '{}' 不存在", did),
                ));
            }
        }
        // N3: 总线/协议必须继承所属设备。payload 带了 device_id 就用它，
        // 否则回退到该点位原属设备（编辑表单只改地址等字段时也要校验）。
        let owner_device_id = match payload.device_id.as_deref() {
            Some(did) => Some(did.to_string()),
            None => cfg
                .points
                .iter()
                .find(|p| p.id == id)
                .and_then(|p| p.device_id.clone()),
        };
        if let Some(did) = owner_device_id {
            if let Err(msg) = validate_point_inherits_device(
                cfg,
                &did,
                &payload.bus,
                &payload.protocol,
                &payload.address,
            ) {
                return Ok(ApiResponse::err(codes::INVALID_PARAM, msg));
            }
        }
        let found = cfg.points.iter_mut().find(|p| p.id == id).map(|p| {
            // Bug 39: only update device_id if payload provides one; keep existing otherwise
            if let Some(did) = &payload.device_id {
                p.device_id = Some(did.clone());
            }
            if let Some(n) = payload.name.clone() {
                p.name = Some(n);
            }
            p.bus = payload.bus.clone();
            p.protocol = payload.protocol.clone();
            p.address = payload.address.clone();
            p.slave_id = payload.slave_id;
            p.address_num = payload.address_num;
            p.data_id = payload.data_id.clone();
            p.function_code = payload.function_code;
            p.data_type = payload.data_type.clone();
            p.byte_order = payload.byte_order.clone();
            p.register_count = payload.register_count;
            p.interval = payload.interval;
            // ROI-11: PUT 整行覆盖，未传即回退为沿用总线超时
            p.timeout_ms = payload.timeout_ms;
            if let Some(s) = payload.scale {
                p.scale = s;
            }
            if let Some(o) = payload.offset {
                p.offset = o;
            }
            // BUG-B 收尾：unit 必须是「整行覆盖」语义。前端清空单位时传 undefined（JSON 里
            // 直接省略 → None），若沿用「有值才写」就再也无法清除已存的单位。所有调用方
            // （点位表单 / 行内编辑 / 批量编辑）都回传整行 PointConfig，改成无条件赋值安全。
            p.unit = payload.unit.clone();
            // BUG-B：以下字段此前完全没有落盘路径（结构体本身缺字段），
            // 编辑表单改了不生效。现按「有值即覆盖」语义写入。
            p.formula = payload.formula.clone();
            p.ct_ratio = payload.ct_ratio;
            p.pt_ratio = payload.pt_ratio;
            p.report_policy = payload.report_policy.clone();
            p.alarm_high = payload.alarm_high;
            p.alarm_low = payload.alarm_low;
            p.modbus_register = payload.modbus_register;
            // S11: 可显式开关写入白名单
            if let Some(w) = payload.writable {
                p.writable = w;
            }
            // 只写标记：与 writable 同口径，缺键保留原值，显式 true/false 才覆盖
            if let Some(wo) = payload.write_only {
                p.write_only = wo;
            }
            // ROI-06: PUT 为整行覆盖语义，未传即清除限制（与 alarm_high/low 一致）
            p.write_min = payload.write_min;
            p.write_max = payload.write_max;
            p.verify_readback = payload.verify_readback.unwrap_or(false);
            // 描述同为单位/报警阈值口径：PUT 整行覆盖，传 null/省略即清空
            p.description = payload.description.clone();
            // 启用状态：缺键保留原值（兼容旧客户端精简提交体），显式 false/true 才覆盖
            if let Some(en) = payload.enabled {
                p.enabled = en;
            }
        });
        if found.is_none() {
            return Ok(ApiResponse::err(codes::NOT_FOUND, "point not found"));
        }
        let expanded = crate::web::config_apply::expand_points(&state, cfg);
        if let Some(updated) = cfg.points.iter().find(|p| p.id == id) {
            let original = old.points.iter().find(|p| p.id == id);
            let addressing_changed = original.is_none_or(|before| {
                gateway_core::config::meter_addressing_changed(before, updated)
            });
            if addressing_changed {
                if let Some(conflict) =
                    gateway_core::config::find_data_id_conflict(&expanded, updated, Some(&id))
                {
                    return Err(crate::web::config_apply::data_id_conflict_error(&[
                        conflict,
                    ]));
                }
            }
        }
    }
    tx.commit(&state).await?;
    state
        .platform
        .audit
        .log("point.update", &id, "更新点位配置", "api");
    Ok(ApiResponse::ok(()))
}

/// DELETE /api/points/:id — 删除测点（软删除：移入回收站）
pub async fn delete_point(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<ApiResponse<()>, ApiError> {
    // D2/R3: 统一配置写事务
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    {
        let cfg = tx.new_cfg();
        let Some(pos) = cfg.points.iter().position(|p| p.id == id) else {
            return Ok(ApiResponse::err(codes::NOT_FOUND, "point not found"));
        };
        let point = cfg.points.remove(pos);
        push_trash(
            cfg,
            PointTrashEntry {
                point,
                deleted_at_ms: now_ms(),
            },
        );
    }
    tx.commit(&state).await?;
    state
        .platform
        .audit
        .log("point.delete", &id, "软删除（移入回收站）", "api");
    Ok(ApiResponse::ok(()))
}

/// POST /api/points/:id/restore — 从回收站恢复测点
pub async fn restore_point(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<ApiResponse<PointConfig>, ApiError> {
    // D2/R3: 统一配置写事务
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    let point = {
        let cfg = tx.new_cfg();
        let Some(pos) = cfg
            .point_trash
            .as_ref()
            .and_then(|t| t.iter().position(|e| e.point.id == id))
        else {
            return Ok(ApiResponse::err(codes::NOT_FOUND, "point not found"));
        };
        // BUG-H 同源：模板展开出来的点位虽然不在 cfg.points 里，但同样占用 id 空间。
        // 恢复路径原先只查 cfg.points，会把「与模板点位同 id」的手动点位恢复回来，
        // 展开合并后同一地址重复采集（创建路径已拦，恢复路径漏了）。
        if cfg.points.iter().any(|p| p.id == id)
            || crate::web::config_apply::expand_points(&state, cfg)
                .iter()
                .any(|p| p.id == id)
        {
            return Ok(ApiResponse::err(
                codes::DUPLICATE_ID,
                "点位 id 已存在（含模板展开点位），无法恢复",
            ));
        }
        // 恢复前校验所属设备仍在：否则会产出 device_id 指向不存在设备的孤儿点位，
        // 采集端找不到设备、表单里设备下拉为空，用户很难看出根因。
        // 创建路径有 validate_point_inherits_device 拦这种组合，恢复路径原先绕过了它。
        // 拒绝而非自动补建设备：补建出的设备没有总线/协议，仍是错配置。
        let owner_device = cfg
            .point_trash
            .as_ref()
            .and_then(|t| t.get(pos))
            .and_then(|e| e.point.device_id.clone());
        if let Some(did) = owner_device {
            let exists = cfg
                .devices
                .as_ref()
                .is_some_and(|ds| ds.iter().any(|d| d.id == did));
            if !exists {
                return Ok(ApiResponse::err(
                    codes::NOT_FOUND,
                    format!("所属设备 '{}' 已删除，请先重新创建该设备再恢复点位", did),
                ));
            }
            // 与创建路径对齐：回收期间设备可能换过总线/协议，恢复前必须校验继承关系，
            // 否则恢复出的点位与设备拓扑不一致，静默按旧总线/协议采集。
            if let Some(p) = cfg
                .point_trash
                .as_ref()
                .and_then(|t| t.get(pos))
                .map(|e| &e.point)
            {
                if let Err(msg) =
                    validate_point_inherits_device(cfg, &did, &p.bus, &p.protocol, &p.address)
                {
                    return Ok(ApiResponse::err(codes::INVALID_PARAM, msg));
                }
            }
        }
        let entry = match cfg.point_trash.as_mut() {
            Some(t) if pos < t.len() => t.remove(pos),
            _ => return Ok(ApiResponse::err(codes::NOT_FOUND, "point not found")),
        };
        if cfg.point_trash.as_ref().is_some_and(|t| t.is_empty()) {
            cfg.point_trash = None;
        }
        let point = entry.point;
        cfg.points.push(point.clone());
        point
    };
    tx.commit(&state).await?;
    state
        .platform
        .audit
        .log("point.restore", &id, "从回收站恢复点位", "api");
    Ok(ApiResponse::ok(point))
}

/// GET /api/point-trash — 列出回收站（按删除时间倒序）
pub async fn list_point_trash(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<Vec<PointTrashEntry>>>, ApiError> {
    let cfg = state.config.load_full();
    let mut trash = cfg.point_trash.clone().unwrap_or_default();
    trash.sort_by_key(|a| std::cmp::Reverse(a.deleted_at_ms));
    Ok(Json(ApiResponse::ok(trash)))
}

/// DELETE /api/point-trash/:id — 彻底删除回收站中的单条
pub async fn purge_point(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<ApiResponse<()>, ApiError> {
    // D2/R3: 统一配置写事务
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    {
        let cfg = tx.new_cfg();
        let removed = match cfg.point_trash.as_mut() {
            Some(trash) => {
                let before = trash.len();
                trash.retain(|e| e.point.id != id);
                before - trash.len()
            }
            None => 0,
        };
        if removed == 0 {
            return Ok(ApiResponse::err(codes::NOT_FOUND, "point not found"));
        }
        if cfg.point_trash.as_ref().is_some_and(|t| t.is_empty()) {
            cfg.point_trash = None;
        }
    }
    tx.commit(&state).await?;
    state
        .platform
        .audit
        .log("point.trash.purge", &id, "彻底删除回收站点位", "api");
    Ok(ApiResponse::ok(()))
}

/// DELETE /api/point-trash — 清空回收站（全部彻底删除）
pub async fn purge_all_point_trash(
    State(state): State<Arc<AppState>>,
) -> Result<ApiResponse<()>, ApiError> {
    // D2/R3: 统一配置写事务
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    tx.new_cfg().point_trash = None;
    tx.commit(&state).await?;
    state
        .platform
        .audit
        .log("point.trash.clear", "all", "清空回收站", "api");
    Ok(ApiResponse::ok(()))
}

/// 测点新建 / 修改请求共用的字段级校验。
///
/// 规则与文案统一来自 `gateway_core::config::validate` 的公共纯函数 / `domain`：
/// 这里只做 DTO 字段到核心校验函数的转发，不另写一套阈值或提示文案。
fn validate_point(payload: &PointPayload, cfg: &GatewayConfig) -> GatewayResult<()> {
    if payload.protocol.is_empty() {
        return Err(GatewayError::Config("protocol 不能为空".into()));
    }
    // 协议合法性：与 config::validate 共用 domain 协议白名单判定（大小写不敏感）
    if !is_valid_protocol(&payload.protocol) {
        return Err(GatewayError::Config(protocol_error_message(
            &payload.protocol,
        )));
    }
    // 采集周期必须小于北向上报周期：与 update_point / validate_cycle_conflict 三处同源。
    if cfg.north_publish_enabled() && payload.interval >= cfg.mqtt.publish_interval {
        return Err(GatewayError::Config(format!(
            "采集周期必须小于北向上报周期（当前 {}s）",
            cfg.mqtt.publish_interval
        )));
    }
    // 其余点位语义规则统一来自 core 的单一来源 `point_semantic_errors`：
    // 与 validate_all / validate_expanded_points / validate_template 同口径，
    // 不再在此维护第二份阈值、协议分流或提示文案。
    let view = gateway_core::config::PointConfig {
        id: payload.id.clone(),
        bus: payload.bus.clone(),
        protocol: payload.protocol.clone(),
        address: payload.address.clone(),
        slave_id: payload.slave_id,
        address_num: payload.address_num,
        data_id: payload.data_id.clone(),
        function_code: payload.function_code,
        data_type: payload.data_type.clone(),
        byte_order: payload.byte_order.clone(),
        register_count: payload.register_count,
        interval: payload.interval,
        timeout_ms: payload.timeout_ms,
        scale: payload.scale.unwrap_or(1.0),
        offset: payload.offset.unwrap_or(0.0),
        formula: payload.formula.clone(),
        ct_ratio: payload.ct_ratio,
        pt_ratio: payload.pt_ratio,
        report_policy: payload.report_policy.clone(),
        unit: payload.unit.clone(),
        write_min: payload.write_min,
        write_max: payload.write_max,
        verify_readback: payload.verify_readback.unwrap_or(false),
        enabled: payload.enabled.unwrap_or(true),
        ..Default::default()
    };
    let ctx = gateway_core::config::PointRuleContext {
        cjt188_di_digits_len: gateway_core::config::cjt188_di_len_for_bus(
            &payload.protocol,
            &payload.bus,
            &cfg.buses,
        ),
        include_field_validators: true,
    };
    if let Some(msg) = gateway_core::config::point_semantic_errors(&view, &ctx)
        .into_iter()
        .next()
    {
        let msg = if msg.contains("function_code") {
            format!("{msg}；功能码写错会长期采不到值或写错寄存器")
        } else {
            msg
        };
        return Err(GatewayError::Config(msg));
    }
    Ok(())
}

/// N3: 点位总线/协议/表计地址必须继承所属设备。
///
/// 点位按 `bus` 路由到具体采集器、按 `protocol` 解析报文。任一项与设备不一致时，
/// 采集器按设备总线建不出来、或按错误协议读寄存器，该点位必然长期采不到值，
/// 而后端既不报错也不提示——属于「配置静默失效」，必须在写入时拦下。
/// DLT645/CJT188 的 `point.address` 是表计通信地址，必须与设备 address 一致，
/// 否则点位实际向另一块表建帧，设备页显示的表地址与采集目标不一致。
fn validate_point_inherits_device(
    cfg: &GatewayConfig,
    device_id: &str,
    bus: &str,
    protocol: &str,
    address: &str,
) -> Result<(), String> {
    let devices = cfg.devices.as_ref();
    let Some(dev) = devices.and_then(|ds| ds.iter().find(|d| d.id == device_id)) else {
        return Ok(());
    };
    // 与配置门禁同口径：总线名按 trim 比较，协议名忽略大小写比较
    if dev.bus.trim() != bus.trim() {
        return Err(format!(
            "点位总线 '{}' 与设备 '{}' 的总线 '{}' 不一致：点位总线必须继承所属设备，如需更换请到设备列表修改",
            bus, dev.id, dev.bus
        ));
    }
    if !dev.protocol.trim().eq_ignore_ascii_case(protocol.trim()) {
        return Err(format!(
            "点位协议 '{}' 与设备 '{}' 的协议 '{}' 不一致：点位协议必须继承所属设备",
            protocol, dev.id, dev.protocol
        ));
    }
    if crate::web::services::is_meter_protocol(&dev.protocol) && !dev.address.trim().is_empty() {
        let norm = |s: &str| -> String {
            let t = s.trim().trim_start_matches('0');
            if t.is_empty() {
                "0".into()
            } else {
                t.into()
            }
        };
        if norm(&dev.address) != norm(address) {
            return Err(format!(
                "点位表地址 '{}' 与设备 '{}' 的表地址 '{}' 不一致：表计点位地址必须继承所属设备，如需更换请到设备列表修改",
                address, dev.id, dev.address
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
