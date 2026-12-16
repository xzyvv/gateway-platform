//! 上行测试发送 + 测试历史 handler

use super::*;
use crate::web::services::render_template;

/// clamp 历史查询 limit，防止前端传超大值拖垮 SQLite
pub(crate) fn clamp_history_limit(input: usize) -> usize {
    input.min(200)
}

pub async fn test_uplink(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TestUplinkRequest>,
) -> Resp {
    let vars = build_preview_vars(&req.vars);
    let rendered = match render_template(&req.template, &vars) {
        Ok(r) => r,
        Err(e) => {
            return ok(TestUplinkResponse {
                ok: false,
                rendered: String::new(),
                bytes: 0,
                publish: None,
                error: Some(format!("模板编译失败：{}", e)),
                history_id: None,
            });
        }
    };
    let bytes = rendered.len();

    if !req.send {
        return ok(TestUplinkResponse {
            ok: true,
            rendered,
            bytes,
            publish: None,
            error: None,
            history_id: None,
        });
    }

    // 取 `gateway.mqtt()` 的**实时**值：热重载可能替换/移除 MQTT 客户端，
    // `state.north.mqtt` 是启动期快照，重载后会指向已被替换的旧客户端
    // （重载为禁用时它还会误报「客户端可用」）。
    let mqtt = match state.north.gateway.mqtt() {
        Some(m) => m,
        None => {
            return ok(TestUplinkResponse {
                ok: false,
                rendered,
                bytes,
                publish: None,
                error: Some("MQTT 客户端未启动（mqtt.enabled=false）".into()),
                history_id: None,
            });
        }
    };

    // B8：实际发送的必须是上面按请求模板渲染出的同一份内容。
    // 旧实现走 publish_bypass_queue(&[dp])，内部重新 build_payload，用的是已保存的
    // payload_template（未保存则退回默认 JSON），与返回的 rendered 预览不一致。
    let started = std::time::Instant::now();
    let published = mqtt.publish_payload_bypass_queue(rendered.as_bytes()).await;
    let latency = started.elapsed().as_millis() as u64;

    let publish = PublishResult {
        topic: mqtt.config().topic.clone(),
        qos: mqtt.config().qos,
        delivered: published,
        latency_ms: latency,
    };

    let err_msg = if published {
        None
    } else {
        Some("发送失败（broker 不可达或断路器开启）".to_string())
    };

    // 持久化测试历史（便于前端 UplinkTester 翻查历史对比）。
    // P1-5：SQLite 同步写必须放阻塞线程池，避免慢盘/库锁占住 tokio worker。
    let vars_json = serde_json::to_string(&req.vars).unwrap_or_else(|_| "{}".into());
    let store = state.config.uplink_test_history.clone();
    let template_for_history = req.template.clone();
    let rendered_for_history = rendered.clone();
    let vars_json_for_history = vars_json.clone();
    let err_for_history = err_msg.clone();
    let history_id = match tokio::task::spawn_blocking(move || {
        store.save(gateway_core::config::NewUplinkTestHistory {
            template: &template_for_history,
            rendered: &rendered_for_history,
            vars_json: &vars_json_for_history,
            send: true,
            delivered: published,
            latency_ms: latency,
            error: err_for_history.as_deref(),
        })
    })
    .await
    {
        Ok(Ok(id)) => Some(id),
        Ok(Err(e)) => {
            tracing::warn!("failed to save uplink test history: {}", e);
            None
        }
        Err(e) => {
            tracing::warn!("failed to join uplink test history save task: {}", e);
            None
        }
    };

    state.platform.audit.log(
        "uplink.test",
        &mqtt.config().topic,
        &format!("delivered={}, {}ms", published, latency),
        "api",
    );

    ok(TestUplinkResponse {
        ok: published,
        rendered,
        bytes,
        publish: Some(publish),
        error: err_msg,
        history_id,
    })
}

pub async fn list_test_history(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ListHistoryQuery>,
) -> Resp {
    let limit = clamp_history_limit(q.limit);
    // P1-5：同步 SQLite 查询放阻塞线程池。
    let store = state.config.uplink_test_history.clone();
    match tokio::task::spawn_blocking(move || store.list_recent(limit)).await {
        Ok(Ok(items)) => ok(items),
        Ok(Err(e)) => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            50002,
            format!("查询测试历史失败：{}", e),
        ),
        Err(e) => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            50002,
            format!("查询测试历史失败（任务异常）：{}", e),
        ),
    }
}

pub async fn clear_test_history(State(state): State<Arc<AppState>>) -> Resp {
    // P1-5：同步 SQLite 删除放阻塞线程池。
    let store = state.config.uplink_test_history.clone();
    match tokio::task::spawn_blocking(move || store.clear()).await {
        Ok(Ok(_)) => {
            state.platform.audit.log(
                "uplink.test.history.clear",
                "all",
                "清空上行测试历史",
                "api",
            );
            ok(serde_json::json!({ "cleared": true }))
        }
        Ok(Err(e)) => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            50003,
            format!("清空测试历史失败：{}", e),
        ),
        Err(e) => err(
            StatusCode::INTERNAL_SERVER_ERROR,
            50003,
            format!("清空测试历史失败（任务异常）：{}", e),
        ),
    }
}
