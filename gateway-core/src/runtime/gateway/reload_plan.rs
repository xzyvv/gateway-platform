//! 热重载事务的计划结构：prepare 产物与失败阶段。
//!
//! 从 `gateway.rs` 拆出（C24 行数预算），行为不变。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use tokio::sync::OwnedMutexGuard;

use crate::config::{BusConfig, NtpConfig, VirtualPoint};
use crate::engine::error::GatewayError;
use crate::north::mqtt::MqttClient;
use crate::north::payload::PayloadMeta;
use crate::south::bus::BusManager;
use crate::south::protocol::Collector;
use crate::south::scheduler::PointsReloadPlan;

/// 事务式热重载的失败阶段。
///
/// 契约层据此区分 HTTP 语义：prepare/commit 是运行态拒绝（配置错误），
/// persist 是落盘失败（服务端内部错误）。
#[derive(Debug)]
pub enum ConfigApplyError {
    /// 阶段 1 失败：校验/预构建失败，磁盘与运行态均未改动
    Prepare(GatewayError),
    /// 阶段 2 失败：落盘失败，运行态未改动
    Persist(String),
    /// 阶段 3 失败：串口交接失败，已自愈回滚到旧运行态
    Commit(GatewayError),
}

impl std::fmt::Display for ConfigApplyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConfigApplyError::Prepare(e) => write!(f, "{}", e),
            ConfigApplyError::Persist(e) => write!(f, "save config failed: {}", e),
            ConfigApplyError::Commit(e) => write!(f, "{}", e),
        }
    }
}

/// 串口重建项：prepare 阶段只登记，commit 阶段才 close 旧口 → open 新口。
pub(super) struct SerialReopen {
    pub(super) cfg: BusConfig,
    pub(super) old_cfg: Option<BusConfig>,
}

/// 总线重载计划（prepare 产物）。
pub(super) struct BusReloadPlan {
    pub(super) new_managers: HashMap<String, Arc<BusManager>>,
    pub(super) new_collectors: HashMap<String, Arc<dyn Collector>>,
    pub(super) serial: Vec<SerialReopen>,
    pub(super) changed: HashSet<String>,
}

impl BusReloadPlan {
    /// 本次重载后可用的总线集合（含尚未 open 的串口总线），供点位 prepare 校验。
    pub(super) fn available_buses(&self) -> HashSet<String> {
        let mut buses: HashSet<String> = self.new_collectors.keys().cloned().collect();
        buses.extend(self.serial.iter().map(|s| s.cfg.port_name.clone()));
        buses
    }
}

/// MQTT 准备结果：`client` 已创建但尚未 start（发布循环不参与上报），
/// 连接由客户端事件循环在后台异步建立并在失败时自动重连。
///
/// 未 commit 即被丢弃时（如落盘失败）通过 Drop 发出关停信号，避免预建客户端泄漏；
/// commit 成功会把 `client` 取走，Drop 不再干预。
pub(super) struct PreparedMqtt {
    pub(super) client: Option<Arc<MqttClient>>,
    pub(super) disable: bool,
}

impl Drop for PreparedMqtt {
    fn drop(&mut self) {
        if let Some(client) = &self.client {
            client.request_stop();
        }
    }
}

/// Webhook 准备结果：`client` 已创建并打开 outbox，但尚未注册 connector / 启动 run。
///
/// `disable=true` 表示新配置停用或删除 Webhook 目标，commit 时需移除 connector 并停旧客户端。
pub(super) struct PreparedWebhook {
    pub(super) client: Option<Arc<crate::north::webhook::WebhookClient>>,
    pub(super) disable: bool,
}

/// 一次配置热重载的全部「已准备、未上岗」资源。
///
/// 生命周期：prepare 构建 → 调用方落盘 → commit 原子交换。
/// 计划在 commit 前被丢弃时：总线 task 随 `BusManager::drop` 中止，
/// 预建 MQTT 客户端随 [`PreparedMqtt`] 的 Drop 关停，运行态保持原样。
pub struct ReloadPlan {
    /// 从 prepare 到 commit 一直持有，保证两次热重载不会交叉。
    pub(super) _lock: OwnedMutexGuard<()>,
    pub(super) notes: Vec<String>,
    pub(super) buses: Option<BusReloadPlan>,
    pub(super) points: Option<PointsReloadPlan>,
    pub(super) mqtt: Option<PreparedMqtt>,
    /// Webhook 配置变更（启用/修改/停用）时的预建客户端或停用标记
    pub(super) webhook: Option<PreparedWebhook>,
    /// Webhook 报文元数据（配置或点位/设备变化时刷新；新客户端已在 prepare 注入）
    pub(super) webhook_payload_meta: Option<PayloadMeta>,
    /// MQTT 变更时的新 topic 前缀，用于同步报警引擎/磁盘告警发布主题
    pub(super) alarm_topic: Option<String>,
    /// MQTT 变更时的自定义报警主题（None = 未变更；Some(None) = 清空自定义）
    pub(super) custom_alarm_topic: Option<Option<String>>,
    pub(super) ntp: Option<NtpConfig>,
    pub(super) virtual_points: Option<Vec<VirtualPoint>>,
    /// 北向 JSON 报文元数据快照（MQTT 点位/设备/可选字段变化时刷新）
    pub(super) payload_meta: Option<PayloadMeta>,
    /// 上报策略引擎配置热更新：全局默认策略 + 上报周期（mqtt.publish_interval）
    pub(super) policy_config: Option<(crate::config::ReportPolicy, u64)>,
}
