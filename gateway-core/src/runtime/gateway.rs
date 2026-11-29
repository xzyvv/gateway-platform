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

use crate::config::{BusConfig, PointConfig};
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
    /// C1: 协议转换模板引擎（与 pipeline 共享实例；reload 时 swap 规则集）
    convert: Arc<crate::pipeline::ConvertEngine>,
    /// 虚拟点位引擎（与 pipeline 共享实例；reload 时 swap 规则集）
    virtual_points: Arc<crate::pipeline::VirtualPointEngine>,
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
    /// C1: 协议转换模板引擎（与 pipeline 共享实例；reload 时 swap 规则集）
    pub convert: Arc<crate::pipeline::ConvertEngine>,
    /// 虚拟点位引擎（与 pipeline 共享实例；reload 时 swap 规则集）
    pub virtual_points: Arc<crate::pipeline::VirtualPointEngine>,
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
            convert,
            virtual_points,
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
            convert,
            virtual_points,
        }
    }

    /// C1: 协议转换命中记账快照（rule_id → 最近一次转换），供 Web 契约层透出
    pub fn convert_hits(
        &self,
    ) -> std::collections::HashMap<String, crate::pipeline::convert::ConvertHit> {
        self.convert.hits_snapshot()
    }

    /// DD-15：运行期未生效（编译失败被跳过）的转换规则（rule_id → 原因）。
    /// 规则仍保留在配置与界面中，仅标注「不生效」，与虚拟点位的错误口径一致。
    pub fn convert_issues(&self) -> std::collections::HashMap<String, String> {
        self.convert.compile_issues()
    }

    /// 虚拟点位最近求值状态快照（point_id → 状态），供 Web 契约层透出
    pub fn virtual_point_states(
        &self,
    ) -> std::collections::HashMap<String, crate::pipeline::virtual_point::VirtualPointState> {
        self.virtual_points.states()
    }

    /// 立即重算单个虚拟点位，返回最新状态（点不存在时 `None`）
    pub fn recalc_virtual_point(
        &self,
        id: &str,
    ) -> Option<crate::pipeline::virtual_point::VirtualPointState> {
        self.virtual_points.recalc(id)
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

    /// 按点位 id 查询当前生效的点位配置（供北向 Server 判定可写性）
    pub fn point_config(&self, id: &str) -> Option<PointConfig> {
        self.scheduler.point_by_id(id)
    }

    /// 北向写回入口（ROI-35）：与 Web 写入口共用同一套统一写服务。
    ///
    /// 白名单、`write_min/write_max` 范围校验、写结果三态、`Uncertain` 读回核实、
    /// 审计与写指标全部在 [`super::write_service::execute_writes`] 内完成。此前这里
    /// 自己实现了一遍并把三态压成 `GatewayError`（DD-34），OPC UA 因此既没有范围
    /// 校验也没有读回核实。
    pub async fn write_point_checked(
        &self,
        id: &str,
        value: f64,
        ctx: &crate::engine::write::WriteContext,
        audit: &crate::engine::audit::AuditLog,
    ) -> crate::engine::write::PointWriteResult {
        use crate::engine::write::{PointWriteResult, RejectReason, WriteMode, WriteRequest};
        let points = self.scheduler.points();
        let collectors = self.scheduler.collectors();
        let writes = [WriteRequest {
            id: id.to_string(),
            value,
        }];
        let mut results = super::write_service::execute_writes(
            &points,
            &collectors,
            &self.metrics,
            audit,
            &writes,
            WriteMode::Single,
            ctx,
        )
        .await;
        results.pop().unwrap_or_else(|| {
            PointWriteResult::rejected(
                id,
                None,
                None,
                String::new(),
                value,
                RejectReason::NotFound,
                format!("point {id} not found"),
            )
        })
    }
}

#[cfg(test)]
mod r36_tests;

// ===== r45-HEAL1：ResetSerial 定向重建 =====

#[cfg(test)]
mod r45_tests;
