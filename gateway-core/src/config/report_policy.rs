//! 数据点上报策略（周期上报 / 变化上报统一模型）
//!
//! 每个数据点在「本地历史 + WebSocket 实时」之外，只有**一种**互斥的北向上报策略：
//!
//! - 周期上报（Periodic）：
//!   - `full_detail`：每个样本都上行（全量明细）；
//!   - `latest_snapshot`：每个上报周期内每个点位只上行最新一个样本；周期内无新样本不上行；
//!   - `window_aggregate`：按独立时间窗口聚合（last/avg/max/min/sum），窗口闭合产出一次；
//! - 变化上报（OnChange）：
//!   - `immediate`：变化超过死区立即上行（紧急通道，唤醒 MQTT 发布循环）；
//!   - `coalesced`：上报周期内收集变化点位，周期到点只上行每个变化点位的最新值。
//!
//! 所有策略共享：首个样本必报；Bad/Uncertain 绕过策略直通；质量恢复强制上报；
//! 非有限值（NaN/Inf）绕过死区且不更新基线；可选心跳（周期到点重发未变化点位）。

use serde::{Deserialize, Serialize};
use validator::Validate;

use crate::engine::model::AggFn;

/// 聚合窗口上限（秒，30 天）。
///
/// 运行期用 `window * 1000` 换算毫秒并转 `i64`；无上限时超大值会在 debug 构建
/// 乘法溢出 panic、release 构建回绕成负数，导致聚合窗口对齐/补齐逻辑失效。
pub const MAX_AGGREGATION_WINDOW_SECS: u64 = 2_592_000;

/// 心跳补发周期上限（秒，30 天）。
///
/// 运行期会把心跳秒数换算为毫秒与时间戳比较；无上限时超大值在 debug 构建
/// 乘法溢出 panic，release 构建回绕成负数导致心跳判定异常。
pub const MAX_HEARTBEAT_SECS: u64 = 2_592_000;

/// 上报策略类型（五选一，互斥）。
#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    schemars::JsonSchema,
    ts_rs::TS,
)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReportStrategy {
    /// 周期上报：全量明细（每个样本都上行）
    #[default]
    FullDetail,
    /// 周期上报：最新快照（每周期每点一条最新值，无新样本不发）
    LatestSnapshot,
    /// 周期上报：窗口聚合（窗口独立，闭合产出一次）
    WindowAggregate,
    /// 变化上报：立即上行（超过死区立刻走紧急通道）
    Immediate,
    /// 变化上报：周期合并（周期内只上行每个变化点位的最新值）
    Coalesced,
}

impl ReportStrategy {
    /// 是否属于周期上报类。
    pub fn is_periodic(self) -> bool {
        matches!(
            self,
            Self::FullDetail | Self::LatestSnapshot | Self::WindowAggregate
        )
    }

    /// 是否属于变化上报类。
    pub fn is_on_change(self) -> bool {
        matches!(self, Self::Immediate | Self::Coalesced)
    }
}

/// 数据点上报策略配置。
///
/// 字段 `strategy` 决定唯一策略；`window_secs`/`function` 仅 `window_aggregate` 生效；
/// `deadband`/`heartbeat_secs` 对所有策略共享（`deadband=0` 表示任何差异都算变化；
/// `heartbeat_secs=0` 表示关闭心跳）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct ReportPolicy {
    /// 策略类型
    #[serde(default)]
    pub strategy: ReportStrategy,

    /// 聚合窗口（秒）；仅 `window_aggregate` 必填，范围 1..=MAX_AGGREGATION_WINDOW_SECS
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "number | null")]
    pub window_secs: Option<u64>,

    /// 聚合函数；仅 `window_aggregate` 生效，缺省 `last`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "\"last\" | \"avg\" | \"max\" | \"min\" | \"sum\" | null")]
    pub function: Option<AggFn>,

    /// 死区阈值（>= 0；0 表示任何差异都算变化）
    #[serde(default)]
    pub deadband: f64,

    /// 心跳周期（秒；0 = 关闭）。到点重发未变化点位的最近一次上报值。
    #[serde(default)]
    pub heartbeat_secs: u64,
}

