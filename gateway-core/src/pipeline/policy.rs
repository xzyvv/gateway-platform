//! 数据点上报策略引擎（替代旧的 Aggregation / Deadband / Change 节点）
//!
//! 每个数据点在本地历史 + WebSocket 实时之外，只走一种互斥策略：
//! - 周期：`full_detail` / `latest_snapshot` / `window_aggregate`
//! - 变化：`immediate` / `coalesced`
//!
//! 共享语义：
//! - 首个样本必报；
//! - Bad/Uncertain 绕过策略立即上行（紧急通道）；
//! - 质量恢复（非 Good → Good）强制上行并更新基线；
//! - NaN/Inf 绕过死区直接上行且不更新基线；
//! - 可选心跳（周期到点重发未变化点位的最近上报值）。
//!
//! 周期节拍来自 `mqtt.publish_interval`（由 [`EdgeProcessor::configure`] 注入）。

use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet};

use crate::config::{PointConfig, ReportPolicy, ReportStrategy};
use crate::engine::model::{AggFn, DataPoint, Quality};
use crate::queue::UplinkClass;

/// 补窗（catch-up）单次最多处理的窗口数量，防止离线/时钟前跳一次性产出海量点。
const MAX_CATCHUP_WINDOWS: usize = 64;

/// 策略引擎产出的上行项。
#[derive(Debug, Clone)]
pub struct PolicyEmit {
    pub point: DataPoint,
    pub uplink_class: UplinkClass,
    /// true：该样本已作为仅本地历史行落库，只需原地升级为待上行行；
    /// false：新派生的上行行（窗口聚合值 / 心跳重发），需要新插入队列。
    pub promote_history: bool,
}

/// 一次策略 tick 的结果。
#[derive(Debug, Default)]
pub struct PolicyTickResult {
    pub emits: Vec<PolicyEmit>,
    /// 本次 tick 是否到达上报周期边界（用于唤醒 MQTT 周期发布）。
    pub cycle_flushed: bool,
}

#[derive(Debug, Clone)]
struct PolicyConfig {
    default_policy: ReportPolicy,
    publish_interval_ms: i64,
}

#[derive(Debug, Clone)]
struct PointState {
    policy: ReportPolicy,
    last_quality: Option<Quality>,
    /// 最近一次上行（或判定为变化）的有限值，用于死区比较。
    baseline: Option<f64>,
    /// 最近一次上行时刻（毫秒），用于心跳。
    last_report_ms: i64,
    /// 最近一次上行的 Good 数据点（用于心跳重发）。
    last_reported_dp: Option<DataPoint>,
    /// 本周期待上行样本（latest_snapshot / coalesced 延迟到周期到点输出）。
    pending_latest: Option<DataPoint>,
    /// 当前窗口参数与缓冲。
    window_ms: i64,
    window_start: i64,
    window_values: Vec<(i64, f64)>,
    window_latest_dp: Option<DataPoint>,
    /// 采样触发窗口切换时暂存的已闭合窗口聚合值：(聚合值, 窗口右边界)
    pending_window_out: Vec<(f64, i64)>,
}

impl PointState {
    fn new(policy: ReportPolicy) -> Self {
        Self {
            policy,
            last_quality: None,
            baseline: None,
            last_report_ms: 0,
            last_reported_dp: None,
            pending_latest: None,
            window_ms: 0,
            window_start: 0,
            window_values: Vec::new(),
            window_latest_dp: None,
            pending_window_out: Vec::new(),
        }
    }
}

struct CycleState {
    last_cycle_ms: i64,
}

/// 上报策略引擎（沿用 `EdgeProcessor` 名称以保持装配点稳定）。
pub struct EdgeProcessor {
    cfg: RwLock<PolicyConfig>,
    states: Mutex<HashMap<String, PointState>>,
    cycle: Mutex<CycleState>,
}

impl EdgeProcessor {
    /// 创建默认引擎：全局默认 `periodic/full_detail`，上报周期 5s。
    pub fn new() -> Self {
        Self {
            cfg: RwLock::new(PolicyConfig {
                default_policy: ReportPolicy::full_detail(),
                publish_interval_ms: 5_000,
            }),
            states: Mutex::new(HashMap::new()),
            cycle: Mutex::new(CycleState {
                last_cycle_ms: DataPoint::now(),
            }),
        }
    }

