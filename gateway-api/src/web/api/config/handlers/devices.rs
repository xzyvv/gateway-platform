//! 设备 CRUD handler（从原 handlers.rs 拆分）
//!
//! 路由：
//! - POST   /api/devices       -> create_device
//! - PUT    /api/devices/:id   -> update_device
//! - DELETE /api/devices/:id   -> delete_device

use super::points::cascade_points_of_device;
use super::*;
use crate::web::error_codes as codes;
use crate::web::services::{
    is_meter_protocol, is_valid_protocol, normalize_protocol, protocol_error_message,
};
use gateway_core::engine::error::{GatewayError, GatewayResult};
// ===== 设备 CRUD =====

// Bug 106 / C2: 错误码体系（统一取自 `web::error_codes`，不要再写裸数字）——
//   BUS_MISSING(4001): 未指定总线 / 总线不存在
//   INVALID_PARAM(4002): 必填字段为空、协议不在白名单、模板协议不一致
//   CONFIG_APPLY_FAILED(4003): 配置导入校验失败
//   NOT_FOUND(4004): 资源不存在（device not found / 模板不存在）
//   DUPLICATE_ID(4009): device id 已存在
// 客户端据此区分处置：改参数 / 换名字 / 去建总线 / 去建模板，四类动作完全不同。
// 早期这五种情况全报 4001，前端一律提示「总线不存在」，把排查方向带偏。

/// POST /api/devices — 新增设备
pub async fn create_device(
    State(state): State<Arc<AppState>>,
    Json(mut payload): Json<DevicePayload>,
) -> Result<ApiResponse<DeviceConfig>, ApiError> {
    // 协议名在 DTO 边界归一到规范小写（与 config::validate 同一口径）
    if let Some(p) = normalize_protocol(&payload.protocol) {
        payload.protocol = p.to_string();
    }
    // D2/R3: 统一配置写事务（加锁 → 快照克隆 → 校验修改 → commit 落盘热应用）
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    let device = {
        let cfg = tx.new_cfg();
        if let Err(e) = validate_device(&payload, cfg) {
            return Ok(ApiResponse::err(codes::INVALID_PARAM, e.message()));
        }
        // S2: 设备 ID 唯一性校验。原实现直接 `devices.push(device)`，同 ID 可并存；
        // 而 delete_device 按 id 全量 retain，删一台会连带删掉同 ID 的另一台及其全部点位。
        if cfg
            .devices
            .as_ref()
            .is_some_and(|ds| ds.iter().any(|d| d.id == payload.id))
        {
            return Ok(ApiResponse::err(
                codes::DUPLICATE_ID,
                format!("device id '{}' 已存在，请换一个设备名重试", payload.id),
            ));
        }
        // S1: 模板存在性校验。此前填任意字符串都能创建成功，直到展开阶段静默失效成 0 点位。
        if let Err(msg) = validate_template_exists(&state, &payload.template) {
            return Ok(ApiResponse::err(codes::NOT_FOUND, msg));
        }
        // N1: 总线存在性校验。此前总线填错也能创建成功，采集器按 bus 建不起来
        // （仅日志 warn "no collector for bus"），设备永远采不到数据且界面无任何提示。
        if let Err(msg) = validate_bus_exists(cfg, &payload.bus) {
            return Ok(ApiResponse::err(codes::BUS_MISSING, msg));
        }
        // N2: 设备协议必须与模板协议一致。模板展开点位时用的是 device.protocol，
        // 选 DLT645 模板却填 modbus 会按 modbus 去读 DLT645 地址，必然全部失败。
        if let Err(msg) = validate_template_protocol(&state, &payload.template, &payload.protocol) {
            return Ok(ApiResponse::err(codes::INVALID_PARAM, msg));
        }
        let device = DeviceConfig {
            id: payload.id,
            name: payload.name,
            template: payload.template,
            bus: payload.bus,
            protocol: payload.protocol,
            address: payload.address,
            slave_id: payload.slave_id,
            address_map: None,
            interval: payload.interval,
            // 新建设备不预置设备级字节序覆盖（唯一可写入口是接入工作台的「整批统一」）
            byte_order: None,
            meter_type: payload.meter_type.clone(),
            pt_ratio: payload.pt_ratio,
            ct_ratio: payload.ct_ratio,
        };
        with_devices_mut(cfg, |devices| devices.push(device.clone()));
        device
    };
    tx.commit(&state).await?;
    // 设备新增改变采集拓扑，补一条带设备名的专用审计（通用 config.update 不足以定位）
    state.platform.audit.log(
        "device.create",
        &format!("device:{}", device.id),
        &format!(
            "name={} bus={} protocol={}",
            device.name, device.bus, device.protocol
        ),
        "api",
    );
    Ok(ApiResponse::ok(device))
}

