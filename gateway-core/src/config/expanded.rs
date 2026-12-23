//! 设备模板展开与展开后校验的单一实现。
//!
//! 启动路径（gatewayd bootstrap）与 Web 保存/重载路径（gateway-api config_apply）
//! 必须对同一份配置给出完全一致的展开结果与校验结论，因此把流程下沉到这里，
//! 调用方只负责错误类型包装。

use super::{
    apply_device_ratio_defaults, validate_expanded_addressing, validate_expanded_points,
    validate_virtual_point_id_collisions, GatewayConfig, PointConfig, TemplateManager,
};

/// 展开设备模板并补齐设备级变比默认值与 snapshot 聚合窗口兜底。
///
/// 不执行展开后跨源校验（见 [`expand_and_validate_config_points`]）；展开失败
/// 返回可读错误字符串，由调用方决定 fail-fast 还是记录日志降级。
pub fn expand_config_points_raw(
    config: &GatewayConfig,
    templates: &TemplateManager,
) -> Result<Vec<PointConfig>, String> {
    let mut all = config.points.clone();
    let manual_count = all.len();
    if let Some(devices) = config.devices.as_ref().filter(|d| !d.is_empty()) {
        let expanded = templates
            .expand_devices(devices)
            .map_err(|e| format!("expand devices failed: {}", e))?;
        all.extend(expanded);
    }
    if let Some(devices) = config.devices.as_deref() {
        apply_device_ratio_defaults(&mut all, devices);
    }
    // 存量模板的 snapshot 聚合窗口兜底：模板文件不经过 GatewayConfig 的 sanitize
    // （loader 只覆盖手工 points / devices），展开后按同一策略抬到上报周期并留痕。
    // 只作用于模板展开点位（skip manual_count），手工点位仍由 validate_all 校验。
    if config.mqtt.enabled && config.mqtt.is_snapshot() {
        let north = config.mqtt.publish_interval;
        for p in all.iter_mut().skip(manual_count) {
            if let Some(agg) = p.aggregation.as_mut() {
                if agg.window != 0 && agg.window < north {
                    tracing::warn!(
                        "point '{}' 聚合窗口 {}s < 上报周期 {}s（snapshot 模式会把同周期多个聚合窗口折叠成 1 条），已按上报周期 {}s 加载；请手工修正聚合窗口",
                        p.id,
                        agg.window,
                        north,
                        north
                    );
                    agg.window = north;
                }
            }
        }
    }
    Ok(all)
}

/// 展开设备模板并执行完整跨源校验（启动路径与 Web 保存/重载路径共用）。
///
/// 校验项：
/// 1. 手工点位与模板展开点位 id 全局唯一；
/// 2. 模板展开点位的周期 / 单位 / 聚合窗口等规则（`validate_expanded_points`）；
/// 3. 展开点位的寻址冲突（`validate_expanded_addressing`）；
/// 4. 虚拟点位 id 与物理点位 id 撞名（`validate_virtual_point_id_collisions`）。
///
/// 返回全部错误信息；为空时返回展开后的点位全集。
pub fn expand_and_validate_config_points(
    config: &GatewayConfig,
    templates: &TemplateManager,
) -> Result<Vec<PointConfig>, Vec<String>> {
    let all = match expand_config_points_raw(config, templates) {
        Ok(points) => points,
        Err(e) => return Err(vec![e]),
    };
    let manual_count = config.points.len();
    let mut errors = validate_expanded_points(&all, manual_count, &config.mqtt, &config.buses);
    errors.extend(validate_expanded_addressing(&all, manual_count));
    if let Some(vps) = &config.virtual_points {
        errors.extend(validate_virtual_point_id_collisions(vps, &all));
    }
    if errors.is_empty() {
        Ok(all)
    } else {
        Err(errors)
    }
}
