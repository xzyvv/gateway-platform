//! 点位 API 处理函数

use std::collections::{BTreeMap, HashSet};

use crate::web::services::CollectorError;
use gateway_core::config::PointConfig;
use gateway_core::engine::priority::{
    acquire_direct_debug_slot, with_debug_read, DEBUG_READ_MAX_BUDGET,
};
use gateway_core::engine::write::{PointWriteResult, RejectReason, WriteContext, WriteRequest};

use super::*;

/// F5: 手动触发单个点位即时采集
pub async fn point_read_now(
    State(state): State<Arc<AppState>>,
    Path(point_id): Path<String>,
) -> Result<impl IntoResponse, ApiError> {
    let config = state.config.load_full();
    let point = config
        .points
        .iter()
        .find(|p| p.id == point_id)
        .cloned()
        // 模板展开点位不落 config.points：回退到展开结果查找，
        // 与采集循环实际读取的点位集合一致（否则模板点位「读取当前值」恒 404）
        .or_else(|| {
            crate::web::config_apply::expand_points(&state, &config)
                .into_iter()
                .find(|p| p.id == point_id)
        })
        .ok_or_else(|| ApiError::not_found(format!("point {} not found", point_id)))?;
    let bus_name = point.bus.clone();
    let collectors = state.south.scheduler.collectors();
    let collector = collectors
        .get(&bus_name)
        .ok_or_else(|| ApiError::not_found(format!("collector for bus {} not found", bus_name)))?;
    // 手动调试读（B7/B8）：低优先级、不重试、硬预算截止（≤15s）。
    // 作用域内总线事务自动降级到 Debug 通道并关闭重试，外层超时保证 HTTP 不长期挂起。
    let budget = collector.debug_read_budget_for(std::slice::from_ref(&point));
    let read_result = with_debug_read(budget, async {
        tokio::time::timeout(budget, async {
            // B7：直连协议走全局单飞闸门并先让出一拍，避免调试读并发压满直连连接。
            let _direct_gate = acquire_direct_debug_slot(collector.name()).await;
            collector.read(&point).await
        })
        .await
    })
    .await
    .unwrap_or(Err(CollectorError::Timeout(budget)));
    match read_result {
        Ok(dp) => Ok(Json(serde_json::json!({
            "status": "ok",
            "point_id": dp.point_id,
            "value": dp.value,
            "raw_value": dp.raw_value,
            "quality": dp.quality,
        }))),
        Err(e) => {
            let code = read_error_code(&e);
            Ok(Json(serde_json::json!({
                "status": "error",
                "point_id": point_id,
                "error": e.to_string(),
                "quality": e.to_quality(),
                // 保持既有 status/error/quality 字段兼容，同时补充统一错误语义，
                // 让前端/外部调用方不必靠 HTTP 200 + status 猜测错误分类与可重试性。
                "code": code,
                "retryable": crate::web::error_codes::retryable(code),
                "category": crate::web::error_codes::category(code),
            })))
        }
    }
}

