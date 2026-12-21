//! 可配置报警规则引擎（`/api/alarm-rules` 的运行时状态机）
//!
//! 与 [`super::alarm::AlarmEngine`] 的点位级阈值报警互补：这里评估配置里的
//! `alarm_rules`（条件 gt / lt / out / change / offline，支持持续时间 hold），
//! 维护「触发中」活动报警与最近事件环形缓冲，供 `/api/alarm-events` 查询与
//! 前端概览 / 报警配置页消费。
//!
//! 状态为进程内全局单例（`Lazy<Mutex<Store>>`）：配置热更时通过
//! [`set_compiled_rules`] 原子替换规则集并保留仍存在规则的触发状态。

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use once_cell::sync::Lazy;
use serde::Serialize;

use crate::config::{AlarmRuleConfig, GatewayConfig};
use crate::engine::model::{DataPoint, Quality};

/// 事件环形缓冲上限
const MAX_EVENTS: usize = 500;

/// 经设备 / 点位映射后的可执行规则
#[derive(Debug, Clone)]
pub struct CompiledRule {
    pub rule: AlarmRuleConfig,
    /// 阈值 / 变化率规则匹配到的后端 point_id 列表
    pub point_ids: Vec<String>,
    /// 离线规则匹配到的设备标识（device_id / 设备名）
    pub device_ids: Vec<String>,
    /// 点位单位（用于前端展示）
    pub unit: Option<String>,
}

/// 当前触发中的报警
#[derive(Debug, Clone, Serialize)]
pub struct ActiveAlarm {
    pub rule_id: String,
    pub name: String,
    pub level: String,
    pub dev: String,
    pub pt: String,
    pub cond: String,
    pub value: Option<f64>,
    pub unit: Option<String>,
    pub triggered_at: i64,
    pub hits: u64,
    pub action: String,
}

/// 报警事件（触发 / 恢复）
#[derive(Debug, Clone, Serialize)]
pub struct AlarmEventRecord {
    pub id: u64,
    pub rule_id: String,
    pub name: String,
    pub level: String,
    pub dev: String,
    pub pt: String,
    pub cond: String,
    /// trigger / recover
    pub event: String,
    pub value: Option<f64>,
    pub unit: Option<String>,
    pub timestamp: i64,
    pub action: String,
    pub message: String,
}

/// 查询快照
#[derive(Debug, Clone, Serialize)]
pub struct AlarmSnapshot {
    pub active: Vec<ActiveAlarm>,
    pub events: Vec<AlarmEventRecord>,
}

#[derive(Default)]
struct Store {
    rules: Vec<CompiledRule>,
    active: HashMap<String, ActiveAlarm>,
    events: VecDeque<AlarmEventRecord>,
    /// rule_id -> 首次命中的时间戳（持续时间 hold 去抖用）
    pending: HashMap<String, i64>,
    /// rule_id -> 上一样本 (value, timestamp)，用于变化率条件
    prev_values: HashMap<String, (f64, i64)>,
    next_event_id: u64,
}

static STORE: Lazy<Mutex<Store>> = Lazy::new(|| Mutex::new(Store::default()));