impl Default for ReportPolicy {
    fn default() -> Self {
        Self {
            strategy: ReportStrategy::FullDetail,
            window_secs: None,
            function: None,
            deadband: 0.0,
            heartbeat_secs: 0,
        }
    }
}

impl ReportPolicy {
    /// 周期全量明细策略（默认）。
    pub fn full_detail() -> Self {
        Self::default()
    }

    /// 周期最新快照策略。
    pub fn latest_snapshot(deadband: f64, heartbeat_secs: u64) -> Self {
        Self {
            strategy: ReportStrategy::LatestSnapshot,
            deadband,
            heartbeat_secs,
            ..Self::default()
        }
    }

    /// 周期窗口聚合策略。
    pub fn window_aggregate(
        window_secs: u64,
        function: AggFn,
        deadband: f64,
        heartbeat_secs: u64,
    ) -> Self {
        Self {
            strategy: ReportStrategy::WindowAggregate,
            window_secs: Some(window_secs),
            function: Some(function),
            deadband,
            heartbeat_secs,
        }
    }

    /// 变化立即上行策略。
    pub fn immediate(deadband: f64, heartbeat_secs: u64) -> Self {
        Self {
            strategy: ReportStrategy::Immediate,
            deadband,
            heartbeat_secs,
            ..Self::default()
        }
    }

    /// 变化周期合并策略。
    pub fn coalesced(deadband: f64, heartbeat_secs: u64) -> Self {
        Self {
            strategy: ReportStrategy::Coalesced,
            deadband,
            heartbeat_secs,
            ..Self::default()
        }
    }

    /// 聚合窗口秒数（仅 window_aggregate 返回 Some）。
    pub fn effective_window_secs(&self) -> Option<u64> {
        if self.strategy == ReportStrategy::WindowAggregate {
            self.window_secs.filter(|w| *w > 0)
        } else {
            None
        }
    }

    /// 聚合函数（仅 window_aggregate 返回 Some，缺省 last）。
    pub fn effective_function(&self) -> Option<AggFn> {
        if self.strategy == ReportStrategy::WindowAggregate {
            Some(self.function.unwrap_or(AggFn::Last))
        } else {
            None
        }
    }

    /// 策略语义校验；返回空 Vec 表示合法。
    pub fn semantic_errors(&self, label: &str) -> Vec<String> {
        let mut errs = Vec::new();
        if !self.deadband.is_finite() || self.deadband < 0.0 {
            errs.push(format!(
                "{label}.deadband 必须为 >= 0 的有限数值，当前 {}",
                self.deadband
            ));
        }
        if self.heartbeat_secs > MAX_HEARTBEAT_SECS {
            errs.push(format!(
                "{label}.heartbeat_secs {} 超过上限 {} 秒",
                self.heartbeat_secs, MAX_HEARTBEAT_SECS
            ));
        }
        if self.strategy == ReportStrategy::WindowAggregate {
            match self.window_secs {
                None => errs.push(format!(
                    "{label}.window_secs 必填：window_aggregate 必须指定聚合窗口（秒）"
                )),
                Some(0) => errs.push(format!(
                    "{label}.window_secs 必须 >= 1（0 会导致窗口永不闭合）"
                )),
                Some(w) if w > MAX_AGGREGATION_WINDOW_SECS => errs.push(format!(
                    "{label}.window_secs {} 超过上限 {} 秒（运行期换算毫秒会溢出）",
                    w, MAX_AGGREGATION_WINDOW_SECS
                )),
                Some(_) => {}
            }
        }
        errs
    }
}

/// 全局默认上报策略配置（`GatewayConfig.reporting`）。
///
/// 点位未显式配置 `report_policy` 时继承 `default_policy`。
#[derive(
    Debug, Clone, PartialEq, Serialize, Deserialize, Validate, schemars::JsonSchema, ts_rs::TS,
)]
#[ts(export)]
pub struct ReportingConfig {
    /// 全局默认上报策略（默认 periodic/full_detail）
    #[serde(default)]
    pub default_policy: ReportPolicy,
}

impl Default for ReportingConfig {
    fn default() -> Self {
        Self {
            default_policy: ReportPolicy::full_detail(),
        }
    }
}