/// 批量即时读取：`POST /api/point-tools/read`
///
/// 请求体 `{ "ids": ["p1", "p2"] }`；返回结果与 `ids` **等长且逐位对应**。
/// 与单点 `GET /api/points/:id/read` 同口径：真实发起现场采集，按总线分组调用
/// `Collector::read_batch` 一次批量读（Modbus 等协议可合并事务），避免写入后
/// 前端逐点串行读回占用多个总线时隙。
pub async fn points_read_batch(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PointsReadBatchReq>,
) -> Result<impl IntoResponse, ApiError> {
    if req.ids.is_empty() {
        return Err(ApiError::bad_request("ids must not be empty"));
    }
    let mut seen = HashSet::with_capacity(req.ids.len());
    for id in &req.ids {
        if !seen.insert(id.as_str()) {
            return Err(ApiError::bad_request(format!(
                "duplicate point id in read: {id}"
            )));
        }
    }

    let config = state.config.load_full();
    // 与单点读 / 写入同口径：覆盖显式点位与设备模板展开点位。
    let expanded = crate::web::config_apply::expand_points(&state, &config);
    let collectors = state.south.scheduler.collectors();
    let mut results: Vec<Option<serde_json::Value>> = vec![None; req.ids.len()];
    let mut by_bus: BTreeMap<String, Vec<(usize, PointConfig)>> = BTreeMap::new();
    // B8：整批手动调试读共用一个硬截止时间，避免跨多条总线时总耗时无限累加。
    let deadline = tokio::time::Instant::now() + DEBUG_READ_MAX_BUDGET;

    for (i, id) in req.ids.iter().enumerate() {
        match expanded.iter().find(|p| p.id == *id) {
            Some(p) => by_bus
                .entry(p.bus.clone())
                .or_default()
                .push((i, p.clone())),
            None => {
                let code = crate::web::error_codes::NOT_FOUND;
                results[i] = Some(serde_json::json!({
                    "point_id": id,
                    "status": "error",
                    "error": format!("point {id} not found"),
                    "quality": "bad",
                    "code": code,
                    "retryable": crate::web::error_codes::retryable(code),
                    "category": crate::web::error_codes::category(code),
                }));
            }
        }
    }

    for (bus, items) in by_bus {
        let Some(collector) = collectors.get(&bus).cloned() else {
            let code = crate::web::error_codes::BUS_MISSING;
            for (i, p) in items {
                results[i] = Some(serde_json::json!({
                    "point_id": p.id,
                    "status": "error",
                    "error": format!("collector for bus {bus} not found"),
                    "quality": "bad",
                    "code": code,
                    "retryable": crate::web::error_codes::retryable(code),
                    "category": crate::web::error_codes::category(code),
                }));
            }
            continue;
        };
        let points: Vec<PointConfig> = items.iter().map(|(_, p)| p.clone()).collect();
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            let e = CollectorError::Timeout(DEBUG_READ_MAX_BUDGET);
            for (i, p) in items {
                results[i] = Some(read_error_item(&p.id, &e));
            }
            continue;
        }
        let budget = collector.debug_read_budget_for(&points).min(remaining);
        match with_debug_read(budget, async {
            tokio::time::timeout(budget, async {
                // B7：直连协议走全局单飞闸门并先让出一拍，避免批量调试读并发压满连接。
                let _direct_gate = acquire_direct_debug_slot(collector.name()).await;
                collector.read_batch(&points).await
            })
            .await
        })
        .await
        {
            Ok(list) => {
                for (idx, (i, p)) in items.into_iter().enumerate() {
                    results[i] = Some(match list.get(idx) {
                        Some(Ok(dp)) => serde_json::json!({
                            "point_id": dp.point_id,
                            "status": "ok",
                            "value": dp.value,
                            "raw_value": dp.raw_value,
                            "quality": dp.quality,
                        }),
                        Some(Err(e)) => read_error_item(&p.id, e),
                        None => {
                            let code = crate::web::error_codes::INTERNAL;
                            serde_json::json!({
                                "point_id": p.id,
                                "status": "error",
                                "error": "collector read_batch returned fewer results than requested",
                                "quality": "bad",
                                "code": code,
                                "retryable": crate::web::error_codes::retryable(code),
                                "category": crate::web::error_codes::category(code),
                            })
                        }
                    });
                }
            }
            Err(_) => {
                let e = CollectorError::Timeout(budget);
                for (i, p) in items {
                    results[i] = Some(read_error_item(&p.id, &e));
                }
            }
        }
    }

    let results: Vec<serde_json::Value> = results
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            r.unwrap_or_else(|| {
                let code = crate::web::error_codes::INTERNAL;
                serde_json::json!({
                    "point_id": req.ids[i],
                    "status": "error",
                    "error": "internal error: read result missing for this point",
                    "quality": "bad",
                    "code": code,
                    "retryable": crate::web::error_codes::retryable(code),
                    "category": crate::web::error_codes::category(code),
                })
            })
        })
        .collect();
    let succeeded = results
        .iter()
        .filter(|r| r.get("status").and_then(|v| v.as_str()) == Some("ok"))
        .count();
    let total = results.len();
    Ok(Json(serde_json::json!({
        "total": total,
        "succeeded": succeeded,
        "failed": total - succeeded,
        "results": results,
    })))
}

fn read_error_item(point_id: &str, e: &CollectorError) -> serde_json::Value {
    let code = read_error_code(e);
    serde_json::json!({
        "point_id": point_id,
        "status": "error",
        "error": e.to_string(),
        "quality": e.to_quality(),
        "code": code,
        "retryable": crate::web::error_codes::retryable(code),
        "category": crate::web::error_codes::category(code),
    })
}