/// 编译报警规则：把前端规则（dev = deviceMeta key / pt = 测点名）映射到后端 point_id。
pub fn compile_rules(
    rules: &[AlarmRuleConfig],
    expanded: &[crate::config::PointConfig],
    cfg: &GatewayConfig,
) -> Vec<CompiledRule> {
    let devices = cfg.devices.clone().unwrap_or_default();
    let mut out = Vec::with_capacity(rules.len());
    for raw in rules {
        // 配置校验侧按 trim 后值判定合法性；运行期同样先规范化，避免带首尾空白的
        // dev/pt/cond 通过校验却在编译/命中时永远匹配不到配置的设备或测点。
        let mut r = raw.clone();
        r.dev = r.dev.trim().to_string();
        r.pt = r.pt.trim().to_string();
        r.cond = r.cond.trim().to_string();
        r.en = r.en.trim().to_string();
        r.action = r.action.trim().to_string();
        r.level = r.level.trim().to_string();
        r.hi = r.hi.trim().to_string();
        r.lo = r.lo.trim().to_string();
        r.hold = r.hold.trim().to_string();
        let r = &r;
        let mut point_ids: Vec<String> = Vec::new();
        let mut device_ids: Vec<String> = vec![r.dev.clone()];
        let mut unit: Option<String> = None;
        for d in &devices {
            if d.id == r.dev || d.name == r.dev {
                if !d.id.is_empty() {
                    device_ids.push(d.id.clone());
                }
                if !d.name.is_empty() {
                    device_ids.push(d.name.clone());
                }
            }
        }
        for p in expanded {
            let by_device = p.device_id.as_deref() == Some(r.dev.as_str())
                || p.device_id
                    .as_deref()
                    .is_some_and(|id| device_ids.iter().any(|x| x == id));
            // 未绑定设备点位：前端 dev = "__unbound__<bus>"，后端 device_id 为空
            let by_unbound = p.device_id.as_deref().map(str::is_empty).unwrap_or(true)
                && r.dev
                    .strip_prefix("__unbound__")
                    .is_some_and(|bus| p.bus == bus);
            if r.cond.trim() == "offline" {
                if by_device {
                    if let Some(id) = p.device_id.as_deref().filter(|s| !s.is_empty()) {
                        if !device_ids.iter().any(|x| x == id) {
                            device_ids.push(id.to_string());
                        }
                    }
                }
                continue;
            }
            if (by_device || by_unbound)
                && p.name.as_deref() == Some(r.pt.as_str())
                && !point_ids.iter().any(|x| x == &p.id)
            {
                point_ids.push(p.id.clone());
                if unit.is_none() {
                    unit = p.unit.clone();
                }
            }
        }
        device_ids.sort();
        device_ids.dedup();
        out.push(CompiledRule {
            rule: r.clone(), // normalized clone above; keeps events/messages clean
            point_ids,
            device_ids,
            unit,
        });
    }
    out
}

/// 替换规则集（启动与配置热更时调用）。
///
/// 保留仍存在规则的触发状态与事件历史；已删除规则的活动报警立即清除并追加
/// 一条恢复事件（避免前端一直显示一条不存在的规则在触发）。
pub fn set_compiled_rules(rules: Vec<CompiledRule>) {
    let mut store = match STORE.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let ids: std::collections::HashSet<String> = rules.iter().map(|r| r.rule.id.clone()).collect();
    let removed: Vec<String> = store
        .active
        .keys()
        .filter(|id| !ids.contains(*id))
        .cloned()
        .collect();
    for id in removed {
        if let Some(old) = store.active.remove(&id) {
            let ev = AlarmEventRecord {
                id: next_id(&mut store),
                rule_id: old.rule_id.clone(),
                name: old.name.clone(),
                level: old.level.clone(),
                dev: old.dev.clone(),
                pt: old.pt.clone(),
                cond: old.cond.clone(),
                event: "recover".to_string(),
                value: old.value,
                unit: old.unit.clone(),
                timestamp: crate::engine::model::DataPoint::now(),
                action: old.action.clone(),
                message: format!("报警恢复：{}（规则已删除或停用）", old.name),
            };
            push_event(&mut store, ev);
        }
    }
    store.pending.retain(|id, _| ids.contains(id));
    store.prev_values.retain(|id, _| ids.contains(id));
    store.rules = rules;
}

/// 清空全部运行态（测试 / 导入重置用）
pub fn clear_runtime() {
    let mut store = match STORE.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    store.active.clear();
    store.events.clear();
    store.pending.clear();
    store.prev_values.clear();
}

/// 读取当前规则编译结果（测试用）
pub fn compiled_rules() -> Vec<CompiledRule> {
    STORE.lock().map(|s| s.rules.clone()).unwrap_or_default()
}

