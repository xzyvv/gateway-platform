//! 配置热重载 / 校验 handler（从原 handlers.rs 拆分）
//!
//! 路由：
//! - POST /api/config/reload   -> reload_config
//! - POST /api/config/validate -> validate_config_report
//!
//! D-01：原 `GET /api/config/export` 与 `GET /api/config` 载荷逐字节等价，
//! 仅多 `include_secrets` 分支，已合并进 `GET /api/config`（见 system handlers）。

use super::*;
// ===== 配置热重载 =====

/// POST /api/config/reload — 触发热重载（重新加载磁盘配置 + 增量应用）
pub async fn reload_config(
    State(state): State<Arc<AppState>>,
    Json(_payload): Json<ReloadRequest>,
) -> Result<Json<ApiResponse<serde_json::Value>>, ApiError> {
    // D2: 串行化「读→改→写」
    let _guard = state.config.config_reload_lock.lock().await;
    let old = state.config.load_full();
    // 从磁盘重新加载最新内容（避免内存与文件不一致）。
    // 使用 Q18 新增的 reload() 而非 load()：文件缺失时返回错误，
    // 而非静默生成默认配置——对显式 reload 端点更合理。
    // P1-5：读盘 + JSON 解析是同步磁盘 IO，放阻塞线程池避免占住 tokio worker。
    let loader = state.config.config_loader.clone();
    let new = tokio::task::spawn_blocking(move || loader.reload())
        .await
        .map_err(|e| ApiError::internal(format!("reload config task failed: {}", e)))?
        .map_err(|e| ApiError::internal(format!("reload failed: {}", e)))?;
    let (outcome, _effective) =
        crate::web::config_apply::persist_then_apply_disk_reload(&state, &old, &new).await?;
    let mut resp = serde_json::json!({ "status": "ok" });
    outcome.apply_to(&mut resp);
    Ok(Json(ApiResponse::ok(resp)))
}

/// 校验请求体：使用 `{ "config": ... }` 信封。
///
/// 旧前端附带的 `templates` 字段会被 serde 自动忽略（不启用 deny_unknown_fields）；
/// 模板存在性一律以服务端 `TemplateManager` 的真实模板清单为准，避免旧前端/
/// 手工请求漏传或传错清单导致体检误报/漏报。
#[derive(Debug, serde::Deserialize)]
pub struct ConfigValidateRequest {
    pub config: GatewayConfig,
}

/// 校验前把 GET 脱敏占位（`"********"`）按当前生效配置还原为真实凭据。
///
/// 与保存路径 [`crate::web::config_apply::restore_redacted_secrets`] 同口径：
/// 否则前端把 `GET /api/config` 的脱敏配置原样送检时，启用中的 Webhook 自定义
/// header / Basic token 占位串会被严格校验误判为非法，导致「未改动任何凭据却
/// 无法通过预检」（NTP 保存 / 导入 / 整包保存兜底都会被拦）。
fn prepare_validate_config(old: &GatewayConfig, cfg: &mut GatewayConfig) {
    crate::web::config_apply::restore_redacted_secrets(old, cfg);
}

