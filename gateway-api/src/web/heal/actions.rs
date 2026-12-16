//! 自愈动作实现：重启服务 / 重置蜂窝网络 / 重建串口总线。
//!
//! 从 `heal.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use gateway_core::config::BusConfig;

use crate::web::error::ApiError;
use crate::web::types::AppState;

use super::{now_sec, HealDecision, HealEvent};

/// `ResetSerial`：只重建**目标**串口总线（重新打开串口 → 替换该 BusManager/collector →
/// 重建受影响采集组），其他串口总线与 TCP 总线保持不动。
///
/// 旧实现忽略 `target`，一条串口总线异常就把**所有**串口总线全部重建：单一健康快照
/// 里的一个异常信号会放大成全局动作，其他正常总线上的设备在重开期间全部拿到
/// `BusClosed`（一次误判 = 全站串口中断开）。现按 `target`（`bus:{port_name}`）限定范围。
///
/// 复用配置热重载已验证的总线重建路径（`GatewayRuntime::reset_serial_buses`），
/// 不新增独立旁路恢复逻辑；走 `reload_lock` 串行化，与并发配置重载互斥。
pub(super) async fn reset_serial(state: &Arc<AppState>, target: &str) -> Result<(), String> {
    // B13：与配置保存共用 config_reload_lock，并在锁内重新读取配置快照。
    // 旧实现不持锁且在等 gateway reload_lock 前就读 cfg；若并发配置保存刚好
    // 完成（磁盘/内存已新），自愈随后用旧快照重建总线/调度器，会把运行态
    // 整体回退到旧配置，直到下次保存或重启。
    let _guard = state.config.config_reload_lock.lock().await;
    let cfg = state.config.load_full();
    let bus_name = serial_bus_target(&cfg.buses, target)?;
    // A4：与 persist_then_apply 同口径——停用点位（enabled=false）不进入采集调度。
    // expand_points 只做模板展开、不过滤 enabled；不过滤会让自愈重建把停用点位
    // 重新塞回调度器并恢复采集，直到下次配置保存/重启。
    let points = enabled_only(crate::web::config_apply::expand_points(state, cfg.as_ref()));
    let rebuilt = state
        .north
        .gateway
        .reset_serial_buses(&cfg.buses, &points, Some(&bus_name))
        .await
        .map_err(|e| e.to_string())?;
    if rebuilt == 0 {
        return Err(format!(
            "serial bus '{}' not rebuilt (open failed or config missing)",
            bus_name
        ));
    }
    tracing::info!(
        "self-heal ResetSerial rebuilt {} serial bus(es) (target={})",
        rebuilt,
        target
    );
    Ok(())
}

/// 只保留启用中的点位（自愈重建调度器与配置热重载同一口径）。
pub(super) fn enabled_only(
    points: Vec<gateway_core::config::PointConfig>,
) -> Vec<gateway_core::config::PointConfig> {
    points.into_iter().filter(|p| p.enabled).collect()
}

/// 解析并校验 `ResetSerial` 目标：剥离 `bus:` 前缀，确认它是配置中的串口总线。
pub(crate) fn serial_bus_target(buses: &[BusConfig], target: &str) -> Result<String, String> {
    let name = target.strip_prefix("bus:").unwrap_or(target);
    if name.is_empty() {
        return Err(format!("reset serial: empty target ({})", target));
    }
    let is_serial = buses
        .iter()
        .any(|b| b.tcp_addr.is_none() && b.port_name == name);
    if !is_serial {
        return Err(format!(
            "reset serial: '{}' is not a configured serial bus",
            name
        ));
    }
    Ok(name.to_string())
}

/// `ResetNetwork`：重启蜂窝模块（`CellularManager::restart` = stop → 换新取消令牌 → start）。
pub(super) async fn reset_network(state: &Arc<AppState>) -> Result<(), String> {
    let cellular = state
        .platform
        .cellular
        .clone()
        .ok_or_else(|| "cellular not configured/instantiated".to_string())?;
    cellular.restart().await;
    Ok(())
}

/// `RestartService`：经统一配置重载入口重启内部服务（与手动重启端点同路径）。
pub(super) async fn restart_service(state: &Arc<AppState>, target: &str) -> Result<(), String> {
    reload_services(
        state,
        "self_heal",
        &format!("self-heal restart service (target={})", target),
    )
    .await
    .map_err(|e| e.message)
}

/// 统一的「重启内部服务」实现：持有 `config_reload_lock` → 重载磁盘配置 →
/// [`crate::web::config_apply::persist_then_apply`]（E 批起为落盘前置：
/// save → reload → store → notify）。
///
/// 手动重启端点（`/api/watchdog/services/:name/restart`）与自愈执行器的 `RestartService`
/// 动作共用此函数，确保恢复路径唯一、不新增旁路。返回 `Err` 时运行时未产生半更新。
pub(crate) async fn reload_services(
    state: &Arc<AppState>,
    audit_actor: &str,
    audit_detail: &str,
) -> Result<(), ApiError> {
    let _guard = state.config.config_reload_lock.lock().await;
    let old = state.config.load_full();
    // P1-5：同步读盘放阻塞线程池，避免自愈动作占住 tokio worker。
    let loader = state.config.config_loader.clone();
    let new = tokio::task::spawn_blocking(move || loader.reload())
        .await
        .map_err(|e| ApiError::internal(format!("reload config task failed: {}", e)))?
        .map_err(|e| ApiError::internal(format!("reload failed: {}", e)))?;
    let (outcome, _effective) =
        crate::web::config_apply::persist_then_apply(state, &old, &new).await?;
    // P1-17：磁盘配置与内存一致时 prepare_reload 返回空计划（无组件被重启），
    // 旧实现照样写审计并返回成功，自愈/运维会误以为服务已重启恢复。
    if outcome.notes.is_empty() {
        return Err(ApiError::conflict(
            "配置与当前运行态一致，未检测到需要重启的组件（未执行重启）",
        ));
    }
    state
        .platform
        .audit
        .log("config.reload", "gateway", audit_detail, audit_actor);
    // 热重载指标由 `persist_then_apply` 内部的 `record_reload_attempt`
    // 统一计数（与 succeeded / rejected 配套），此处不再重复 `inc_config_reload()`。
    Ok(())
}

/// 记录一条真实的自愈执行事件（成功 / 失败均记录，供 `/api/watchdog/events` 展示）。
pub(super) fn record_execution(
    state: &Arc<AppState>,
    decision: &HealDecision,
    outcome: &Result<(), String>,
) {
    let now = now_sec();
    let (result, detail) = match outcome {
        Ok(()) => {
            tracing::info!(
                "self-heal action {:?} on '{}' succeeded",
                decision.action,
                decision.target
            );
            ("success", None)
        }
        Err(e) => {
            tracing::warn!(
                "self-heal action {:?} on '{}' failed: {}",
                decision.action,
                decision.target,
                e
            );
            ("failed", Some(e.clone()))
        }
    };
    state.platform.heal_events.record(HealEvent {
        id: super::next_heal_event_id(now, &decision.action, &decision.target),
        time: now,
        action: decision.action.clone(),
        target: decision.target.clone(),
        reason: decision.reason.clone(),
        result: result.to_string(),
        detail,
    });
}