/// 手动读失败 → 统一业务码（仅用于错误元数据，HTTP 仍保持 200 + status=error
/// 兼容既有契约；映射与 `error_codes` 分类/重试语义对齐）。
fn read_error_code(e: &CollectorError) -> i32 {
    use crate::web::error_codes as codes;
    use crate::web::services::CollectorError as CE;
    match e {
        CE::Timeout(_) | CE::NoReply => codes::NO_REPLY,
        CE::BusBusy(_) => codes::BUS_BUSY,
        CE::BusClosed => codes::BUS_OFFLINE,
        CE::IoError(_) => codes::IO,
        CE::InvalidConfig(_) | CE::Unsupported(_) | CE::DeviceRejected(_) => codes::INVALID_PARAM,
        CE::WriteUncertain(_) => codes::WRITE_UNCERTAIN,
        // 帧非法 / CRC / BCD / Modbus 异常等协议解码类错误
        _ => codes::PROTOCOL,
    }
}

/// B2 统一写入口
///
/// 路由：`POST /api/point-tools/write`（鉴权与其它写路由一致，见 routes.rs）。
///
/// 请求体契约：`{ "writes": [ { "id": "<point_id>", "value": <f64> } ] }`
/// （`id` 亦可写作 `point_id`，两者等价）。`writes` 为空 → 400。
///
/// 语义（单/批分发由后端决定，前端只传数组）：
/// - **1 条** → 单写业务：走唯一的 `write_points_core`
///   （同一 writable 白名单、同一查点/collector 校验、同一 `point.write` 审计）；
///   点位不存在 → 404、白名单外 → 400、明确写失败 → 业务码 5101、结果未知 → 5102。
/// - **≥2 条** → 批写业务：按 `bus` 分组调用 `Collector::write_multi`，
///   逐条落审计；单条失败只体现在 `results` 对应位置，不影响其它条。
///
/// 成功响应统一为 `{ status, total, succeeded, failed, results }`，
/// `results` 与入参**等长且逐位对应**（status = ok | partial | error）。
///
/// 幂等：携带 `idempotency_key` 时，同 key 且请求指纹（有序 writes + operator）一致
/// 重放首次结果（并发同 key 单飞，只下发一次）；同 key 不同请求指纹返回 409（4010）。
pub async fn points_write_unified(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PointsWriteBatchReq>,
) -> Result<impl IntoResponse, ApiError> {
    let mode = if req.writes.len() == 1 {
        WriteMode::Single
    } else {
        WriteMode::Batch
    };

    // ROI-09：幂等键命中直接返回首次结果，不再重复下发。上游「超时后整批重试」
    // 不会把已经成功的点写第二遍（对累加/脉冲类点位是实质重复动作）。
    // 幂等键与请求指纹（有序 writes + operator）绑定：同 key 不同请求返回 409；
    // 并发同 key 请求由 store 单飞，只有一个真正下发，其余等待并回放首次结果。
    let idempotency_key = req
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty());
    let mut idempotency_guard = None;
    if let Some(key) = idempotency_key {
        let pairs: Vec<(&str, f64)> = req
            .writes
            .iter()
            .map(|w| (w.id.as_str(), w.value))
            .collect();
        let fingerprint =
            crate::web::write_idempotency::write_fingerprint(&pairs, req.operator.as_deref());
        match state
            .platform
            .write_idempotency
            .begin(key, &fingerprint)
            .await
        {
            crate::web::write_idempotency::BeginWrite::Replay(cached) => {
                return Ok((cached.status, Json(cached.body)).into_response());
            }
            crate::web::write_idempotency::BeginWrite::Conflict => {
                return Err(ApiError::conflict(
                    "idempotency_key 已被不同的写请求使用（writes 或 operator 不一致）",
                ));
            }
            crate::web::write_idempotency::BeginWrite::Leader(guard) => {
                idempotency_guard = Some(guard);
            }
        }
    }

    let items = write_points_core(&state, &req.writes, mode, req.operator.clone()).await?;

    // 单写：失败通过非 2xx + 业务码返回，让前端统一走错误提示路径。
    // G-02：按写结果三态区分——5101 明确失败（可安全重试），
    // 5102 结果未知（设备可能已执行，禁止自动重试）。
    if mode == WriteMode::Single {
        if let Some(err) = &items[0].error {
            // R1：这里直接返回非 2xx，由 error_codes::http_status 统一映射。
            let code = write_failure_code(err.outcome);
            let message = write_failure_message(err);
            let status = crate::web::error_codes::http_status(code);
            let body = serde_json::to_value(ApiResponse::<serde_json::Value>::err(code, message))
                .unwrap_or(serde_json::Value::Null);
            // P1：结果未知（uncertain）禁止自动重试——同一幂等键重放首次响应，
            // 不得再次下发写帧；明确失败（failed）可安全重试，不缓存（guard Drop
            // 释放在途占位，等待者随后可重试）。
            if err.outcome.is_uncertain() {
                if let Some(guard) = idempotency_guard.take() {
                    guard.finish(Some(crate::web::write_idempotency::CachedWriteResponse {
                        status,
                        body: body.clone(),
                    }));
                }
            }
            return Ok((status, Json(body)).into_response());
        }
    }
    let body = write_summary_json(&items);
    // 幂等键只缓存「不可安全重发」的响应（与 write_idempotency 模块文档一致）。
    // `retryable=true` 表示全部明确失败（无已生效、无结果未知）——批写失败恰恰是
    // 最需要上游重试的场景，缓存首次失败体会让同一 key 的重试在 TTL(600s) 内
    // 永远命中缓存写不进去。
    let cacheable = body.get("retryable").and_then(|v| v.as_bool()) != Some(true);
    if let Some(guard) = idempotency_guard.take() {
        if cacheable {
            guard.finish(Some(crate::web::write_idempotency::CachedWriteResponse {
                status: axum::http::StatusCode::OK,
                body: body.clone(),
            }));
        } else {
            guard.finish(None);
        }
    }
    Ok(Json(body).into_response())
}

