//! 健康快照采集：自愈决策层的唯一只读输入。
//!
//! 从 `heal.rs` 拆出（C24 行数预算），行为不变。

use std::collections::HashSet;

use super::now_sec;

/// 单个设备的健康快照（来源：`SchedulerTrait::device_status`）。
#[derive(Debug, Clone)]
pub struct DeviceHealth {
    pub id: String,
    pub consecutive_failures: u32,
    pub quality: String,
    /// 设备所属总线名（用于 `ResetSerial` 定位异常串口总线）
    pub bus: String,
    /// 该设备是否挂在**串口**总线上（`tcp_addr` 为空）；TCP 总线不参与 ResetSerial
    pub serial: bool,
}

/// 蜂窝链路健康快照（仅当配置并实例化了 cellular 模块时存在）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CellularHealth {
    /// 拨号失败（pppd 拨号未成功）
    pub dial_failed: bool,
    /// 链路不可用（以太网/4G 均 Down）
    pub link_down: bool,
}

/// 周期性健康快照：自愈决策层的唯一输入。只读采集，无任何副作用。
#[derive(Debug, Clone)]
pub struct HealthSnapshot {
    pub ts: u64,
    pub devices: Vec<DeviceHealth>,
    pub mqtt_connected: bool,
    pub mqtt_circuit_open: bool,
    pub queue_len: usize,
    pub cellular: Option<CellularHealth>,
    /// 心跳超时的任务循环名（来源：`engine::monitor::heartbeat`）
    pub stale_loops: Vec<String>,
}

impl HealthSnapshot {
    /// 从当前 AppState 采集一份快照（只读，不产生任何副作用）。
    ///
    /// 经 AppState 的 trait 门面（scheduler / queue / gateway）访问底层，
    /// 不直接引用 south / north 内部模块，符合分层与架构守护约束。
    pub async fn sample(state: &crate::web::types::AppState) -> Self {
        // 串口总线名集合（tcp_addr 为空即串口）：用于判定设备是否挂在串口总线上。
        let serial_ports: HashSet<String> = {
            let cfg = state.config.load_full();
            cfg.buses
                .iter()
                .filter(|b| b.tcp_addr.is_none())
                .map(|b| b.port_name.clone())
                .collect()
        };

        let devices = state
            .south
            .scheduler
            .device_status()
            .iter()
            .map(|v| DeviceHealth {
                id: v.point_id.clone(),
                consecutive_failures: v.consecutive_failures,
                quality: v.quality.clone(),
                serial: serial_ports.contains(&v.bus),
                bus: v.bus.clone(),
            })
            .collect();

        let (mqtt_connected, mqtt_circuit_open) = match state.north.gateway.mqtt() {
            Some(m) => (m.is_connected(), m.is_circuit_open()),
            None => (false, false),
        };

        let queue_len = state.south.queue.len().await;

        let cellular = state.platform.cellular.as_ref().map(|c| CellularHealth {
            dial_failed: matches!(
                c.status().state,
                gateway_core::platform::cellular::CellularState::DialFailed
            ),
            link_down: matches!(
                c.link_state(),
                gateway_core::platform::cellular::LinkState::Down
            ),
        });

        let stale_loops = gateway_core::engine::monitor::heartbeat::get()
            .stale_loops()
            .await
            .into_iter()
            .map(|(name, _)| name)
            .collect();

        Self {
            ts: now_sec(),
            devices,
            mqtt_connected,
            mqtt_circuit_open,
            queue_len,
            cellular,
            stale_loops,
        }
    }
}
