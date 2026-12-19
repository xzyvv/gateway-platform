//! 报警规则 handler

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use gateway_core::config::{validate_alarm_rules, AlarmRuleConfig};
use gateway_core::engine::alarm_rules::{ActiveAlarm, AlarmEventRecord};

use crate::web::clock::now_ms;
use crate::web::config_apply::ConfigWrite;
use crate::web::types::{ApiError, ApiResponse, AppState};

/// 批量替换请求体
#[derive(Debug, Deserialize)]
pub(crate) struct AlarmRulesBody {
    pub rules: Vec<AlarmRuleConfig>,
}

/// 事件查询参数
#[derive(Debug, Deserialize)]
pub(crate) struct AlarmEventsQuery {
    #[serde(default)]
    pub limit: Option<usize>,
}

/// 当前告警查询参数
#[derive(Debug, Deserialize)]
pub(crate) struct ActiveAlarmsQuery {
    #[serde(default)]
    pub limit: Option<usize>,
    /// 可选级别过滤：error / warn / info
    #[serde(default)]
    pub level: Option<String>,
}

/// 当前告警条目（含规则详情与展示名，供概览「当前告警」卡片直接渲染）
#[derive(Debug, Clone, Serialize)]
pub(crate) struct CurrentAlarmItem {
    pub rule_id: String,
    pub name: String,
    pub level: String,
    pub dev: String,
    pub dev_name: String,
    pub pt: String,
    pub pt_name: String,
    pub cond: String,
    pub hi: String,
    pub lo: String,
    pub action: String,
    pub value: Option<f64>,
    pub unit: Option<String>,
    pub triggered_at: i64,
    pub hits: u64,
    pub message: String,
}

/// 当前告警级别统计
#[derive(Debug, Clone, Default, Serialize)]
pub(crate) struct ActiveAlarmLevels {
    pub error: usize,
    pub warn: usize,
    pub info: usize,
}

/// 当前告警查询响应
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ActiveAlarmsResponse {
    pub total: usize,
    pub by_level: ActiveAlarmLevels,
    pub items: Vec<CurrentAlarmItem>,
    pub server_time_ms: i64,
}

/// 报警事件查询响应
#[derive(Debug, Serialize)]
pub(crate) struct AlarmEventsResponse {
    pub active: Vec<ActiveAlarm>,
    pub events: Vec<AlarmEventRecord>,
    pub server_time_ms: i64,
}

fn ensure_valid(rules: &[AlarmRuleConfig]) -> Result<(), ApiError> {
    let errs = validate_alarm_rules(rules);
    if errs.is_empty() {
        Ok(())
    } else {
        Err(ApiError::bad_request(format!(
            "报警规则校验失败: {}",
            errs.join("; ")
        )))
    }
}

async fn write_rules(
    state: &Arc<AppState>,
    rules: Vec<AlarmRuleConfig>,
) -> Result<Vec<AlarmRuleConfig>, ApiError> {
    ensure_valid(&rules)?;
    let mut tx = ConfigWrite::begin(state).await;
    tx.new_cfg().alarm_rules = rules.clone();
    tx.commit(state).await?;
    Ok(rules)
}

/// GET /api/alarm-rules
pub(crate) async fn list_alarm_rules(
    State(state): State<Arc<AppState>>,
) -> Json<ApiResponse<Vec<AlarmRuleConfig>>> {
    let cfg = state.config.load_full();
    Json(ApiResponse::ok(cfg.alarm_rules.clone()))
}

/// PUT /api/alarm-rules —— 整表替换（前端保存 / 删除 / 复制 / 批量 / 恢复默认统一入口）
pub(crate) async fn replace_alarm_rules(
    State(state): State<Arc<AppState>>,
    Json(body): Json<AlarmRulesBody>,
) -> Result<Json<ApiResponse<Vec<AlarmRuleConfig>>>, ApiError> {
    let rules = write_rules(&state, body.rules).await?;
    Ok(Json(ApiResponse::ok(rules)))
}