/// 单写与批写的唯一业务实现（B2 · ROI-35）
///
/// 执行全部委托给 `GatewayRuntime::execute_point_writes`（core 的
/// `runtime::write_service`）：白名单 / 范围校验 / 三态 / 读回核实 / 审计 /
/// 指标只有一份实现，Web 单写与批写走同一条路。
///
/// 本函数只做 Web 层适配：
/// - `WriteMode::Single`：被拒（点位不存在 / 不可写 / 越界 / 无 collector）
///   映射为对应的 `ApiError`（404 / 400 / 4011）；
/// - `WriteMode::Batch`：逐条独立，结果与入参**等长且逐位对应**。
pub(crate) async fn write_points_core(
    state: &Arc<AppState>,
    writes: &[PointWriteEntry],
    mode: WriteMode,
    operator: Option<String>,
) -> Result<Vec<WriteItemResult>, ApiError> {
    if writes.is_empty() {
        return Err(ApiError::bad_request("writes must not be empty"));
    }
    if mode == WriteMode::Single && writes.len() != 1 {
        return Err(ApiError::bad_request(
            "single write requires exactly one entry",
        ));
    }
    // 同一批请求内不允许重复点位：写是动作而非幂等赋值，重复 id 会导致同一
    // 点位被连续下发两次（脉冲/累加类点位造成重复动作），直接整批拒绝。
    let mut seen_ids = std::collections::HashSet::with_capacity(writes.len());
    for w in writes {
        if !seen_ids.insert(w.id.as_str()) {
            return Err(ApiError::bad_request(format!(
                "duplicate point id in writes: {}",
                w.id
            )));
        }
    }

    let config = state.config.load_full();
    // ROI-09：点位表必须与采集循环同口径（手动点位 + 设备模板展开）。
    // 原实现只传 `config.points`，模板展开点位在写路径上恒被判成「点位不存在」，
    // 与 `point_read_now` 的回退查找不一致。模板展开点位 `writable` 恒为 false，
    // 因此这里只是把误报的 404 纠正为准确的「不在写入白名单」拒绝，不放开任何写权限。
    let points = crate::web::config_apply::expand_points(state, &config);
    let collectors = state.south.scheduler.collectors();
    let requests: Vec<WriteRequest> = writes
        .iter()
        .map(|w| WriteRequest {
            id: w.id.clone(),
            value: w.value,
        })
        .collect();
    let ctx = WriteContext::new("api")
        .with_operator(operator)
        // U-4：记录写入时的配置代次，跨 reload 写可事后追溯（决议 A：允许跨代写）。
        .with_config_generation(Some(state.config.generation()));
    let env = crate::web::traits::WriteEnv {
        points: &points,
        collectors: &collectors,
        metrics: state.platform.metrics.as_ref(),
        audit: state.platform.audit.as_ref(),
    };
    let results = state
        .north
        .gateway
        .execute_point_writes(env, requests, mode, ctx)
        .await;

    if mode == WriteMode::Single {
        if let Some(reason) = results.first().and_then(|r| r.reject) {
            return Err(reject_to_api_error(
                reason,
                results[0].message.clone().unwrap_or_default(),
            ));
        }
    }

    Ok(results.into_iter().map(to_write_item).collect())
}