/// PUT /api/devices/:id — 修改设备
pub async fn update_device(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(mut payload): Json<DevicePayload>,
) -> Result<ApiResponse<()>, ApiError> {
    // 协议名在 DTO 边界归一到规范小写（与 config::validate 同一口径）
    if let Some(p) = normalize_protocol(&payload.protocol) {
        payload.protocol = p.to_string();
    }
    // D2/R3: 统一配置写事务
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    {
        let cfg = tx.new_cfg();
        // Bug 38: validate payload fields (skip uniqueness check, ID unchanged)
        if payload.name.is_empty() {
            return Ok(ApiResponse::err(
                codes::INVALID_PARAM,
                "device name 不能为空",
            ));
        }
        if payload.protocol.is_empty() {
            return Ok(ApiResponse::err(codes::INVALID_PARAM, "protocol 不能为空"));
        }
        if payload.bus.is_empty() {
            return Ok(ApiResponse::err(codes::BUS_MISSING, "bus 不能为空"));
        }
        // template 允许为空：直配点位模式不套用模板，由用户逐点配置。
        // Bug 109: 与 config::validate 共用 domain 协议白名单判定（大小写不敏感）
        if !is_valid_protocol(&payload.protocol) {
            return Ok(ApiResponse::err(
                codes::INVALID_PARAM,
                protocol_error_message(&payload.protocol),
            ));
        }
        // CT/PT 变比与创建路径同源校验
        for (label, ratio) in [
            ("ct_ratio", payload.ct_ratio),
            ("pt_ratio", payload.pt_ratio),
        ] {
            if let Some(r) = ratio {
                if let Some(msg) = gateway_core::config::point_ratio_error(label, r) {
                    return Ok(ApiResponse::err(codes::INVALID_PARAM, msg));
                }
            }
        }
        // S1: 编辑时同样校验模板存在性（模板名可在弹窗里被改错）。
        if let Err(msg) = validate_template_exists(&state, &payload.template) {
            return Ok(ApiResponse::err(codes::NOT_FOUND, msg));
        }
        // N1/N2: 编辑时同样校验总线存在性与模板协议一致性，否则改一次设备就把
        // 原本合法的配置改坏，且同样是静默失效。
        if let Err(msg) = validate_bus_exists(cfg, &payload.bus) {
            return Ok(ApiResponse::err(codes::BUS_MISSING, msg));
        }
        if let Err(msg) = validate_template_protocol(&state, &payload.template, &payload.protocol) {
            return Ok(ApiResponse::err(codes::INVALID_PARAM, msg));
        }
        let found = with_devices_mut(cfg, |devices| {
            devices.iter_mut().find(|d| d.id == id).map(|d| {
                d.name = payload.name.clone();
                d.template = payload.template.clone();
                d.bus = payload.bus.clone();
                d.protocol = payload.protocol.clone();
                d.address = payload.address.clone();
                d.slave_id = payload.slave_id;
                d.interval = payload.interval;
                // 设备级字节序：请求体缺键（`None`）时保留原值，
                // 避免「设备清单」的行内编辑 / 精简提交体把它顺手清掉。
                if let Some(byte_order) = payload.byte_order.clone() {
                    d.byte_order = byte_order;
                }
                // 计量类型 / 变比：与字节序不同，请求体总带当前值（前端整表单提交）
                if payload.meter_type.is_some() {
                    d.meter_type = payload.meter_type.clone();
                }
                d.pt_ratio = payload.pt_ratio;
                d.ct_ratio = payload.ct_ratio;
            })
        });
        if found.is_none() {
            return Ok(ApiResponse::err(codes::NOT_FOUND, "device not found"));
        }
        // 设备总线/协议/从站地址变更后，手工点位必须继承最新设备拓扑；
        // 否则点位仍按旧 bus/protocol/slave_id 轮询，配置校验放行但静默采错/超时。
        sync_bound_points_topology(
            cfg,
            &id,
            &payload.protocol,
            &payload.bus,
            payload.slave_id,
            &payload.address,
        );
    }
    tx.commit(&state).await?;
    state.platform.audit.log(
        "device.update",
        &format!("device:{}", id),
        &format!(
            "name={} bus={} protocol={}",
            payload.name, payload.bus, payload.protocol
        ),
        "api",
    );
    Ok(ApiResponse::ok(()))
}

