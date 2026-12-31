//! 系统配置安全子集写接口（`POST /api/system/settings`）
//!
//! 面向「系统配置」页的实时模式：仅暴露可安全在线调整的子集（日志级别、历史保留
//! 策略、队列容量、NTP、Web 站点配置），**不触碰 OS 网络 / 串口 / 监听地址**。
//! 所有写入统一走 [`ConfigWrite`] 事务（校验 → 落盘 → 热重载 → 审计），
//! 与 `POST /api/config` 共用同一持久化与热更语义。
//!
//! 安全边界：`web.allow_anon_read` 属于系统级凭据/安全开关，沿用整包保存的主 token
//! 门禁（[`ensure_system_secrets_allowed`]），非主 token 请求会被拒绝。

use super::*;
use crate::web::config_apply::ConfigWrite;
use gateway_core::config::{
    LoggingConfig, NtpConfig, QueueConfig, WebConfig, MAX_RETENTION_DAYS, MIN_RETENTION_DAYS,
    VALID_LOG_LEVELS,
};

/// `POST /api/system/settings` 请求体：只提交需要修改的字段，其余保持原值。
#[derive(Debug, Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SystemSettingsPatch {
    /// 运行日志级别：trace / debug / info / warn / error
    #[serde(default)]
    pub log_level: Option<String>,
    /// 历史样本保留天数（1~3650，兼容旧客户端：同时设置原始与聚合保留天数）
    #[serde(default)]
    pub retention_days: Option<u32>,
    /// 原始历史表保留天数（1~3650）
    #[serde(default)]
    pub raw_retention_days: Option<u32>,
    /// 聚合历史表保留天数（1~3650）
    #[serde(default)]
    pub aggregated_retention_days: Option<u32>,
    /// 队列表行数硬上限（需重启后完全生效）
    #[serde(default)]
    pub queue_max_rows: Option<usize>,
    /// 聚合表行数上限（200,000~20,000,000，在线生效）
    #[serde(default)]
    pub queue_max_aggregated_rows: Option<usize>,
    /// NTP 服务器主机名 / IP
    #[serde(default)]
    pub ntp_server: Option<String>,
    /// NTP 校时周期（秒）
    #[serde(default)]
    pub ntp_sync_interval: Option<u64>,
    /// 是否允许匿名只读（需主 token）
    #[serde(default)]
    pub allow_anon_read: Option<bool>,
    /// 实时 WS 广播缓冲容量（需重启生效）
    #[serde(default)]
    pub realtime_buffer: Option<usize>,
    /// 实时 WS 并发连接上限（在线生效）
    #[serde(default)]
    pub realtime_max_subscribers: Option<usize>,
}

/// 校验 NTP 服务器文本：非空、不含空白 / 控制字符、长度有限。
fn validate_ntp_server(server: &str) -> Result<String, ApiError> {
    let trimmed = server.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("ntp_server 不能为空"));
    }
    if trimmed.len() > 253 || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(ApiError::bad_request(
            "ntp_server 必须是合法的主机名或 IP（不含空白，长度不超过 253）",
        ));
    }
    Ok(trimmed.to_string())
}

/// 当前安全配置子集摘要（供前端回填与校验）。
fn settings_summary(cfg: &GatewayConfig) -> serde_json::Value {
    let ntp = cfg.ntp.clone().unwrap_or_default();
    let web = cfg.web.clone().unwrap_or_default();
    serde_json::json!({
        "log_level": cfg.logging.level,
        "retention_days": cfg.queue.effective_raw_retention_days(),
        "raw_retention_days": cfg.queue.effective_raw_retention_days(),
        "aggregated_retention_days": cfg.queue.effective_aggregated_retention_days(),
        "queue_max_rows": cfg.queue.max_rows,
        "queue_max_aggregated_rows": cfg.queue.max_aggregated_rows,
        "ntp_server": ntp.server,
        "ntp_sync_interval": ntp.sync_interval,
        "allow_anon_read": web.allow_anon_read,
        "realtime_buffer": web.realtime_buffer,
        "realtime_max_subscribers": web.realtime_max_subscribers,
    })
}

