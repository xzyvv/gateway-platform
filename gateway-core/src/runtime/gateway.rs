//! 网关组件管理器（配置热更新）
//!
//! 集中管理可热更新的组件：总线（BusManager）、MQTT 客户端、NTP 配置。
//! `reload_config` 根据新旧配置的差异，增量应用变更，无需重启进程。
//!
//! **原子性保证**：
//! - `reload_lock` 序列化所有 reload，防止并发配置更新导致状态错乱
//! - buses 变更：先构建新 managers/collectors，成功后再原子替换旧的
//! - mqtt 变更：先创建新客户端，成功启动后再停旧客户端（失败时保留旧的）
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：结构定义、构造、访问器与写回入口
//! - `reload_plan`：热重载计划结构与失败阶段
//! - `reload`：prepare → persist → commit 主流程、总线重建与 MQTT 预连
//! - `test_support`：测试专用装配（仅 cfg(test)）

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex as AsyncMutex;

use crate::config::BusConfig;
use crate::north::mqtt::MqttClient;
use crate::platform::NtpManager;
use crate::queue::DataQueue;
use crate::south::bus::BusManager;
use crate::south::bus::SerialManager;
use crate::south::protocol::ProtocolRegistry;
use crate::south::scheduler::Scheduler;

mod reload;
mod reload_plan;

pub use reload_plan::ConfigApplyError;

#[cfg(test)]
mod test_support;
#[cfg(test)]
pub use test_support::*;

/// 网关组件管理器
pub struct GatewayRuntime {
    /// 总线管理器（按 port_name 索引）
    bus_managers: parking_lot::Mutex<HashMap<String, Arc<BusManager>>>,
    /// MQTT 客户端（可热替换）
    mqtt: parking_lot::Mutex<Option<Arc<MqttClient>>>,
    scheduler: Arc<Scheduler>,
    queue: Arc<DataQueue>,
    ntp: Arc<NtpManager>,
    serial_mgr: SerialManager,
    /// 协议注册表（插件化 collector 创建）
    protocol_registry: ProtocolRegistry,
    /// 配置热重载锁：序列化所有 reload，防止并发更新导致中间状态
    reload_lock: Arc<AsyncMutex<()>>,
    /// 1.1: 指标实例（替代全局 metrics::get()/init()）
    pub metrics: Arc<crate::engine::metrics::Metrics>,
    /// 1.1: 磁盘降采样状态（替代全局 DOWNSAMPLE_TRIGGERED）
    pub disk_status: Arc<crate::engine::monitor::health::DiskStatus>,
    /// 虚拟点位引擎（与 pipeline 共享实例；reload 时 swap 规则集）
    virtual_points: Arc<crate::pipeline::VirtualPointEngine>,
    /// 报警引擎/磁盘告警共享状态（热重载时同步点位阈值、发布端口与 topic）
    alarm_state: Option<Arc<crate::engine::alarm::AlarmRuntimeState>>,
    /// Webhook 运行通道管理器（N14：客户端 / run 循环 / connector 注册统一管理，支持热重载）
    webhook_runtime: Option<Arc<crate::north::webhook::WebhookRuntime>>,
    /// MQTT 反向控制写执行器（bootstrap 在 AppState 构造后注入；热重载重建客户端时沿用）
    mqtt_command_executor:
        parking_lot::RwLock<Option<Arc<dyn crate::north::mqtt::PointWriteExecutor>>>,
}