fn next_id(store: &mut Store) -> u64 {
    store.next_event_id = store.next_event_id.wrapping_add(1);
    store.next_event_id
}

fn push_event(store: &mut Store, ev: AlarmEventRecord) {
    store.events.push_back(ev);
    while store.events.len() > MAX_EVENTS {
        store.events.pop_front();
    }
}

fn parse_num(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    t.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn cond_text(r: &AlarmRuleConfig) -> String {
    match r.cond.trim() {
        "gt" => format!("> {}", r.hi),
        "lt" => format!("< {}", r.lo),
        "out" => format!("超出 [{} , {}]", r.lo, r.hi),
        "change" => format!("变化率 > {} %/min", r.hi),
        "offline" => "设备离线".to_string(),
        _ => r.cond.clone(),
    }
}

/// 评估单个样本命中结果（不修改状态）
fn raw_hit(rule: &AlarmRuleConfig, value: f64) -> bool {
    match rule.cond.trim() {
        "gt" => parse_num(&rule.hi).is_some_and(|hi| value > hi),
        "lt" => parse_num(&rule.lo).is_some_and(|lo| value < lo),
        "out" => {
            let hi = parse_num(&rule.hi);
            let lo = parse_num(&rule.lo);
            hi.is_some_and(|h| value > h) || lo.is_some_and(|l| value < l)
        }
        _ => false,
    }
}

/// 处理一次命中/未命中，更新 active / events / pending。返回产生的事件数。
fn apply_state(
    store: &mut Store,
    rule: &AlarmRuleConfig,
    unit: &Option<String>,
    hit: bool,
    value: Option<f64>,
    ts: i64,
) -> Vec<AlarmEventRecord> {
    let id = &rule.id;
    let mut out = Vec::new();
    // 配置期已限制 hold <= MAX_ALARM_HOLD_SECS；这里再用饱和乘 + 钳制兜底，
    // 避免绕过校验的历史配置在 debug 构建溢出 panic / release 回绕成负值。
    let hold_ms = rule
        .hold
        .trim()
        .parse::<u64>()
        .unwrap_or(0)
        .saturating_mul(1000)
        .min(i64::MAX as u64);
    if hit {
        if !store.active.contains_key(id) {
            if hold_ms > 0 {
                let since = *store.pending.entry(id.clone()).or_insert(ts);
                if ts.saturating_sub(since) < hold_ms as i64 {
                    return out; // 持续超限时间不足，等待
                }
            }
            store.pending.remove(id);
            let active = ActiveAlarm {
                rule_id: rule.id.clone(),
                name: rule.name.clone(),
                level: rule.level.clone(),
                dev: rule.dev.clone(),
                pt: rule.pt.clone(),
                cond: rule.cond.clone(),
                value,
                unit: unit.clone(),
                triggered_at: ts,
                hits: 1,
                action: rule.action.clone(),
            };
            store.active.insert(rule.id.clone(), active.clone());
            let val_txt = value.map(|v| format!(" {v}")).unwrap_or_default();
            let msg = format!(
                "报警触发：{} · {}{} {}",
                rule.name,
                if rule.cond.trim() == "offline" {
                    rule.dev.as_str()
                } else {
                    rule.pt.as_str()
                },
                val_txt,
                cond_text(rule)
            );
            let ev = AlarmEventRecord {
                id: next_id(store),
                rule_id: rule.id.clone(),
                name: rule.name.clone(),
                level: rule.level.clone(),
                dev: rule.dev.clone(),
                pt: rule.pt.clone(),
                cond: rule.cond.clone(),
                event: "trigger".to_string(),
                value,
                unit: unit.clone(),
                timestamp: ts,
                action: rule.action.clone(),
                message: msg,
            };
            push_event(store, ev.clone());
            out.push(ev);
        } else if let Some(a) = store.active.get_mut(id) {
            a.value = value;
            a.hits = a.hits.saturating_add(1);
        }
    } else {
        store.pending.remove(id);
        if let Some(old) = store.active.remove(id) {
            let msg = format!("报警恢复：{} · {} 已回到正常范围", rule.name, rule.pt);
            let ev = AlarmEventRecord {
                id: next_id(store),
                rule_id: rule.id.clone(),
                name: rule.name.clone(),
                level: rule.level.clone(),
                dev: rule.dev.clone(),
                pt: rule.pt.clone(),
                cond: rule.cond.clone(),
                event: "recover".to_string(),
                value,
                unit: old.unit.clone(),
                timestamp: ts,
                action: rule.action.clone(),
                message: msg,
            };
            push_event(store, ev.clone());
            out.push(ev);
        }
    }
    out
}

fn record_triggers(events: &[AlarmEventRecord], metrics: Option<&crate::engine::metrics::Metrics>) {
    if let Some(m) = metrics {
        for ev in events {
            if ev.event == "trigger" {
                // 计入「今日告警」统一指标（点位级阈值 + 可配置规则共用同一口径）
                m.inc_alarm_trigger();
            }
        }
    }
}

/// 评估一个实时数据点（由报警引擎在 RealtimeBus 循环中调用）。
pub fn evaluate_datapoint(p: &DataPoint) -> Vec<AlarmEventRecord> {
    evaluate_datapoint_with_metrics(p, None)
}

/// 同 [`evaluate_datapoint`]，并把新触发的告警计入 Metrics（`today_alerts`）。
pub fn evaluate_datapoint_with_metrics(
    p: &DataPoint,
    metrics: Option<&crate::engine::metrics::Metrics>,
) -> Vec<AlarmEventRecord> {
    if p.quality != Quality::Good || !p.value.is_finite() {
        return Vec::new();
    }
    let value = p.value;
    let ts = p.timestamp;
    let mut store = match STORE.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let matched: Vec<CompiledRule> = store
        .rules
        .iter()
        .filter(|c| {
            c.rule.en.trim() != "0"
                && c.rule.cond.trim() != "offline"
                && c.point_ids.iter().any(|id| id == &p.point_id)
        })
        .cloned()
        .collect();
    let mut events = Vec::new();
    for c in matched {
        let rule = &c.rule;
        let hit = if rule.cond.trim() == "change" {
            let prev = store.prev_values.insert(rule.id.clone(), (value, ts));
            let thr = parse_num(&rule.hi);
            match (prev, thr) {
                (Some((prev_v, prev_ts)), Some(thr))
                    if prev_v.is_finite() && prev_v.abs() > 1e-9 && ts > prev_ts =>
                {
                    let dt_min = ((ts - prev_ts) as f64 / 60_000.0).max(1.0 / 60.0);
                    let rate = (value - prev_v).abs() / prev_v.abs() * 100.0 / dt_min;
                    rate > thr
                }
                _ => false,
            }
        } else {
            raw_hit(rule, value)
        };
        events.extend(apply_state(&mut store, rule, &c.unit, hit, Some(value), ts));
    }
    drop(store);
    record_triggers(&events, metrics);
    events
}

/// 评估设备离线规则：`offline_map` 为「设备标识 -> 是否离线」。
///
/// 由 `/api/alarm-events` 在每次查询前根据调度器状态调用，实现离线规则的
/// 状态推进（无需额外后台定时器）。
pub fn evaluate_offline(offline_map: &HashMap<String, bool>, ts: i64) -> Vec<AlarmEventRecord> {
    evaluate_offline_with_metrics(offline_map, ts, None)
}

/// 同 [`evaluate_offline`]，并把新触发的离线告警计入 Metrics。
pub fn evaluate_offline_with_metrics(
    offline_map: &HashMap<String, bool>,
    ts: i64,
    metrics: Option<&crate::engine::metrics::Metrics>,
) -> Vec<AlarmEventRecord> {
    let mut store = match STORE.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let rules: Vec<CompiledRule> = store
        .rules
        .iter()
        .filter(|c| c.rule.en.trim() != "0" && c.rule.cond.trim() == "offline")
        .cloned()
        .collect();
    let mut events = Vec::new();
    for c in rules {
        let offline = c
            .device_ids
            .iter()
            .any(|id| offline_map.get(id).copied().unwrap_or(false));
        events.extend(apply_state(&mut store, &c.rule, &None, offline, None, ts));
    }
    drop(store);
    record_triggers(&events, metrics);
    events
}

/// 读取当前活动报警与最近事件（最新在前）。
pub fn snapshot(limit: usize) -> AlarmSnapshot {
    let store = match STORE.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let mut active: Vec<ActiveAlarm> = store.active.values().cloned().collect();
    active.sort_by(|a, b| {
        b.triggered_at
            .cmp(&a.triggered_at)
            .then_with(|| a.rule_id.cmp(&b.rule_id))
    });
    let mut events: Vec<AlarmEventRecord> = store.events.iter().cloned().collect();
    events.reverse();
    events.truncate(limit.min(MAX_EVENTS));
    AlarmSnapshot { active, events }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::PointConfig;

    /// 规则引擎使用进程内全局状态，测试之间需串行执行避免相互清空
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn rule(id: &str, cond: &str, hi: &str, lo: &str) -> AlarmRuleConfig {
        AlarmRuleConfig {
            id: id.into(),
            name: format!("规则{id}"),
            level: "warn".into(),
            dev: "dev1".into(),
            pt: "温度".into(),
            cond: cond.into(),
            hi: hi.into(),
            lo: lo.into(),
            hold: "0".into(),
            action: "log".into(),
            en: "1".into(),
        }
    }

    fn point(id: &str, name: &str) -> PointConfig {
        PointConfig {
            id: id.into(),
            name: Some(name.into()),
            device_id: Some("dev1".into()),
            unit: Some("℃".into()),
            ..Default::default()
        }
    }

    fn dp(point_id: &str, value: f64, ts: i64) -> DataPoint {
        DataPoint {
            point_id: point_id.into(),
            device_id: "dev1".into(),
            value,
            raw_value: value,
            raw_type: "f64".into(),
            quality: Quality::Good,
            quality_reason: String::new(),
            timestamp: ts,
            source_ts: ts,
            stale_count: 0,
            value_text: None,
        }
    }

    #[test]
    fn compile_maps_device_point_to_point_id_and_evaluates_trigger_recover() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let rules = vec![rule("r1", "gt", "50", "")];
        let expanded = vec![point("p1", "温度")];
        let cfg = GatewayConfig::default();
        let compiled = compile_rules(&rules, &expanded, &cfg);
        assert_eq!(compiled[0].point_ids, vec!["p1".to_string()]);
        assert_eq!(compiled[0].unit.as_deref(), Some("℃"));

        clear_runtime();
        set_compiled_rules(compiled);
        assert!(evaluate_datapoint(&dp("p1", 40.0, 1000)).is_empty());
        let ev = evaluate_datapoint(&dp("p1", 55.0, 2000));
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].event, "trigger");
        // 持续超限不重复触发
        assert!(evaluate_datapoint(&dp("p1", 60.0, 3000)).is_empty());
        assert_eq!(snapshot(10).active.len(), 1);
        assert_eq!(snapshot(10).active[0].hits, 2);

        let rec = evaluate_datapoint(&dp("p1", 30.0, 4000));
        assert_eq!(rec.len(), 1);
        assert_eq!(rec[0].event, "recover");
        assert!(snapshot(10).active.is_empty());
    }

    #[test]
    fn hold_defers_trigger_until_sustained() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let rules = vec![AlarmRuleConfig {
            hold: "10".into(),
            ..rule("r2", "gt", "50", "")
        }];
        let cfg = GatewayConfig::default();
        clear_runtime();
        set_compiled_rules(compile_rules(&rules, &[point("p1", "温度")], &cfg));
        assert!(evaluate_datapoint(&dp("p1", 55.0, 1_000)).is_empty());
        assert!(evaluate_datapoint(&dp("p1", 55.0, 6_000)).is_empty());
        let ev = evaluate_datapoint(&dp("p1", 55.0, 11_000));
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].event, "trigger");
    }

    #[test]
    fn offline_rule_triggers_and_recovers() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let rules = vec![AlarmRuleConfig {
            pt: String::new(),
            ..rule("r3", "offline", "", "")
        }];
        let cfg = GatewayConfig::default();
        clear_runtime();
        set_compiled_rules(compile_rules(&rules, &[], &cfg));
        let mut map = HashMap::new();
        map.insert("dev1".to_string(), true);
        let ev = evaluate_offline(&map, 1000);
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].event, "trigger");
        map.insert("dev1".to_string(), false);
        let rec = evaluate_offline(&map, 2000);
        assert_eq!(rec.len(), 1);
        assert_eq!(rec[0].event, "recover");
    }

    #[test]
    fn rule_trigger_increments_today_alert_metric() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use std::sync::atomic::Ordering;
        let rules = vec![rule("r5", "gt", "50", "")];
        let cfg = GatewayConfig::default();
        clear_runtime();
        set_compiled_rules(compile_rules(&rules, &[point("p1", "温度")], &cfg));
        let metrics = crate::engine::metrics::Metrics::default();
        let before = metrics.daily_alerts.load(Ordering::Relaxed);
        let ev = evaluate_datapoint_with_metrics(&dp("p1", 60.0, 1000), Some(&metrics));
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].event, "trigger");
        assert_eq!(metrics.daily_alerts.load(Ordering::Relaxed), before + 1);
        // 持续超限不重复累加
        evaluate_datapoint_with_metrics(&dp("p1", 61.0, 2000), Some(&metrics));
        assert_eq!(metrics.daily_alerts.load(Ordering::Relaxed), before + 1);
    }

    #[test]
    fn change_rule_uses_actual_sample_interval() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let rules = vec![rule("r4", "change", "10", "")];
        let cfg = GatewayConfig::default();
        clear_runtime();
        set_compiled_rules(compile_rules(&rules, &[point("p1", "温度")], &cfg));
        // 60s 内涨 20% => 20%/min > 10
        evaluate_datapoint(&dp("p1", 100.0, 0));
        let ev = evaluate_datapoint(&dp("p1", 120.0, 60_000));
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].event, "trigger");
    }

    /// 校验侧 trim 放行的带空白字段，运行期必须同口径规范化，否则规则静默永不触发。
    #[test]
    fn whitespace_padded_rule_fields_are_normalized_and_trigger() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut gt = rule("r-ws", " gt ", "50", "");
        gt.dev = "  dev1  ".into();
        gt.pt = "  温度  ".into();
        gt.en = " 1 ".into();
        let cfg = GatewayConfig::default();
        clear_runtime();
        let compiled = compile_rules(&[gt.clone()], &[point("p1", "温度")], &cfg);
        assert_eq!(compiled[0].point_ids, vec!["p1".to_string()]);
        assert_eq!(compiled[0].rule.cond, "gt");
        set_compiled_rules(compiled);
        let ev = evaluate_datapoint(&dp("p1", 60.0, 1000));
        assert_eq!(ev.len(), 1, "带空白的 gt 规则必须能触发");

        // 离线规则同样规范化 dev/cond 后能命中设备
        let mut offline = rule("r-off", " offline ", "", "");
        offline.dev = " dev1 ".into();
        offline.pt = String::new();
        clear_runtime();
        set_compiled_rules(compile_rules(&[offline], &[], &cfg));
        let mut map = HashMap::new();
        map.insert("dev1".to_string(), true);
        let ev = evaluate_offline(&map, 1000);
        assert_eq!(ev.len(), 1, "带空白的 offline 规则必须能触发");
    }
}
