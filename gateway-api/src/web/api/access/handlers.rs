//! 访问控制域 handler：限流规则 / 访问日志 / 计划任务
//!
//! 数据全部落 SQLite（`default_version_db`），写操作记审计日志。

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;

use gateway_core::config::RateRule;

use crate::web::error::ApiError;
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
        // P0-3：通配前缀必须与 /api/access/ 有交集即拒绝。
        // 旧实现只判断 ADMIN_PREFIX.starts_with(prefix)，`/api/access/rate*`
        // （prefix 比 ADMIN_PREFIX 更长）会漏过，却能匹配限流/日志全部管理端点。
        Some(prefix) => ADMIN_PREFIX.starts_with(prefix) || prefix.starts_with(ADMIN_PREFIX),
        None => path == "/api/access" || path.starts_with(ADMIN_PREFIX),
    }
}

/// 校验限流规则入参，归一化 method 为大写
fn validate_rule(req: &RateRuleReq) -> Result<String, ApiError> {
    if req.name.trim().is_empty() || req.name.len() > 64 {
        return Err(ApiError::bad_request("规则名称不能为空且不超过 64 字符"));
    }
    // A7：校验必须针对 trim 后的归一化路径（into_rule 入库时会 trim）。
    // 旧实现用原始 req.path 判防自锁，`"/api/access* "` 这类尾部带空白的输入
    // 能通过校验，落库变成 `/api/access*` 后限流全部管理入口，管理员无法进面板解除。
    let path = req.path.trim();
    if !path.starts_with('/') || path.len() > 256 {
        return Err(ApiError::bad_request("路径必须以 / 开头且不超过 256 字符"));
    }
    if covers_access_admin(path) {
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

#[cfg(test)]
mod tests {
    use super::{covers_access_admin, validate_rule, RateRuleReq};

    fn sample(path: &str) -> RateRuleReq {
        RateRuleReq {
            name: "测试规则".into(),
            path: path.into(),
            method: "GET".into(),
            limit_per_minute: 60,
            limit_per_hour: 1000,
            burst: 0,
            enabled: true,
        }
    }

    /// A7：校验必须基于 trim 后的路径，尾部空白不得绕过防自锁。
    #[test]
    fn refuses_access_admin_rule_with_surrounding_whitespace() {
        assert!(validate_rule(&sample("/api/access* ")).is_err());
        assert!(validate_rule(&sample("  /api/access/*")).is_err());
        assert!(validate_rule(&sample("/api/access/rate-rules ")).is_err());
        assert!(validate_rule(&sample("/api/access*")).is_err());
        // 普通管理接口路径不受影响
        match validate_rule(&sample(" /api/points ")) {
            Ok(method) => assert_eq!(method, "GET"),
            Err(_) => panic!("普通路径应通过"),
        }
    }

    #[test]
    fn refuses_rules_covering_access_admin() {
        // 精确命中、前缀通配、更大范围的通配都应被拒（否则可自锁面板）
        assert!(covers_access_admin("/api/access"));
        assert!(covers_access_admin("/api/access/rate-rules"));
        assert!(covers_access_admin("/api/access*"));
        assert!(covers_access_admin("/api/*"));
        assert!(covers_access_admin("/api*"));
        assert!(covers_access_admin("/*"));
        // P0-3：比 ADMIN_PREFIX 更长的前缀同样覆盖管理/日志端点
        assert!(covers_access_admin("/api/access/rate*"));
        assert!(covers_access_admin("/api/access/rate-rule*"));
        assert!(covers_access_admin("/api/access/rate-logs*"));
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