/// 把统一写服务的「未下发」拒绝原因映射成既有 HTTP 语义。
fn reject_to_api_error(reason: RejectReason, message: String) -> ApiError {
    match reason {
        RejectReason::NotFound | RejectReason::NoCollector => ApiError::not_found(message),
        RejectReason::NotWritable => ApiError::bad_request(message),
        RejectReason::OutOfRange => {
            ApiError::with_code(crate::web::error_codes::WRITE_OUT_OF_RANGE, message)
        }
    }
}

/// 统一写结果 → Web 契约的单条结果。
fn to_write_item(result: PointWriteResult) -> WriteItemResult {
    let error = result.message.map(|message| WriteItemError {
        message,
        quality: result.quality,
        outcome: result.outcome,
    });
    WriteItemResult {
        point_id: result.point_id,
        value: result.value,
        error,
        readback: result.readback,
        verified: result.verified,
    }
}

/// 统一写响应（单写 / 批写同形）
///
/// 顶层 `status` 是粗粒度结果（ok / partial / error），逐条 `outcome` 是
/// 写结果三态（ok / failed / uncertain）：
/// - `outcome == "failed"`：能证明写没有生效，**可安全重试**；
/// - `outcome == "uncertain"`：写帧已下发但没有可确认的应答，设备可能已执行，
///   **禁止自动重试**，必须先读回核实。
///
/// 顶层 `failed` 沿用既有语义 = 未确认成功条数（含 uncertain），
/// `uncertain` 是其中「结果未知」的子集计数，供上游一眼判断该不该重试。
///
/// ROI-09：显式声明批量语义，让上游不必猜——
/// - `atomic = false`：批量写**不是**全成功才算数，成功的条目已经生效、不会回滚，
///   逐条结果才是真相；
/// - `retryable`：**整批原样重发是否会造成重复动作**。仅当「没有任何条目成功、
///   也没有任何条目结果未知」时为 `true`（即全部明确失败，可安全整批重试）。
///   只要有一条成功或结果未知，整批重发就会重复写，必须按 `results` 逐条处理。
fn write_summary_json(items: &[WriteItemResult]) -> serde_json::Value {
    let mut results = Vec::with_capacity(items.len());
    let mut succeeded = 0usize;
    let mut uncertain = 0usize;
    for item in items {
        match &item.error {
            Some(e) => {
                if e.outcome.is_uncertain() {
                    uncertain += 1;
                }
                let mut row = serde_json::json!({
                    "point_id": item.point_id,
                    // 粗粒度状态（既有契约，兼容旧客户端）
                    "status": "error",
                    // 写结果三态（G-02：新增，供上游判断该不该重试）
                    "outcome": e.outcome.as_str(),
                    "error": e.message,
                    "quality": e.quality,
                });
                if let Some(rb) = item.readback {
                    row["readback"] = serde_json::json!(rb);
                }
                if let Some(v) = item.verified {
                    row["verified"] = serde_json::json!(v);
                }
                results.push(row);
            }
            None => {
                succeeded += 1;
                let mut row = serde_json::json!({
                    "point_id": item.point_id,
                    "status": "ok",
                    "outcome": WriteOutcome::Ok.as_str(),
                    "value": item.value,
                });
                if let Some(rb) = item.readback {
                    row["readback"] = serde_json::json!(rb);
                }
                if let Some(v) = item.verified {
                    row["verified"] = serde_json::json!(v);
                }
                results.push(row);
            }
        }
    }
    let failed = items.len() - succeeded;
    let status = if failed == 0 {
        "ok"
    } else if succeeded == 0 {
        "error"
    } else {
        "partial"
    };
    // 批量写逐条独立生效，不存在整批回滚
    let atomic = false;
    // 整批重发安全的唯一情形：全部明确失败（没有已生效、也没有结果未知）
    let retryable = succeeded == 0 && uncertain == 0;
    serde_json::json!({
        "status": status,
        "total": items.len(),
        "succeeded": succeeded,
        "failed": failed,
        "uncertain": uncertain,
        "atomic": atomic,
        "retryable": retryable,
        "results": results,
    })
}
