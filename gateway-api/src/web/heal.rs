//! 自愈事件模型与存储
//!
//! 对应 `/api/watchdog/events` 的前端契约。事件由**真实执行路径**写入
//! （手动重启入口，以及后续的自愈执行器），`result` 反映实际成败，
//! 不再由审计日志"回放"伪造。
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：事件模型 / 有界存储 / 事件 id 生成
//! - `snapshot`：健康快照采集（只读）
//! - `policy`：自愈决策纯逻辑（防抖 / 冷却 / 限速 / 熔断）
//! - `executor`：执行器循环与带超时的动作执行
//! - `actions`：重启服务 / 重置蜂窝 / 重建串口总线的具体实现

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;

mod actions;
mod executor;
mod policy;
mod snapshot;

pub use executor::spawn_executor;
pub use policy::{HealDecision, HealPolicy, SelfHealSettings};
pub use snapshot::{CellularHealth, DeviceHealth, HealthSnapshot};

pub(crate) use actions::reload_services;

#[cfg(test)]
pub(crate) use actions::serial_bus_target;
#[cfg(test)]
pub(crate) use executor::{run_action_with_timeout, InFlightAction};
#[cfg(test)]
pub(crate) use policy::{bad_serial_buses, SERIAL_FAIL_THRESHOLD};

// 测试模块通过 `use super::*` 消费。
#[cfg(test)]
use std::time::Duration;

/// 自愈动作类型（前端 API 契约：`gateway-web/src/api/watchdog.ts` 的 `ACTION_LABEL` 覆盖全部变体）。
///
/// `RestartService`（手动重启入口 / 自愈执行器）、`ResetNetwork`（自愈执行器）与
/// `ResetSerial`（自愈执行器 P3）均已真实产出。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[ts(export)]
pub enum HealAction {
    RestartService,
    ResetSerial,
    ResetNetwork,
}

/// 自愈事件记录（`result` 为真实执行结果：`"success"` / `"failed"`）
#[derive(Clone, serde::Serialize, ts_rs::TS)]
#[ts(export)]
pub struct HealEvent {
    pub id: String,
    pub time: u64,
    pub action: HealAction,
    pub target: String,
    pub reason: String,
    pub result: String,
    pub detail: Option<String>,
}

/// 自愈事件容量上限（超出淘汰最旧记录）
const MAX_HEAL_EVENTS: usize = 500;

/// 自愈事件存储（进程内有界环形缓冲，线程安全）。
///
/// 自愈执行器（F4 第二层）与手动重启入口通过 [`HealEventStore::record`] 写入真实执行结果，
/// `/api/watchdog/events` 经 [`HealEventStore::recent`] 读取。当前不持久化，进程重启后清空。
pub struct HealEventStore {
    inner: Mutex<VecDeque<HealEvent>>,
}

impl HealEventStore {
    /// 创建空存储
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(VecDeque::with_capacity(MAX_HEAL_EVENTS)),
        }
    }

    /// 记录一条自愈事件（超过容量时淘汰最旧记录）
    pub fn record(&self, event: HealEvent) {
        let mut guard = self.inner.lock();
        if guard.len() >= MAX_HEAL_EVENTS {
            guard.pop_front();
        }
        guard.push_back(event);
    }

    /// 返回最近 `limit` 条事件（最新在前）
    pub fn recent(&self, limit: usize) -> Vec<HealEvent> {
        let guard = self.inner.lock();
        guard.iter().rev().take(limit).cloned().collect()
    }
}

impl Default for HealEventStore {
    fn default() -> Self {
        Self::new()
    }
}

fn now_sec() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 自愈事件 id 序号（进程内单调递增）。
///
/// 事件 id 原为 `{秒}-{action}-{target}`：同一秒内相同 action+target 会生成重复 id，
/// 前端以 id 作列表 key 时冲突（渲染错位/复用）。追加自增序号保证全局唯一。
static HEAL_EVENT_SEQ: AtomicU64 = AtomicU64::new(1);

/// 生成自愈事件唯一 id：`{秒}-{序号}-{action}-{target}`。
///
/// 手动重启入口（`watchdog::record_heal_event`）与自愈执行器共用，确保两处 id 口径一致。
pub(crate) fn next_heal_event_id(now: u64, action: &HealAction, target: &str) -> String {
    let seq = HEAL_EVENT_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{:?}-{}", now, seq, action, target)
}

#[cfg(test)]
mod tests;