/// POST /api/alarm-rules —— 新增/按 id 覆盖单条规则
pub(crate) async fn create_alarm_rule(
    State(state): State<Arc<AppState>>,
    Json(rule): Json<AlarmRuleConfig>,
) -> Result<Json<ApiResponse<Vec<AlarmRuleConfig>>>, ApiError> {
    let current = state.config.load_full();
    let mut rules = current.alarm_rules.clone();
    if let Some(existing) = rules.iter_mut().find(|r| r.id == rule.id) {
        *existing = rule;
    } else {
        rules.push(rule);
    }
    let rules = write_rules(&state, rules).await?;
    Ok(Json(ApiResponse::ok(rules)))
}

/// PUT /api/alarm-rules/:id —— 更新指定规则
pub(crate) async fn update_alarm_rule(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(mut rule): Json<AlarmRuleConfig>,
) -> Result<Json<ApiResponse<Vec<AlarmRuleConfig>>>, ApiError> {
    let current = state.config.load_full();
    let mut rules = current.alarm_rules.clone();
    let Some(existing) = rules.iter_mut().find(|r| r.id == id) else {
        return Err(ApiError::not_found(format!("报警规则不存在: {id}")));
    };
    rule.id = id;
    *existing = rule;
    let rules = write_rules(&state, rules).await?;
    Ok(Json(ApiResponse::ok(rules)))
}