pub(crate) async fn update_system_settings(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(patch): Json<SystemSettingsPatch>,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    let mut tx = ConfigWrite::begin(&state).await;
    let mut updated: Vec<&'static str> = Vec::new();

    // 先做纯参数校验，避免部分校验失败时留下半修改副本（副本本身不会落盘，但错误更清晰）
    let normalized_log = match patch.log_level.as_deref() {
        Some(raw) => {
            let lv = raw.trim().to_ascii_lowercase();
            if !VALID_LOG_LEVELS.contains(&lv.as_str()) {
                return Err(ApiError::bad_request(format!(
                    "log_level 必须是 {} 之一",
                    VALID_LOG_LEVELS.join(" / ")
                )));
            }
            Some(lv)
        }
        None => None,
    };
    for (field, value) in [
        ("retention_days", patch.retention_days),
        ("raw_retention_days", patch.raw_retention_days),
        ("aggregated_retention_days", patch.aggregated_retention_days),
    ] {
        if let Some(days) = value {
            if !(MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(&days) {
                return Err(ApiError::bad_request(format!(
                    "{field} 必须在 {MIN_RETENTION_DAYS} ~ {MAX_RETENTION_DAYS} 之间"
                )));
            }
        }
    }
    if let Some(rows) = patch.queue_max_aggregated_rows {
        let errs = gateway_core::config::max_aggregated_rows_errors(rows as i64);
        if let Some(msg) = errs.first() {
            return Err(ApiError::bad_request(msg.clone()));
        }
    }
    if let Some(secs) = patch.ntp_sync_interval {
        if !(5..=86_400).contains(&secs) {
            return Err(ApiError::bad_request(
                "ntp_sync_interval 必须在 5 ~ 86400 秒之间",
            ));
        }
    }
    let ntp_server = match patch.ntp_server.as_deref() {
        Some(s) => Some(validate_ntp_server(s)?),
        None => None,
    };
    if let Some(buf) = patch.realtime_buffer {
        if !(64..=1_048_576).contains(&buf) {
            return Err(ApiError::bad_request(
                "realtime_buffer 必须在 64 ~ 1048576 之间",
            ));
        }
    }

    {
        let cfg = tx.new_cfg();
        if let Some(lv) = normalized_log {
            if cfg.logging.level != lv {
                cfg.logging = LoggingConfig { level: lv };
                updated.push("log_level");
            }
        }
        if patch.retention_days.is_some()
            || patch.raw_retention_days.is_some()
            || patch.aggregated_retention_days.is_some()
        {
            let cur_raw = cfg.queue.effective_raw_retention_days();
            let cur_agg = cfg.queue.effective_aggregated_retention_days();
            let next_raw = patch
                .raw_retention_days
                .or(patch.retention_days)
                .unwrap_or(cur_raw);
            let next_agg = patch
                .aggregated_retention_days
                .or(patch.retention_days)
                .unwrap_or(cur_agg);
            if next_raw != cur_raw {
                updated.push("raw_retention_days");
            }
            if next_agg != cur_agg {
                updated.push("aggregated_retention_days");
            }
            if next_raw != cur_raw || next_agg != cur_agg {
                cfg.queue.raw_retention_days = Some(next_raw);
                cfg.queue.aggregated_retention_days = Some(next_agg);
                cfg.queue.retention_days = None;
            }
        }
        if let Some(max_rows) = patch.queue_max_rows {
            if cfg.queue.max_rows != max_rows {
                cfg.queue = QueueConfig {
                    max_rows,
                    ..cfg.queue.clone()
                };
                updated.push("queue_max_rows");
            }
        }
        if let Some(max_agg_rows) = patch.queue_max_aggregated_rows {
            if cfg.queue.max_aggregated_rows != max_agg_rows {
                cfg.queue.max_aggregated_rows = max_agg_rows;
                updated.push("queue_max_aggregated_rows");
            }
        }
        if let Some(server) = ntp_server {
            let ntp = cfg.ntp.get_or_insert_with(NtpConfig::default);
            if ntp.server != server {
                ntp.server = server;
                updated.push("ntp_server");
            }
        }
        if let Some(secs) = patch.ntp_sync_interval {
            let ntp = cfg.ntp.get_or_insert_with(NtpConfig::default);
            if ntp.sync_interval != secs {
                ntp.sync_interval = secs;
                updated.push("ntp_sync_interval");
            }
        }
        let web_touched = patch.allow_anon_read.is_some()
            || patch.realtime_buffer.is_some()
            || patch.realtime_max_subscribers.is_some();
        if web_touched {
            let web = cfg.web.get_or_insert_with(WebConfig::default);
            if let Some(allow) = patch.allow_anon_read {
                if web.allow_anon_read != allow {
                    web.allow_anon_read = allow;
                    updated.push("allow_anon_read");
                }
            }
            if let Some(buf) = patch.realtime_buffer {
                if web.realtime_buffer != buf {
                    web.realtime_buffer = buf;
                    updated.push("realtime_buffer");
                }
            }
            if let Some(max_subs) = patch.realtime_max_subscribers {
                if web.realtime_max_subscribers != max_subs {
                    web.realtime_max_subscribers = max_subs;
                    updated.push("realtime_max_subscribers");
                }
            }
        }
    }

    if updated.is_empty() {
        let cfg = state.config.load_full();
        return Ok(Json(ApiResponse::ok(serde_json::json!({
            "status": "noop",
            "updated": [],
            "settings": settings_summary(&cfg),
        }))));
    }

    // 提权门禁：修改 allow_anon_read 等安全开关必须持主 token
    let old_snapshot = state.config.load_full();
    crate::web::config_apply::ensure_system_secrets_allowed(
        &state,
        &headers,
        &old_snapshot,
        tx.new_cfg(),
    )?;

    let mut outcome = tx.commit(&state).await?;
    // 保留天数在 config_apply 中已注入存储层；队列上限/实时缓冲若需重启则如实告知
    if outcome.scope.restart_required.contains(&"web") && updated.contains(&"realtime_buffer") {
        outcome.notes.push(
            "web.realtime_buffer 已写入配置，需重启网关后完全生效（realtime_max_subscribers 已在线生效）"
                .to_string(),
        );
    }
    if outcome.scope.restart_required.contains(&"queue") && updated.contains(&"queue_max_rows") {
        outcome
            .notes
            .push("queue.max_rows 已写入配置，存储层淘汰线需重启网关后生效".to_string());
    }
    if updated.contains(&"queue_max_aggregated_rows") {
        outcome.notes.push(
            "queue.max_aggregated_rows 已写入配置并在线生效（下一次维护按新上限裁剪聚合历史）"
                .to_string(),
        );
    }
    let fresh = state.config.load_full();
    let mut resp = serde_json::json!({
        "status": "ok",
        "updated": updated,
        "settings": settings_summary(&fresh),
    });
    outcome.apply_to(&mut resp);
    Ok(Json(ApiResponse::ok(resp)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ntp_server_validation_rejects_blank_and_whitespace() {
        assert!(validate_ntp_server("ntp.aliyun.com").is_ok());
        assert!(validate_ntp_server("  ").is_err());
        assert!(validate_ntp_server("a b").is_err());
        assert!(validate_ntp_server("a\nb").is_err());
        assert!(validate_ntp_server(&"a".repeat(254)).is_err());
    }

    #[test]
    fn settings_summary_exposes_safe_subset_only() {
        let mut cfg = GatewayConfig::default();
        cfg.logging.level = "debug".into();
        cfg.queue.raw_retention_days = Some(2);
        cfg.queue.aggregated_retention_days = Some(7);
        let v = settings_summary(&cfg);
        assert_eq!(v["log_level"], "debug");
        assert_eq!(v["raw_retention_days"], 2);
        assert_eq!(v["aggregated_retention_days"], 7);
        assert_eq!(v["retention_days"], 2);
        // 绝不包含凭据类字段
        assert!(v.get("api_token").is_none());
        assert!(v.get("password_hash").is_none());
    }
}
