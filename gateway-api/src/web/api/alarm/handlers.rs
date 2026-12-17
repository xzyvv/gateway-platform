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

/// GET /api/alarm-events —— 当前活动报警 + 最近事件
pub(crate) async fn get_alarm_events(
    State(state): State<Arc<AppState>>,
    Query(q): Query<AlarmEventsQuery>,
) -> Json<ApiResponse<AlarmEventsResponse>> {
    let now = now_ms();
    let cfg = state.config.load_full();
    // 按调度器点位运行态评估离线规则：设备下任一点处于离线段即视为设备离线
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
    gateway_core::engine::alarm_rules::evaluate_offline(&offline_map, now);
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let snap = gateway_core::engine::alarm_rules::snapshot(limit);
    Json(ApiResponse::ok(AlarmEventsResponse {
        active: snap.active,
        events: snap.events,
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