/// DELETE /api/alarm-rules/:id —— 删除指定规则
pub(crate) async fn delete_alarm_rule(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Vec<AlarmRuleConfig>>>, ApiError> {
    let current = state.config.load_full();
    let mut rules = current.alarm_rules.clone();
    let before = rules.len();
    rules.retain(|r| r.id != id);
    if rules.len() == before {
        return Err(ApiError::not_found(format!("报警规则不存在: {id}")));
    }
    let rules = write_rules(&state, rules).await?;
    Ok(Json(ApiResponse::ok(rules)))
}

/// 按调度器点位运行态推进离线规则：设备下任一点处于离线段即视为设备离线。
fn refresh_offline_alarms(
    state: &Arc<AppState>,
    cfg: &gateway_core::config::GatewayConfig,
    now: i64,
) {
    let rows = state.south.scheduler.device_status();
    let mut offline_map: HashMap<String, bool> = HashMap::new();
    for row in &rows {
        let offline = row.offline_since_ts > 0 || row.quality.eq_ignore_ascii_case("bad");
        let entry = offline_map.entry(row.device_id.clone()).or_insert(false);
        *entry = *entry || offline;
    }
    if let Some(devices) = cfg.devices.as_ref() {
        for d in devices {
            if let Some(v) = offline_map.get(&d.id).copied() {
                offline_map.insert(d.name.clone(), v);
            }
        }
    }
    gateway_core::engine::alarm_rules::evaluate_offline_with_metrics(
        &offline_map,
        now,
        Some(&state.platform.metrics),
    );
}

fn cond_text(rule: Option<&AlarmRuleConfig>, alarm: &ActiveAlarm) -> String {
    let (cond, hi, lo) = match rule {
        Some(r) => (r.cond.as_str(), r.hi.as_str(), r.lo.as_str()),
        None => (alarm.cond.as_str(), "", ""),
    };
    match cond {
        "gt" => format!("> {hi}"),
        "lt" => format!("< {lo}"),
        "out" => format!("超出 [{lo}, {hi}]"),
        "change" => format!("变化率 > {hi} %/min"),
        "offline" => "设备离线".to_string(),
        other => other.to_string(),
    }
}

/// GET /api/alarm-events —— 当前活动报警 + 最近事件
pub(crate) async fn get_alarm_events(
    State(state): State<Arc<AppState>>,
    Query(q): Query<AlarmEventsQuery>,
) -> Json<ApiResponse<AlarmEventsResponse>> {
    let now = now_ms();
    let cfg = state.config.load_full();
    refresh_offline_alarms(&state, &cfg, now);
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let snap = gateway_core::engine::alarm_rules::snapshot(limit);
    Json(ApiResponse::ok(AlarmEventsResponse {
        active: snap.active,
        events: snap.events,
        server_time_ms: now,
    }))
}

/// GET /api/alarm-events/active —— 当前告警（概览页「当前告警」卡片专用）
///
/// 相比 `/api/alarm-events` 额外补全规则条件与设备/测点展示名，并按级别、触发时间排序。
pub(crate) async fn get_active_alarms(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ActiveAlarmsQuery>,
) -> Json<ApiResponse<ActiveAlarmsResponse>> {
    let now = now_ms();
    let cfg = state.config.load_full();
    refresh_offline_alarms(&state, &cfg, now);
    let snap = gateway_core::engine::alarm_rules::snapshot(500);

    let mut levels = ActiveAlarmLevels::default();
    for a in &snap.active {
        match a.level.as_str() {
            "error" => levels.error += 1,
            "warn" => levels.warn += 1,
            _ => levels.info += 1,
        }
    }
    let total = snap.active.len();
    let level_filter = q.level.as_deref().map(|s| s.trim().to_ascii_lowercase());
    let mut items: Vec<CurrentAlarmItem> = snap
        .active
        .into_iter()
        .filter(|a| {
            level_filter
                .as_deref()
                .map(|lv| lv.is_empty() || a.level == lv)
                .unwrap_or(true)
        })
        .map(|a| {
            let rule = cfg.alarm_rules.iter().find(|r| r.id == a.rule_id);
            let dev_name = cfg
                .devices
                .as_ref()
                .and_then(|ds| {
                    ds.iter()
                        .find(|d| d.id == a.dev || d.name == a.dev)
                        .map(|d| d.name.clone())
                })
                .unwrap_or_else(|| a.dev.clone());
            let pt_name = if a.cond == "offline" {
                format!("设备 {} 离线", dev_name)
            } else {
                a.pt.clone()
            };
            let cond = cond_text(rule, &a);
            let val_txt = a
                .value
                .map(|v| {
                    format!(
                        " {v}{}",
                        a.unit
                            .as_deref()
                            .filter(|u| !u.is_empty())
                            .map(|u| format!(" {u}"))
                            .unwrap_or_default()
                    )
                })
                .unwrap_or_default();
            let message = format!("{} · {} {}{}", a.name, pt_name, val_txt, cond);
            CurrentAlarmItem {
                rule_id: a.rule_id,
                name: a.name,
                level: a.level,
                dev: a.dev,
                dev_name,
                pt: a.pt,
                pt_name,
                cond: a.cond,
                hi: rule.map(|r| r.hi.clone()).unwrap_or_default(),
                lo: rule.map(|r| r.lo.clone()).unwrap_or_default(),
                action: a.action,
                value: a.value,
                unit: a.unit,
                triggered_at: a.triggered_at,
                hits: a.hits,
                message,
            }
        })
        .collect();
    let rank = |lv: &str| match lv {
        "error" => 0,
        "warn" => 1,
        _ => 2,
    };
    items.sort_by(|a, b| {
        rank(&a.level)
            .cmp(&rank(&b.level))
            .then_with(|| b.triggered_at.cmp(&a.triggered_at))
            .then_with(|| a.rule_id.cmp(&b.rule_id))
    });
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    items.truncate(limit);
    Json(ApiResponse::ok(ActiveAlarmsResponse {
        total,
        by_level: levels,
        items,
        server_time_ms: now,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_rule_is_rejected_before_write() {
        let r = AlarmRuleConfig {
            id: "r1".into(),
            name: "rule".into(),
            level: "warn".into(),
            dev: "d1".into(),
            pt: "p".into(),
            cond: "gt".into(),
            hi: "abc".into(),
            lo: String::new(),
            hold: "0".into(),
            action: "log".into(),
            en: "1".into(),
        };
        assert!(ensure_valid(&[r]).is_err());
    }
}