/// POST /api/config/validate — 只校验不落盘。
///
/// 校验规则全部来自 `GatewayConfig::validate_report_with`（单一来源），
/// 前端不再维护独立的规则副本；返回 `issues` 带 level/code/field/message，
/// 前端据 code 映射中文类别与修复建议、据 field 前缀推导配置页签实现「定位」。
pub async fn validate_config_report(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<ConfigValidateRequest>,
) -> Json<ApiResponse<serde_json::Value>> {
    // 体检报告与保存路径同口径：保存时 `config_apply` 会用 `validate_expanded_points`
    // 拦截跨源点位撞名 / 模板点位周期与 snapshot 聚合窗口，报告若不先展开模板库
    // 会出现「体检满分、保存被拒」。模板库展开失败（模板缺失/协议不一致等）时
    // 仍提示模板存在性问题，并把展开失败原因作为 error 返回，避免体检静默满分。
    let mut expand_error: Option<String> = None;
    // 与保存路径同口径：先按当前生效配置还原脱敏占位，再应用生效北向目标映射
    // （mqtt/webhook 节）并体检；否则启用中的 Webhook header / Basic token 占位
    // 会被校验误判为非法，导致 GET 配置原样预检失败。
    let mut cfg = payload.config;
    let old = state.config.load_full();
    prepare_validate_config(&old, &mut cfg);
    if cfg.north_targets.iter().any(|t| t.on) {
        gateway_core::config::apply_effective_north_targets(&mut cfg);
    }
    let expanded = cfg
        .devices
        .as_deref()
        .filter(|d| !d.is_empty())
        .and_then(
            |devices| match state.config.templates.expand_devices(devices) {
                Ok(points) => Some(points),
                Err(e) => {
                    expand_error = Some(e.to_string());
                    None
                }
            },
        )
        .unwrap_or_default();
    let template_names: Vec<String> = state
        .config
        .templates
        .list()
        .into_iter()
        .map(|t| t.name)
        .collect();
    let mut issues = cfg.validate_report_with_expanded(&template_names, &expanded);
    if let Some(msg) = expand_error {
        issues.push(gateway_core::config::ConfigValidationIssue {
            level: "error",
            code: "template_expand_failed",
            field: "devices".to_string(),
            message: format!("设备模板展开失败：{msg}"),
        });
    }
    let errors = issues.iter().filter(|i| i.level == "error").count();
    let warnings = issues.iter().filter(|i| i.level == "warning").count();
    let infos = issues.iter().filter(|i| i.level == "info").count();
    Json(ApiResponse::ok(serde_json::json!({
        "valid": errors == 0,
        "errors": errors,
        "warnings": warnings,
        "infos": infos,
        "issues": issues,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gateway_core::config::{validate_north_targets, GatewayConfig, NorthTargetConfig};

    /// 回归：GET /api/config 把启用目标的 /Webhook/header 与 Basic token 脱敏为
    /// `"********"`，原样 POST /api/config/validate 必须先还原再校验，不能误报非法。
    #[test]
    fn validate_restores_redacted_north_secrets_before_checks() {
        let mut old = GatewayConfig::default();
        old.north_targets.push(NorthTargetConfig {
            name: "wh".into(),
            proto: "Webhook".into(),
            host: "10.0.0.5".into(),
            port: "8080".into(),
            on: true,
            state: String::new(),
            opts: serde_json::json!({
                "Webhook": {
                    "path": "/hook",
                    "auth": "Basic",
                    "token": "user:pass",
                    "header": "X-Src: gw",
                    "tls": "HTTP（不加密）"
                }
            }),
            send: serde_json::json!({"timeout": "5000", "retry": "2"}),
            rules: Vec::new(),
        });
        let mut incoming = old.clone();
        for t in &mut incoming.north_targets {
            crate::web::config_apply::redact_north_opts_secrets(&mut t.opts);
        }
        assert_eq!(
            incoming.north_targets[0]
                .opts
                .pointer("/Webhook/header")
                .and_then(|v| v.as_str()),
            Some(crate::web::config_apply::REDACTED_SECRET)
        );
        assert!(
            !validate_north_targets(&incoming.north_targets).is_empty(),
            "未还原的脱敏占位应被严格校验拒绝（证明本用例覆盖到真实缺陷）"
        );
        prepare_validate_config(&old, &mut incoming);
        assert!(
            validate_north_targets(&incoming.north_targets).is_empty(),
            "还原旧凭据后应通过校验"
        );
        assert_eq!(
            incoming.north_targets[0]
                .opts
                .pointer("/Webhook/header")
                .and_then(|v| v.as_str()),
            Some("X-Src: gw")
        );
        assert_eq!(
            incoming.north_targets[0]
                .opts
                .pointer("/Webhook/token")
                .and_then(|v| v.as_str()),
            Some("user:pass")
        );
    }
}