/// `GatewayRuntime::new` 的装配参数：bootstrap 装配点唯一，
/// 用结构体承载以避免超长参数列表（clippy::too_many_arguments）。
pub struct GatewayComponents {
    pub bus_managers: HashMap<String, Arc<BusManager>>,
    pub mqtt: Option<Arc<MqttClient>>,
    pub scheduler: Arc<Scheduler>,
    pub queue: Arc<DataQueue>,
    pub ntp: Arc<NtpManager>,
    pub serial_mgr: SerialManager,
    pub metrics: Arc<crate::engine::metrics::Metrics>,
    pub disk_status: Arc<crate::engine::monitor::health::DiskStatus>,
    /// 虚拟点位引擎（与 pipeline 共享实例；reload 时 swap 规则集）
    pub virtual_points: Arc<crate::pipeline::VirtualPointEngine>,
    /// 报警引擎/磁盘告警共享状态（热重载时同步点位阈值、发布端口与 topic）
    pub alarm_state: Option<Arc<crate::engine::alarm::AlarmRuntimeState>>,
    /// Webhook 运行通道管理器（Webhook 启用/热重载共用）
    pub webhook_runtime: Option<Arc<crate::north::webhook::WebhookRuntime>>,
}

/// 判断某条总线是否应被**强制重建**（自愈 `ResetSerial` 语义）。
///
/// 规则：
/// - 仅串口总线（`tcp_addr` 为空）可强制重建——TCP 总线重开对串口恢复无意义；
/// - `force_only = Some(name)` 时只重建该条总线，避免「一条总线异常 → 全部串口总线
///   一并重开」，把局部故障放大成全站串口中断；
/// - `force_only = None` 时重建全部串口总线（配置热重载路径不使用强制重建）。
fn should_force_rebuild(bus_cfg: &BusConfig, force_serial: bool, force_only: Option<&str>) -> bool {
    force_serial
        && bus_cfg.tcp_addr.is_none()
        && force_only
            .map(|t| t == bus_cfg.port_name.as_str())
            .unwrap_or(true)
}

impl GatewayRuntime {
    /// 创建网关管理器
    ///
    /// 参数经 `GatewayComponents` 显式依赖注入（装配点唯一：bootstrap）。
    pub fn new(parts: GatewayComponents) -> Self {
        let GatewayComponents {
            bus_managers,
            mqtt,
            scheduler,
            queue,
            ntp,
            serial_mgr,
            metrics,
            disk_status,
            virtual_points,
            alarm_state,
            webhook_runtime,
        } = parts;
        Self {
            bus_managers: parking_lot::Mutex::new(bus_managers),
            mqtt: parking_lot::Mutex::new(mqtt),
            scheduler,
            queue,
            ntp,
            serial_mgr,
            protocol_registry: ProtocolRegistry::new(),
            reload_lock: Arc::new(AsyncMutex::new(())),
            metrics,
            disk_status,
            virtual_points,
            alarm_state,
            webhook_runtime,
            mqtt_command_executor: parking_lot::RwLock::new(None),
        }
    }

    /// 注入 MQTT 反向控制写执行器（同时应用到当前已存在的 MQTT 客户端）。
    pub fn set_mqtt_command_executor(
        &self,
        executor: Option<Arc<dyn crate::north::mqtt::PointWriteExecutor>>,
    ) {
        *self.mqtt_command_executor.write() = executor.clone();
        if let Some(client) = self.mqtt.lock().as_ref() {
            client.set_command_executor(executor);
        }
    }

    /// 虚拟点位最近求值状态快照（point_id → 状态），供 Web 契约层透出
    pub fn virtual_point_states(
        &self,
    ) -> std::collections::HashMap<String, crate::pipeline::virtual_point::VirtualPointState> {
        self.virtual_points.states()
    }

    /// 获取当前 MQTT 客户端引用（用于优雅退出时 publish_now / stop）
    pub fn mqtt(&self) -> Option<Arc<MqttClient>> {
        self.mqtt.lock().clone()
    }

    /// 按端口名获取总线管理器引用（用于 Web API 设备发现等需直接发请求的场景）
    pub fn bus_manager(&self, name: &str) -> Option<Arc<BusManager>> {
        self.bus_managers.lock().get(name).cloned()
    }

    /// 列出所有已注册总线端口名（供 Web API 展示可扫描总线）
    pub fn bus_names(&self) -> Vec<String> {
        self.bus_managers.lock().keys().cloned().collect()
    }
}

#[cfg(test)]
mod r36_tests;

// ===== r45-HEAL1：ResetSerial 定向重建 =====

#[cfg(test)]
mod r45_tests;