    /// 热更新全局默认策略与上报周期（`mqtt.publish_interval`）。
    ///
    /// 上报周期变化时重置周期计时起点；点位级策略变化在下次处理该点位时
    /// 惰性重置该点位状态（下一份样本按首样本处理）。
    pub fn configure(&self, default_policy: ReportPolicy, publish_interval_secs: u64) {
        let interval_ms = publish_interval_secs
            .max(1)
            .saturating_mul(1000)
            .min(i64::MAX as u64) as i64;
        let mut cfg = self.cfg.write();
        let changed = cfg.publish_interval_ms != interval_ms;
        cfg.default_policy = default_policy;
        cfg.publish_interval_ms = interval_ms;
        drop(cfg);
        if changed {
            self.cycle.lock().last_cycle_ms = DataPoint::now();
        }
    }

    /// 解析点位生效策略（点位显式配置优先，否则继承全局默认）。
    fn resolve_policy(&self, point: &PointConfig) -> ReportPolicy {
        if let Some(p) = &point.report_policy {
            p.clone()
        } else {
            self.cfg.read().default_policy.clone()
        }
    }

    /// 处理一个采集样本。
    ///
    /// 返回 `Some(class)` 表示该样本需要上行（`Urgent` 立即通道 / `Periodic`
    /// 周期通道）；`None` 表示仅保留本地历史，等待周期到点或直接不上行。
    pub fn process(&self, point: &PointConfig, dp: DataPoint) -> Option<UplinkClass> {
        let policy = self.resolve_policy(point);
        let now_ms = DataPoint::now();
        let mut states = self.states.lock();
        let state = states
            .entry(dp.point_id.clone())
            .or_insert_with(|| PointState::new(policy.clone()));
        if state.policy != policy {
            // 热重载改了该点位的策略：重置状态，下一份样本按首样本处理。
            *state = PointState::new(policy.clone());
        }

        let prev_quality = state.last_quality;
        state.last_quality = Some(dp.quality);

        // 1) Bad/Uncertain：绕过策略立即上行（不覆盖 Good 基线）。
        if dp.quality != Quality::Good {
            state.last_report_ms = now_ms;
            return Some(UplinkClass::Urgent);
        }

        // 2) 质量恢复（非 Good → Good）：强制上行并更新基线。
        let recovered = prev_quality.is_some_and(|q| q != Quality::Good);
        if recovered {
            if dp.value.is_finite() {
                state.baseline = Some(dp.value);
            }
            state.last_report_ms = now_ms;
            state.last_reported_dp = Some(dp.clone());
            state.pending_latest = None;
            return Some(UplinkClass::Urgent);
        }

        // 3) NaN/Inf：绕过策略直接上行，且不更新基线。
        if !dp.value.is_finite() {
            state.last_report_ms = now_ms;
            return Some(UplinkClass::Urgent);
        }

        match policy.strategy {
            ReportStrategy::FullDetail => {
                // full_detail：deadband=0 时全量上行；>0 时按死区抑制未变化样本。
                if policy.deadband > 0.0 {
                    if let Some(base) = state.baseline {
                        if (dp.value - base).abs() <= policy.deadband {
                            return None;
                        }
                    }
                }
                state.baseline = Some(dp.value);
                state.last_report_ms = now_ms;
                state.last_reported_dp = Some(dp);
                Some(UplinkClass::Periodic)
            }
            ReportStrategy::LatestSnapshot => {
                if !changed_beyond_deadband(state, dp.value, policy.deadband) {
                    return None;
                }
                state.baseline = Some(dp.value);
                state.pending_latest = Some(dp);
                None
            }
            ReportStrategy::WindowAggregate => {
                let window_ms = policy
                    .effective_window_secs()
                    .unwrap_or(60)
                    .saturating_mul(1000)
                    .min(i64::MAX as u64) as i64;
                let aligned = dp.timestamp - dp.timestamp.rem_euclid(window_ms);
                if state.window_ms != window_ms {
                    state.window_ms = window_ms;
                    state.window_start = aligned;
                    state.window_values.clear();
                    state.pending_window_out.clear();
                } else if dp.timestamp >= state.window_start + window_ms {
                    if !state.window_values.is_empty() {
                        let func = policy.function.unwrap_or(AggFn::Last);
                        let agg = aggregate(&state.window_values, func);
                        state
                            .pending_window_out
                            .push((agg, state.window_start + window_ms));
                    }
                    state.window_start = aligned;
                    state.window_values.clear();
                } else if dp.timestamp < state.window_start {
                    state.window_start = aligned;
                    state.window_values.clear();
                }
                state.window_values.push((dp.timestamp, dp.value));
                state.window_latest_dp = Some(dp);
                state.baseline = Some(state.window_values.last().map(|(_, v)| *v).unwrap_or(0.0));
                None
            }
            ReportStrategy::Immediate => {
                if !changed_beyond_deadband(state, dp.value, policy.deadband) {
                    return None;
                }
                state.baseline = Some(dp.value);
                state.last_report_ms = now_ms;
                state.last_reported_dp = Some(dp);
                Some(UplinkClass::Urgent)
            }
            ReportStrategy::Coalesced => {
                if !changed_beyond_deadband(state, dp.value, policy.deadband) {
                    return None;
                }
                state.baseline = Some(dp.value);
                state.pending_latest = Some(dp);
                None
            }
        }
    }

