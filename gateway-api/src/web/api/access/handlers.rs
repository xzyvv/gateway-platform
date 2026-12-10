//! 访问控制域 handler：限流规则 / 访问日志 / 计划任务
//!
//! 数据全部落 SQLite（`default_version_db`），写操作记审计日志。

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;

use gateway_core::config::{RateRule, ScheduledTask, TaskType};

use crate::web::error::ApiError;
use crate::web::error_codes as codes;
use crate::web::types::{ApiResponse, AppState};

// ============================================================================
// 限流规则
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateRuleReq {
    pub name: String,
    pub path: String,
    pub method: String,
    pub limit_per_minute: u32,
    pub limit_per_hour: u32,
    #[serde(default)]
    pub burst: u32,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

/// 规则路径是否会覆盖 `/api/access/*` 管理入口（防自锁）。
///
/// 匹配语义与中间件 `rule_matches` 一致：无 `*` 为精确路径，`*` 结尾为前缀匹配。
/// 若允许规则覆盖限流/密钥/任务管理接口，误配后管理员将无法进入面板解除限制。
fn covers_access_admin(path: &str) -> bool {
    const ADMIN_PREFIX: &str = "/api/access/";
    match path.strip_suffix('*') {
        Some(prefix) => ADMIN_PREFIX.starts_with(prefix),
        None => path == "/api/access" || path.starts_with(ADMIN_PREFIX),
    }
}

/// 校验限流规则入参，归一化 method 为大写
fn validate_rule(req: &RateRuleReq) -> Result<String, ApiError> {
    if req.name.trim().is_empty() || req.name.len() > 64 {
        return Err(ApiError::bad_request("规则名称不能为空且不超过 64 字符"));
    }
    if !req.path.starts_with('/') || req.path.len() > 256 {
        return Err(ApiError::bad_request("路径必须以 / 开头且不超过 256 字符"));
    }
    if covers_access_admin(&req.path) {
        return Err(ApiError::bad_request(
            "限流规则不能覆盖 /api/access/*（限流/任务管理入口），否则误配后无法进入面板解除",
        ));
    }
    let method = req.method.to_uppercase();
    match method.as_str() {
        "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "*" => {}
        _ => {
            return Err(ApiError::bad_request(
                "方法必须是 GET/POST/PUT/DELETE/PATCH/*",
            ))
        }
    }
    if req.limit_per_minute == 0 || req.limit_per_hour == 0 {
        return Err(ApiError::bad_request("每分钟/每小时限额必须 >= 1"));
    }
    if req.limit_per_minute > 1_000_000 || req.limit_per_hour > 100_000_000 {
        return Err(ApiError::bad_request("限额超出合理范围"));
    }
    Ok(method)
}

impl RateRuleReq {
    fn into_rule(self, method: String) -> RateRule {
        RateRule {
            id: String::new(),
            name: self.name.trim().to_string(),
            path: self.path.trim().to_string(),
            method,
            limit_per_minute: self.limit_per_minute,
            limit_per_hour: self.limit_per_hour,
            burst: self.burst,
            enabled: self.enabled,
            created_at: 0,
            updated_at: 0,
        }
    }
}

pub async fn list_rate_rules(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<Vec<RateRule>>>, ApiError> {
    // ROI-70：限流规则 store 是同步 SQLite（长驻连接 + parking_lot 互斥 + WAL
    // busy_timeout=5000），库被锁或慢盘时最长可阻塞 5s；直接在 async handler 里
    // 执行会占住 tokio worker，叠加管理台轮询会拖慢同 worker 上的采集与上行。
    // 放 to spawn_blocking，把阻塞隔离到专用线程池（口径同 audit 域）。
    let store = state.platform.rate_rules.clone();
    let rules = tokio::task::spawn_blocking(move || store.list_rules())
        .await
        .map_err(|e| ApiError::internal(format!("rate rules list join failed: {}", e)))??;
    Ok(Json(ApiResponse::ok(rules)))
}

pub async fn create_rate_rule(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RateRuleReq>,
) -> Result<Json<ApiResponse<RateRule>>, ApiError> {
    let method = validate_rule(&req)?;
    let new_rule = req.into_rule(method);
    // ROI-70：同步 store 写入放阻塞线程池（原因同 list_rate_rules）。
    let store = state.platform.rate_rules.clone();
    let rule = tokio::task::spawn_blocking(move || store.create_rule(new_rule))
        .await
        .map_err(|e| ApiError::internal(format!("rate rule create join failed: {}", e)))??;
    state.platform.audit.log(
        "rate_rule.create",
        &format!("rate_rule:{}", rule.id),
        &format!(
            "{} {} {} per-min={}",
            rule.name, rule.method, rule.path, rule.limit_per_minute
        ),
        "web",
    );
    Ok(Json(ApiResponse::ok(rule)))
}

pub async fn update_rate_rule(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<RateRuleReq>,
) -> Result<Json<ApiResponse<RateRule>>, ApiError> {
    let method = validate_rule(&req)?;
    let new_rule = req.into_rule(method);
    // ROI-70：同步 store 写入放阻塞线程池（原因同 list_rate_rules）。
    let store = state.platform.rate_rules.clone();
    let id_for_store = id.clone();
    let updated = tokio::task::spawn_blocking(move || store.update_rule(&id_for_store, &new_rule))
        .await
        .map_err(|e| ApiError::internal(format!("rate rule update join failed: {}", e)))??
        .ok_or_else(|| ApiError::not_found(format!("规则 {} 不存在", id)))?;
    state.platform.audit.log(
        "rate_rule.update",
        &format!("rate_rule:{}", id),
        &format!("{} {}", updated.method, updated.path),
        "web",
    );
    Ok(Json(ApiResponse::ok(updated)))
}

pub async fn delete_rate_rule(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<bool>>, ApiError> {
    // ROI-70：同步 store 写入放阻塞线程池（原因同 list_rate_rules）。
    let store = state.platform.rate_rules.clone();
    let id_for_store = id.clone();
    let deleted = tokio::task::spawn_blocking(move || store.delete_rule(&id_for_store))
        .await
        .map_err(|e| ApiError::internal(format!("rate rule delete join failed: {}", e)))??;
    if !deleted {
        return Err(ApiError::not_found(format!("规则 {} 不存在", id)));
    }
    state
        .platform
        .audit
        .log("rate_rule.delete", &format!("rate_rule:{}", id), "", "web");
    Ok(Json(ApiResponse::ok(true)))
}

pub async fn rate_stats(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<gateway_core::config::RateLimitStats>>, ApiError> {
    // ROI-70：统计查询要聚合访问日志表，同步 SQLite 放阻塞线程池。
    let store = state.platform.rate_rules.clone();
    let stats = tokio::task::spawn_blocking(move || store.stats())
        .await
        .map_err(|e| ApiError::internal(format!("rate stats join failed: {}", e)))??;
    Ok(Json(ApiResponse::ok(stats)))
}

#[derive(Debug, Deserialize)]
pub struct LogsQuery {
    #[serde(default = "default_log_limit")]
    pub limit: usize,
}

fn default_log_limit() -> usize {
    100
}

pub async fn rate_logs(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LogsQuery>,
) -> Result<Json<ApiResponse<Vec<gateway_core::config::ApiAccessLog>>>, ApiError> {
    let limit = q.limit.clamp(1, 500);
    // ROI-70：访问日志读取是同步 SQLite 查询，放阻塞线程池。
    let store = state.platform.rate_rules.clone();
    let logs = tokio::task::spawn_blocking(move || store.recent_access_logs(limit))
        .await
        .map_err(|e| ApiError::internal(format!("rate logs join failed: {}", e)))??;
    Ok(Json(ApiResponse::ok(logs)))
}

// ============================================================================
// 计划任务
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedTaskReq {
    pub name: String,
    #[serde(rename = "type")]
    pub task_type: String,
    #[serde(default)]
    pub target: Option<String>,
    pub cron: String,
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// 校验任务入参并计算下次执行时间（enabled 时）
fn validate_task(req: &SchedTaskReq) -> Result<(TaskType, Option<i64>), ApiError> {
    if req.name.trim().is_empty() || req.name.len() > 64 {
        return Err(ApiError::bad_request("任务名称不能为空且不超过 64 字符"));
    }
    let task_type = TaskType::parse(req.task_type.trim())
        .ok_or_else(|| ApiError::bad_request(format!("未知任务类型: {}", req.task_type)))?;
    match task_type {
        TaskType::ReadPoint | TaskType::ReadDevice
            if req
                .target
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty() =>
        {
            return Err(ApiError::bad_request("读取类任务必须填写目标 ID"));
        }
        _ => {}
    }
    let schedule = gateway_core::shared::cron::parse(req.cron.trim())
        .ok_or_else(|| ApiError::bad_request(format!("cron 表达式无效: {}", req.cron)))?;
    let now_secs = chrono::Utc::now().timestamp();
    let next = schedule.next_after(now_secs);
    Ok((task_type, next))
}

pub async fn list_sched_tasks(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ApiResponse<Vec<ScheduledTask>>>, ApiError> {
    // ROI-70：计划任务 store 同样是同步 SQLite（与限流规则同库同连接口径），
    // 查询放阻塞线程池，避免占住 tokio worker。
    let store = state.platform.sched_tasks.clone();
    let tasks = tokio::task::spawn_blocking(move || store.list())
        .await
        .map_err(|e| ApiError::internal(format!("sched tasks list join failed: {}", e)))??;
    Ok(Json(ApiResponse::ok(tasks)))
}

pub async fn create_sched_task(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SchedTaskReq>,
) -> Result<Json<ApiResponse<ScheduledTask>>, ApiError> {
    let (task_type, next) = validate_task(&req)?;
    let enabled = req.enabled.unwrap_or(true);
    let new_task = ScheduledTask {
        id: String::new(),
        name: req.name.trim().to_string(),
        task_type,
        target: req.target.map(|t| t.trim().to_string()),
        cron: req.cron.trim().to_string(),
        enabled,
        last_run_at: None,
        // 停用的任务不排程
        next_run_at: if enabled { next } else { None },
        run_count: 0,
        last_status: None,
        last_error: None,
        created_at: 0,
    };
    // ROI-70：同步 store 写入放阻塞线程池（原因同 list_sched_tasks）。
    let store = state.platform.sched_tasks.clone();
    let task = tokio::task::spawn_blocking(move || store.create(new_task))
        .await
        .map_err(|e| ApiError::internal(format!("sched task create join failed: {}", e)))??;
    state.platform.audit.log(
        "sched_task.create",
        &format!("sched_task:{}", task.id),
        &format!("{} {} {}", task.name, task.task_type.as_str(), task.cron),
        "web",
    );
    Ok(Json(ApiResponse::ok(task)))
}

pub async fn update_sched_task(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<SchedTaskReq>,
) -> Result<Json<ApiResponse<ScheduledTask>>, ApiError> {
    // ROI-70：回查与写入都是同步 SQLite，各放一次阻塞线程池。
    let store = state.platform.sched_tasks.clone();
    let id_for_get = id.clone();
    let existing = tokio::task::spawn_blocking(move || store.get(&id_for_get))
        .await
        .map_err(|e| ApiError::internal(format!("sched task get join failed: {}", e)))??
        .ok_or_else(|| ApiError::not_found(format!("任务 {} 不存在", id)))?;
    let (task_type, next) = validate_task(&req)?;
    let enabled = req.enabled.unwrap_or(existing.enabled);
    let name = req.name.trim().to_string();
    let target = req.target.as_deref().map(str::trim).map(str::to_string);
    let cron = req.cron.trim().to_string();
    let store = state.platform.sched_tasks.clone();
    let id_for_update = id.clone();
    let updated = tokio::task::spawn_blocking(move || {
        store.update(
            &id_for_update,
            &name,
            task_type,
            target.as_deref(),
            &cron,
            enabled,
            if enabled { next } else { None },
        )
    })
    .await
    .map_err(|e| ApiError::internal(format!("sched task update join failed: {}", e)))??
    .ok_or_else(|| ApiError::not_found(format!("任务 {} 不存在", id)))?;
    state.platform.audit.log(
        "sched_task.update",
        &format!("sched_task:{}", id),
        &format!("enabled={}", updated.enabled),
        "web",
    );
    Ok(Json(ApiResponse::ok(updated)))
}

pub async fn delete_sched_task(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<bool>>, ApiError> {
    // ROI-70：同步 store 写入放阻塞线程池（原因同 list_sched_tasks）。
    let store = state.platform.sched_tasks.clone();
    let id_for_store = id.clone();
    let deleted = tokio::task::spawn_blocking(move || store.delete(&id_for_store))
        .await
        .map_err(|e| ApiError::internal(format!("sched task delete join failed: {}", e)))??;
    if !deleted {
        return Err(ApiError::not_found(format!("任务 {} 不存在", id)));
    }
    state.platform.audit.log(
        "sched_task.delete",
        &format!("sched_task:{}", id),
        "",
        "web",
    );
    Ok(Json(ApiResponse::ok(true)))
}

/// 立即执行一次任务（同步等待结果），执行结果同样回写任务记录。
pub async fn run_sched_task_now(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    // ROI-70：回查任务是同步 SQLite 查询，放阻塞线程池。
    let store = state.platform.sched_tasks.clone();
    let id_for_store = id.clone();
    let task = tokio::task::spawn_blocking(move || store.get(&id_for_store))
        .await
        .map_err(|e| ApiError::internal(format!("sched task get join failed: {}", e)))??
        .ok_or_else(|| ApiError::not_found(format!("任务 {} 不存在", id)))?;
    let result = super::executor::execute_and_record(&state, &task).await;
    state.platform.audit.log(
        "sched_task.run_now",
        &format!("sched_task:{}", id),
        &result.message,
        "web",
    );
    // ROI-67：执行失败必须返回错误码，不能再 200 + code 0 —— 只按 `code` 判定的
    // 客户端与监控会把失败记成成功，失败原因只在 `data.status` 里才看得到。
    // 任务记录（run_count / last_status）与审计已在上面回写，不受本改动影响。
    if !result.ok {
        return Err(ApiError::with_code(codes::INTERNAL, result.message));
    }
    Ok(Json(ApiResponse::ok(serde_json::json!({
        "status": "success",
        "error": serde_json::Value::Null,
    }))))
}

#[cfg(test)]
mod tests {
    use super::covers_access_admin;

    #[test]
    fn refuses_rules_covering_access_admin() {
        // 精确命中、前缀通配、更大范围的通配都应被拒（否则可自锁面板）
        assert!(covers_access_admin("/api/access"));
        assert!(covers_access_admin("/api/access/rate-rules"));
        assert!(covers_access_admin("/api/access*"));
        assert!(covers_access_admin("/api/*"));
        assert!(covers_access_admin("/api*"));
        assert!(covers_access_admin("/*"));
    }

    #[test]
    fn allows_rules_outside_access_admin() {
        assert!(!covers_access_admin("/api/points"));
        assert!(!covers_access_admin("/api/points*"));
        assert!(!covers_access_admin("/api/devices/*"));
        assert!(!covers_access_admin("/api/poin*"));
        assert!(!covers_access_admin("/api/access-log"));
        assert!(!covers_access_admin("/api/access-log*"));
        assert!(!covers_access_admin("/health"));
    }
}