/// DELETE /api/devices/:id — 删除设备（级联删除其下所有测点）
pub async fn delete_device(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<ApiResponse<()>, ApiError> {
    // D2/R3: 统一配置写事务
    let mut tx = crate::web::config_apply::ConfigWrite::begin(&state).await;
    let cascade_count = {
        let cfg = tx.new_cfg();
        let mut removed = false;
        if let Some(devices) = cfg.devices.as_mut() {
            let before = devices.len();
            devices.retain(|d| d.id != id);
            removed = devices.len() != before;
        }
        if !removed {
            return Ok(ApiResponse::err(codes::NOT_FOUND, "device not found"));
        }
        // 级联删除该设备下所有测点（依赖 PointConfig.device_id 字段）。
        // 走 cascade_points_of_device 而非直接 retain：点位先进回收站，
        // 误删设备后仍可按 id 逐个恢复。原实现直接丢弃，配置永久消失，
        // 而 delete_point / edit_points 是软删，两条删除路径保护级别不一致。
        let cascade_count = cascade_points_of_device(cfg, &id);
        if cascade_count > 0 {
            tracing::warn!(
                "device '{}' deleted with cascade: {} point(s) moved to trash",
                id,
                cascade_count
            );
        }
        cascade_count
    };
    tx.commit(&state).await?;
    // E1: 级联删除测点是破坏性操作，须落审计——原实现只打 tracing::warn，
    // 审计日志中无任何删除记录。与 D3 的 config.rollback 单独审计一致：
    // 在统一入口已落的通用 config.update 之外，再补一条带设备与级联数量的
    // 专用记录，便于事后追溯「删了哪台设备、连带删了多少测点」。
    // 放在 commit 成功之后：保存/热重载失败时删除并未生效，不应留审计。
    state.platform.audit.log(
        "config.delete",
        &format!("device:{}", id),
        &format!(
            "deleted device '{}' with cascade: {} point(s) removed",
            id, cascade_count
        ),
        "api",
    );
    Ok(ApiResponse::ok(()))
}

/// S1: 模板存在性校验。
///
/// 返回 `Err(可读文案)` 时作为 NOT_FOUND(4004) 响应体；模板库为空时给出「模板目录可能未加载」
/// 的引导，而不是让用户对着「template not found」反复试错。
fn validate_template_exists(state: &Arc<AppState>, template: &str) -> Result<(), String> {
    let tpl = template.trim();
    // 直配点位模式（template 为空）与历史内置空模板名称不依赖模板库，直接放行。
    if tpl.is_empty() || gateway_core::config::is_legacy_empty_template_name(tpl) {
        return Ok(());
    }
    if state.config.templates.get(template).is_some() {
        return Ok(());
    }
    let known: Vec<String> = state
        .config
        .templates
        .list()
        .into_iter()
        .map(|t| t.name)
        .collect();
    if known.is_empty() {
        Err(format!(
            "模板 '{}' 不存在：当前网关未加载到任何模板，请检查模板目录 \
             （GATEWAY_TEMPLATE_BUILTIN / GATEWAY_TEMPLATE_CUSTOM）",
            template
        ))
    } else {
        Err(format!(
            "模板 '{}' 不存在，可用模板：{}",
            template,
            known.join("、")
        ))
    }
}

/// 设备拓扑变更后同步其下手动点位。
///
/// - 总线/协议/Modbus 从站号：所有绑定点位都必须继承；
/// - DLT645/CJT188 的 `point.address` 是表计通信地址（与设备 address 同义），
///   设备改表地址后必须同步，否则点位仍按旧表地址建帧、静默读错表。
fn sync_bound_points_topology(
    cfg: &mut GatewayConfig,
    device_id: &str,
    protocol: &str,
    bus: &str,
    slave_id: Option<u8>,
    address: &str,
) {
    let is_meter = is_meter_protocol(protocol);
    for p in cfg
        .points
        .iter_mut()
        .filter(|p| p.device_id.as_deref() == Some(device_id))
    {
        p.bus = bus.to_string();
        p.protocol = protocol.to_string();
        if protocol.eq_ignore_ascii_case("modbus") {
            p.slave_id = slave_id;
        } else {
            p.slave_id = None;
        }
        if is_meter {
            p.address = address.to_string();
        }
    }
}

/// 设备创建请求校验（create_device 用）
fn validate_device(payload: &DevicePayload, _cfg: &GatewayConfig) -> GatewayResult<()> {
    if payload.name.is_empty() {
        return Err(GatewayError::Config("device name 不能为空".into()));
    }
    if payload.protocol.is_empty() {
        return Err(GatewayError::Config("protocol 不能为空".into()));
    }
    if payload.bus.is_empty() {
        return Err(GatewayError::Config("bus 不能为空".into()));
    }
    // template 允许为空：直配点位模式（不套用模板），点位由用户逐点配置。
    // 协议合法性，与 config::validate 共用 domain 协议白名单判定（大小写不敏感）
    if !is_valid_protocol(&payload.protocol) {
        return Err(GatewayError::Config(protocol_error_message(
            &payload.protocol,
        )));
    }
    // CT/PT 变比与点位侧同源规则（必须在写入前拦下，避免落盘后才在重载期报错）
    for (label, ratio) in [
        ("ct_ratio", payload.ct_ratio),
        ("pt_ratio", payload.pt_ratio),
    ] {
        if let Some(r) = ratio {
            if let Some(msg) = gateway_core::config::point_ratio_error(label, r) {
                return Err(GatewayError::Config(msg));
            }
        }
    }
    Ok(())
}

/// N1: 总线存在性校验。
///
/// 设备挂在一条不存在的总线上时，采集器不会为该总线创建 collector，
/// 采集永远起不来且只留一行 warn 日志；界面侧看不出任何异常。
/// 一条总线都没有时给出「先去运行参数新增总线」的引导，避免用户反复改名试错。
fn validate_bus_exists(cfg: &GatewayConfig, bus: &str) -> Result<(), String> {
    // 与配置门禁同一口径：总线名按 trim 后比较（历史配置可能带首尾空白）
    if cfg.buses.iter().any(|b| b.port_name.trim() == bus.trim()) {
        return Ok(());
    }
    if cfg.buses.is_empty() {
        Err(format!(
            "总线 '{}' 不存在：当前网关还没有配置任何总线，请先到「系统设置 → 运行参数」新增一条总线，设备才能挂上去采集",
            bus
        ))
    } else {
        let known: Vec<&str> = cfg.buses.iter().map(|b| b.port_name.as_str()).collect();
        Err(format!(
            "总线 '{}' 不存在，可用总线：{}",
            bus,
            known.join("、")
        ))
    }
}

/// N2: 设备协议必须与模板协议一致。
///
/// 模板展开点位时用的是设备自身的 protocol，而不是模板里的 protocol；
/// 两者不一致会按错误协议去读寄存器（如把 DLT645 表当 Modbus 读），
/// 结果是整台设备全点位失败。模板不存在的情况由 [`validate_template_exists`]
/// 负责报错；空模板（直配点位）与历史空模板名称无模板内容可比对，直接放行。
fn validate_template_protocol(
    state: &Arc<AppState>,
    template: &str,
    protocol: &str,
) -> Result<(), String> {
    let Some(tpl) = state.config.templates.get(template) else {
        return Ok(());
    };
    // 协议比较与 config::validate 同口径：忽略大小写与首尾空白
    if tpl.protocol.trim().is_empty() || tpl.protocol.trim().eq_ignore_ascii_case(protocol.trim()) {
        return Ok(());
    }
    Err(format!(
        "模板 '{}' 的协议是 {}，与设备协议 {} 不一致：设备协议现在由模板决定，请重新选择模板",
        template, tpl.protocol, protocol
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gateway_core::config::PointConfig;

    /// 设备改表地址必须同步其下直配表计点位 address；Modbus 点位 address 是
    /// 寄存器展示串不能被覆盖；其它设备点位不受影响。
    #[test]
    fn sync_bound_points_topology_updates_meter_address_only() {
        let mut cfg = GatewayConfig::default();
        let meter = PointConfig {
            id: "p_meter".into(),
            device_id: Some("dev_meter".into()),
            bus: "b_old".into(),
            protocol: "dlt645".into(),
            address: "1".into(),
            data_id: Some("00010000".into()),
            interval: 1,
            ..Default::default()
        };
        let modbus = PointConfig {
            id: "p_modbus".into(),
            device_id: Some("dev_modbus".into()),
            bus: "b_old".into(),
            protocol: "modbus".into(),
            address: "40001".into(),
            address_num: Some(0),
            slave_id: Some(1),
            interval: 1,
            ..Default::default()
        };
        let mut other = meter.clone();
        other.id = "p_other".into();
        other.device_id = Some("dev2".into());
        cfg.points = vec![meter, modbus, other];

        sync_bound_points_topology(&mut cfg, "dev_meter", "dlt645", "b_new", Some(9), "2");
        assert_eq!(cfg.points[0].address, "2", "表计点位必须跟随设备表地址");
        assert_eq!(cfg.points[0].bus, "b_new");
        assert_eq!(cfg.points[0].slave_id, None);

        sync_bound_points_topology(&mut cfg, "dev_modbus", "modbus", "b_new", Some(7), "2");
        assert_eq!(
            cfg.points[1].address, "40001",
            "Modbus 点位 address 是寄存器展示串，不得被设备地址覆盖"
        );
        assert_eq!(cfg.points[1].slave_id, Some(7), "Modbus 从站号必须同步");
        assert_eq!(cfg.points[2].address, "1", "其它设备点位不受影响");
    }
}