    /// 周期 tick：输出窗口聚合、周期快照/合并、心跳等延迟上行项。
    pub fn tick(&self, points: &[PointConfig], now_ms: i64) -> PolicyTickResult {
        let cfg = self.cfg.read().clone();
        let point_map: HashMap<&str, &PointConfig> =
            points.iter().map(|p| (p.id.as_str(), p)).collect();
        let cycle_due = {
            let cycle = self.cycle.lock();
            now_ms.saturating_sub(cycle.last_cycle_ms) >= cfg.publish_interval_ms
        };
        let mut emits: Vec<PolicyEmit> = Vec::new();
        let mut states = self.states.lock();

        for (pid, state) in states.iter_mut() {
            let Some(point) = point_map.get(pid.as_str()) else {
                continue;
            };
            let policy = point
                .report_policy
                .clone()
                .unwrap_or_else(|| cfg.default_policy.clone());
            if state.policy != policy {
                *state = PointState::new(policy);
                continue;
            }
            if state.policy.strategy != ReportStrategy::WindowAggregate {
                continue;
            }
            let func = state.policy.function.unwrap_or(AggFn::Last);
            // 采样跨窗时暂存的已闭合窗口
            for (agg, window_end) in state.pending_window_out.drain(..) {
                emits.push(PolicyEmit {
                    point: aggregated_point(pid, state.window_latest_dp.as_ref(), agg, window_end),
                    uplink_class: UplinkClass::Periodic,
                    promote_history: false,
                });
            }
            let window_ms = state.window_ms;
            if window_ms <= 0 {
                continue;
            }
            let mut guard = 0usize;
            while now_ms - state.window_start >= window_ms && guard < MAX_CATCHUP_WINDOWS {
                guard += 1;
                let window_end = state.window_start + window_ms;
                if !state.window_values.is_empty() {
                    let agg = aggregate(&state.window_values, func);
                    emits.push(PolicyEmit {
                        point: aggregated_point(
                            pid,
                            state.window_latest_dp.as_ref(),
                            agg,
                            window_end,
                        ),
                        uplink_class: UplinkClass::Periodic,
                        promote_history: false,
                    });
                    state.window_values.clear();
                }
                state.window_start += window_ms;
            }
            if now_ms - state.window_start >= window_ms {
                // 超过补窗上限：直接对齐到当前窗口边界，跳过中间空洞。
                state.window_start = now_ms - now_ms.rem_euclid(window_ms);
                state.window_values.clear();
            }
        }

        let mut cycle_flushed = false;
        if cycle_due {
            self.cycle.lock().last_cycle_ms = now_ms;
            cycle_flushed = true;
            for (pid, state) in states.iter_mut() {
                let Some(point) = point_map.get(pid.as_str()) else {
                    continue;
                };
                let policy = point
                    .report_policy
                    .clone()
                    .unwrap_or_else(|| cfg.default_policy.clone());
                if state.policy != policy {
                    continue;
                }
                match state.policy.strategy {
                    ReportStrategy::LatestSnapshot | ReportStrategy::Coalesced => {
                        if let Some(dp) = state.pending_latest.take() {
                            state.last_report_ms = now_ms;
                            state.last_reported_dp = Some(dp.clone());
                            emits.push(PolicyEmit {
                                point: dp,
                                uplink_class: UplinkClass::Periodic,
                                promote_history: true,
                            });
                        } else if heartbeat_due(state, &state.policy, now_ms) {
                            if let Some(hb) = heartbeat_point(state, now_ms) {
                                state.last_report_ms = now_ms;
                                emits.push(PolicyEmit {
                                    point: hb,
                                    uplink_class: UplinkClass::Periodic,
                                    promote_history: false,
                                });
                            }
                        }
                    }
                    ReportStrategy::Immediate if heartbeat_due(state, &state.policy, now_ms) => {
                        if let Some(hb) = heartbeat_point(state, now_ms) {
                            state.last_report_ms = now_ms;
                            emits.push(PolicyEmit {
                                point: hb,
                                uplink_class: UplinkClass::Periodic,
                                promote_history: false,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }

        PolicyTickResult {
            emits,
            cycle_flushed,
        }
    }

    /// 强制冲刷所有待上行状态（停机前调用）。
    pub fn flush_all(&self, points: &[PointConfig], now_ms: i64) -> Vec<PolicyEmit> {
        let cfg = self.cfg.read().clone();
        let point_map: HashMap<&str, &PointConfig> =
            points.iter().map(|p| (p.id.as_str(), p)).collect();
        let mut emits = Vec::new();
        let mut states = self.states.lock();
        for (pid, state) in states.iter_mut() {
            let Some(point) = point_map.get(pid.as_str()) else {
                continue;
            };
            let policy = point
                .report_policy
                .clone()
                .unwrap_or_else(|| cfg.default_policy.clone());
            if state.policy != policy {
                continue;
            }
            match state.policy.strategy {
                ReportStrategy::WindowAggregate => {
                    let func = state.policy.function.unwrap_or(AggFn::Last);
                    for (agg, window_end) in state.pending_window_out.drain(..) {
                        emits.push(PolicyEmit {
                            point: aggregated_point(
                                pid,
                                state.window_latest_dp.as_ref(),
                                agg,
                                window_end,
                            ),
                            uplink_class: UplinkClass::Periodic,
                            promote_history: false,
                        });
                    }
                    if !state.window_values.is_empty() {
                        let agg = aggregate(&state.window_values, func);
                        emits.push(PolicyEmit {
                            point: aggregated_point(
                                pid,
                                state.window_latest_dp.as_ref(),
                                agg,
                                now_ms,
                            ),
                            uplink_class: UplinkClass::Periodic,
                            promote_history: false,
                        });
                        state.window_values.clear();
                    }
                }
                ReportStrategy::LatestSnapshot | ReportStrategy::Coalesced => {
                    if let Some(dp) = state.pending_latest.take() {
                        emits.push(PolicyEmit {
                            point: dp,
                            uplink_class: UplinkClass::Periodic,
                            promote_history: true,
                        });
                    }
                }
                _ => {}
            }
        }
        emits
    }

    /// 清理已下线点位状态（DD-16 防内存单调增长）。
    pub fn prune(&self, active: &HashSet<String>) {
        self.states.lock().retain(|id, _| active.contains(id));
    }

    /// 当前已跟踪点位数（测试/诊断用）。
    pub fn tracked_points(&self) -> usize {
        self.states.lock().len()
    }
}

impl Default for EdgeProcessor {
    fn default() -> Self {
        Self::new()
    }
}

fn changed_beyond_deadband(state: &PointState, value: f64, deadband: f64) -> bool {
    match state.baseline {
        None => true,
        Some(base) => {
            if deadband <= 0.0 {
                value != base
            } else {
                (value - base).abs() > deadband
            }
        }
    }
}

fn heartbeat_due(state: &PointState, policy: &ReportPolicy, now_ms: i64) -> bool {
    if policy.heartbeat_secs == 0 || state.last_reported_dp.is_none() {
        return false;
    }
    let heartbeat_ms = policy
        .heartbeat_secs
        .saturating_mul(1000)
        .min(i64::MAX as u64) as i64;
    now_ms.saturating_sub(state.last_report_ms) >= heartbeat_ms
}

fn heartbeat_point(state: &PointState, now_ms: i64) -> Option<DataPoint> {
    let mut dp = state.last_reported_dp.clone()?;
    dp.timestamp = now_ms;
    dp.source_ts = now_ms;
    Some(dp)
}

fn aggregated_point(
    point_id: &str,
    template: Option<&DataPoint>,
    value: f64,
    window_end: i64,
) -> DataPoint {
    DataPoint {
        point_id: point_id.to_string(),
        device_id: template.map(|d| d.device_id.clone()).unwrap_or_default(),
        value,
        raw_value: value,
        raw_type: "aggregated".to_string(),
        quality: Quality::Good,
        quality_reason: String::new(),
        timestamp: window_end,
        source_ts: window_end,
        stale_count: 0,
        value_text: None,
    }
}

/// 聚合计算（last/avg/max/min/sum）。
pub(crate) fn aggregate(values: &[(i64, f64)], func: AggFn) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    match func {
        AggFn::Last => values.last().map(|(_, v)| *v).unwrap_or(0.0),
        AggFn::Avg => {
            let sum: f64 = values.iter().map(|(_, v)| v).sum();
            sum / values.len() as f64
        }
        AggFn::Max => values
            .iter()
            .map(|(_, v)| *v)
            .fold(f64::NEG_INFINITY, f64::max),
        AggFn::Min => values.iter().map(|(_, v)| *v).fold(f64::INFINITY, f64::min),
        AggFn::Sum => values.iter().map(|(_, v)| v).sum(),
    }
}

#[cfg(test)]
#[path = "policy_tests.rs"]
mod policy_tests;
