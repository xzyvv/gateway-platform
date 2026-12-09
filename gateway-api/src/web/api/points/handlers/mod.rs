//! 点位 API 处理函数

use gateway_core::config::PointTrashEntry;
use gateway_core::engine::write::{PointWriteResult, RejectReason, WriteContext, WriteRequest};
use std::collections::HashSet;

use super::*;
use crate::web::api::config::{now_ms, push_trash};

/// 点位批量操作（统一入口）
///
/// 路由：`POST /api/point-tools/batch`
/// - 裸数组 `[{...}]`：批量 upsert（同 id 覆盖），兼容旧调用；
/// - `{"action":"upsert","points":[...]}`：同上；
/// - `{"action":"edit","add":[...],"update":[...],"delete":["id"]}`：批量增/改/删。
///
/// R3 合并前是两个端点（`/batch` + `/batch/edit`），语义重叠、返回结构不一致；
/// 合并后仅保留本端点，`edit` 的 delete 分支仍进回收站。
#[axum::debug_handler]
pub async fn points_batch(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PointsBatchReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    match req {
        PointsBatchReq::BareUpsert(points)
        | PointsBatchReq::Action(PointsBatchAction::Upsert { points }) => {
            upsert_points(&state, points).await
        }
        PointsBatchReq::Action(PointsBatchAction::Edit {
            add,
            update,
            delete,
        }) => edit_points(&state, add, update, delete).await,
    }
}

/// 点位导出（`GET /api/point-tools/export`）
///
/// 返回**配置点位**（`cfg.points`）快照，供前端另存为 CSV / JSON。
///
/// 只导 `cfg.points`、不导模板设备展开出来的点位，是刻意的：
/// 导入端点 `POST /api/point-tools/batch` 是 upsert 进 `cfg.points`，
/// 若把展开点位一并导出，用户改完再导回就会把它们固化成显式点位，
/// 运行期同一批点位出现两份（模板展开一份 + 显式一份）。
/// 模板点位随设备模板走，整份工程用 `GET /api/config` 读取后自行搬运。
pub async fn export_points(
    State(state): State<Arc<AppState>>,
) -> Json<ApiResponse<PointsExportResp>> {
    let cfg = state.config.load_full();
    Json(ApiResponse::ok(PointsExportResp {
        total: cfg.points.len(),
        points: cfg.points.clone(),
    }))
}

/// 轻量寻址索引（`GET /api/point-tools/address-index`）
///
/// 供前端的“点位 ID 冲突预检”“表计 DI 占用核对”等只读核对场景使用：
/// - 只返回身份/寻址字段，不暴露完整点位配置（采集周期、换算、告警、写入限制等）；
/// - 显式配置点位（`source=config`）之外，**包含设备模板展开后的运行期点位**
///   （`source=template`），因此模板设备的 DI 占用也能参与冲突判断；
/// - `template_expanded=false` 表示模板展开失败，索引未覆盖运行期全集，
///   调用方必须保守处理，不能据此判定“无冲突”。
///
/// 鉴权与 `/api/point-tools/export` 同层（只读中间件，匿名读模式下可读），
/// 不会因为缺少配置导出能力而退化成只看当前设备。
pub async fn points_address_index(
    State(state): State<Arc<AppState>>,
) -> Json<ApiResponse<PointsAddressIndexResp>> {
    let cfg = state.config.load_full();
    let mut points: Vec<PointAddressEntry> = cfg
        .points
        .iter()
        .map(|p| address_entry(p, "config"))
        .collect();
    let explicit_total = points.len();

    let mut template_total = 0usize;
    let mut template_expanded = true;
    let mut template_error = None;
    if let Some(devices) = cfg.devices.as_ref().filter(|d| !d.is_empty()) {
        match state.config.templates.expand_devices(devices) {
            Ok(expanded) => {
                template_total = expanded.len();
                points.extend(expanded.iter().map(|p| address_entry(p, "template")));
            }
            Err(e) => {
                // 与 config_apply::expand_points 的兜底口径一致：展开失败时仍返回
                // 显式点位，但必须显式标记索引不完整，不能让前端误判为全量。
                template_expanded = false;
                template_error = Some(e.to_string());
                tracing::warn!(
                    devices = devices.len(),
                    "expand device templates failed for address index: {}",
                    e
                );
            }
        }
    }

    Json(ApiResponse::ok(PointsAddressIndexResp {
        total: points.len(),
        explicit_total,
        template_total,
        template_expanded,
        template_error,
        points,
    }))
}

/// 指定设备的模板展开点位数量（`GET /api/point-tools/template-expanded?device_id=…`）
///
/// 供前端「设备级字节序整批统一」预览影响范围使用：显式点位数量由调用方从
/// `GET /api/config` 的 `points` 按 `device_id` 过滤得到，展开点位数量只能由后端算
/// （模板库在网关侧，前端拿不到），因此单独开一个**只读计算**端点，
/// 而不是把计算字段塞进 `GET /api/config` 的持久化配置结构（会被前端写回造成污染）。
///
/// 展开失败（模板不存在等）不返回错误码，而是 `expanded=false` + `error`：
/// 预览不能因为一台设备的模板坏了就整页报错，调用方须按「未知」保守处理。
pub async fn template_expanded_count(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(q): axum::extract::Query<TemplateExpandedQuery>,
) -> Result<Json<ApiResponse<TemplateExpandedResp>>, ApiError> {
    let cfg = state.config.load_full();
    let devices = cfg.devices.as_deref().unwrap_or(&[]);
    // 优先按 id 匹配；旧配置可能没有 id（展开以 name 为点位 ID 前缀），此时按 name 兜底。
    let device = devices
        .iter()
        .find(|d| d.id == q.device_id)
        .or_else(|| devices.iter().find(|d| d.name == q.device_id))
        .ok_or_else(|| ApiError::not_found(format!("设备 {} 不存在", q.device_id)))?;

    let template = device.template.clone();
    match state.config.templates.expand_device(device) {
        Ok(points) => Ok(Json(ApiResponse::ok(TemplateExpandedResp {
            device_id: q.device_id,
            template,
            total: points.len(),
            expanded: true,
            error: None,
        }))),
        Err(e) => {
            tracing::warn!(
                device = %q.device_id,
                template = %template,
                "expand device template failed for expanded count: {}",
                e
            );
            Ok(Json(ApiResponse::ok(TemplateExpandedResp {
                device_id: q.device_id,
                template,
                total: 0,
                expanded: false,
                error: Some(e.to_string()),
            })))
        }
    }
}

/// 完整点位配置 → 轻量寻址条目（只取核对必要字段）
fn address_entry(
    point: &gateway_core::config::PointConfig,
    source: &'static str,
) -> PointAddressEntry {
    PointAddressEntry {
        id: point.id.clone(),
        device_id: point.device_id.clone(),
        protocol: point.protocol.clone(),
        data_id: point.data_id.clone(),
        address: point.address.clone(),
        bus: point.bus.clone(),
        name: point.name.clone().unwrap_or_default(),
        source,
    }
}

/// 批量导入点位（同 id 覆盖）
async fn upsert_points(
    state: &Arc<AppState>,
    points: Vec<gateway_core::config::PointConfig>,
) -> Result<Json<serde_json::Value>, ApiError> {
    // D2: 串行化「读→改→写」，防止并发批量导入丢更新
    let _guard = state.config.config_reload_lock.lock().await;
    let old = state.config.load_full();
    let mut config = old.as_ref().clone();
    let before = config.points.len();
    let submitted = points.clone();
    for p in points {
        if let Some(existing) = config.points.iter_mut().find(|x| x.id == p.id) {
            *existing = p;
        } else {
            config.points.push(p);
        }
    }

    // upsert 允许同批交换 DI，因此先应用全部条目，再按最终运行期集合检查。
    // 与批量 edit 不同，导入是整批原子语义：任一新增/寻址变更冲突，整批不保存。
    let expanded = crate::web::config_apply::expand_points(state, &config);
    let mut conflicts = Vec::new();
    for p in &submitted {
        if let Some(original) = old.points.iter().find(|old| old.id == p.id) {
            if !gateway_core::config::meter_addressing_changed(original, p) {
                continue;
            }
        }
        if let Some(conflict) =
            gateway_core::config::find_data_id_conflict(&expanded, p, Some(p.id.as_str()))
        {
            conflicts.push(conflict);
        }
    }
    if !conflicts.is_empty() {
        return Err(crate::web::config_apply::data_id_conflict_error(&conflicts));
    }
    let _ = crate::web::config_apply::persist_then_apply(state, &old, &config).await?;
    let after = config.points.len();
    Ok(Json(serde_json::json!({
        "status": "ok",
        "before": before,
        "after": after,
        "added": after.saturating_sub(before),
    })))
}

/// 批量编辑的逐项结果条目。
fn edit_item_json(
    action: &str,
    id: &str,
    status: &str,
    reason_code: &str,
    reason: &str,
) -> serde_json::Value {
    serde_json::json!({
        "action": action,
        "id": id,
        "status": status,
        "reason_code": reason_code,
        "reason": reason,
    })
}

/// F3: 数据点位批量编辑（增/改/删）并热重载
///
/// 逐项结果契约（FE-N7）：
/// - `results` 按 `delete → update → add` 处理顺序逐条返回，`status` 为
///   `accepted` / `skipped` / `error`，并带稳定的 `reason_code`；
/// - `skipped`：条目本身合法，但目标状态不允许执行（更新/删除目标不存在、
///   新增 id 已存在）；
/// - `error`：请求内部有冲突（空 id、同批重复、同一 id 同时出现在不同动作），
///   该条从未写入；
/// - `atomic = true`：所有 `accepted` 条目在同一个配置锁内一次保存；保存或
///   校验失败时整批不生效，不会出现「部分已落盘」。`skipped` / `error` 条目
///   不参与保存，也不会被静默忽略。
async fn edit_points(
    state: &Arc<AppState>,
    add: Vec<gateway_core::config::PointConfig>,
    update: Vec<gateway_core::config::PointConfig>,
    delete: Vec<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    // D2: 串行化「读→改→写」
    let _guard = state.config.config_reload_lock.lock().await;
    let old = state.config.load_full();
    let mut config = old.as_ref().clone();

    let delete_ids: HashSet<&str> = delete.iter().map(String::as_str).collect();
    let update_ids: HashSet<&str> = update.iter().map(|p| p.id.as_str()).collect();
    let add_ids: HashSet<&str> = add.iter().map(|p| p.id.as_str()).collect();

    let mut results: Vec<serde_json::Value> = Vec::new();
    let (mut added, mut updated, mut deleted) = (0usize, 0usize, 0usize);
    let (mut skipped, mut errors) = (0usize, 0usize);
    let mut seen_delete = HashSet::new();
    let mut seen_update = HashSet::new();
    let mut seen_add = HashSet::new();

    for raw in &delete {
        let id = raw.as_str();
        if id.trim().is_empty() {
            errors += 1;
            results.push(edit_item_json(
                "delete",
                id,
                "error",
                "empty_id",
                "删除条目 id 为空，未执行",
            ));
            continue;
        }
        if !seen_delete.insert(id) {
            errors += 1;
            results.push(edit_item_json(
                "delete",
                id,
                "error",
                "duplicate_in_batch",
                "同一批中重复删除该 id，仅处理首次出现",
            ));
            continue;
        }
        if let Some(pos) = config.points.iter().position(|p| p.id == id) {
            let point = config.points.remove(pos);
            // 与 delete_point 同源：批量删除同样进入回收站（含 TTL/容量清理）
            push_trash(
                &mut config,
                PointTrashEntry {
                    point,
                    deleted_at_ms: now_ms(),
                },
            );
            deleted += 1;
            results.push(edit_item_json(
                "delete",
                id,
                "accepted",
                "deleted",
                "已移入回收站",
            ));
        } else {
            skipped += 1;
            results.push(edit_item_json(
                "delete",
                id,
                "skipped",
                "not_found",
                "配置中不存在该 id，未执行删除",
            ));
        }
    }

    for p in &update {
        let id = p.id.as_str();
        if id.trim().is_empty() {
            errors += 1;
            results.push(edit_item_json(
                "update",
                id,
                "error",
                "empty_id",
                "更新条目 id 为空，未执行",
            ));
            continue;
        }
        if delete_ids.contains(id) {
            errors += 1;
            results.push(edit_item_json(
                "update",
                id,
                "error",
                "conflict_with_delete",
                "同一 id 同时出现在删除和更新中，已按删除处理",
            ));
            continue;
        }
        if add_ids.contains(id) {
            errors += 1;
            results.push(edit_item_json(
                "update",
                id,
                "error",
                "conflict_with_add",
                "同一 id 同时出现在新增和更新中，无法确定目标状态",
            ));
            continue;
        }
        if !seen_update.insert(id) {
            errors += 1;
            results.push(edit_item_json(
                "update",
                id,
                "error",
                "duplicate_in_batch",
                "同一批中重复更新该 id，仅处理首次出现",
            ));
            continue;
        }
        if let Some(existing) = config.points.iter_mut().find(|x| x.id == id) {
            *existing = p.clone();
            updated += 1;
            results.push(edit_item_json(
                "update",
                id,
                "accepted",
                "updated",
                "已写入配置",
            ));
        } else {
            skipped += 1;
            results.push(edit_item_json(
                "update",
                id,
                "skipped",
                "not_found",
                "待更新 id 不存在，可能已被其它操作删除",
            ));
        }
    }

    for p in &add {
        let id = p.id.as_str();
        if id.trim().is_empty() {
            errors += 1;
            results.push(edit_item_json(
                "add",
                id,
                "error",
                "empty_id",
                "新增条目 id 为空，未执行",
            ));
            continue;
        }
        if delete_ids.contains(id) {
            errors += 1;
            results.push(edit_item_json(
                "add",
                id,
                "error",
                "conflict_with_delete",
                "同一 id 同时出现在删除和新增中，请分开提交",
            ));
            continue;
        }
        if update_ids.contains(id) {
            errors += 1;
            results.push(edit_item_json(
                "add",
                id,
                "error",
                "conflict_with_update",
                "该 id 已作为更新条目提交，请勿重复新增",
            ));
            continue;
        }
        if !seen_add.insert(id) {
            errors += 1;
            results.push(edit_item_json(
                "add",
                id,
                "error",
                "duplicate_in_batch",
                "同一批中重复新增该 id，仅处理首次出现",
            ));
            continue;
        }
        if config.points.iter().any(|x| x.id == id) {
            skipped += 1;
            results.push(edit_item_json(
                "add",
                id,
                "skipped",
                "already_exists",
                "该 id 已存在，未新增；如需修改请使用更新",
            ));
            continue;
        }
        config.points.push(p.clone());
        added += 1;
        results.push(edit_item_json(
            "add",
            id,
            "accepted",
            "created",
            "已写入配置",
        ));
    }

    // DI 冲突按最终状态判定，并只撤销本次 add/update 的责任条目。
    // 不能把同组里未修改的历史点位一起回滚，也不能让一条冲突拖垮整批合法删除。
    let new_expanded = crate::web::config_apply::expand_points(state, &config);
    let mut di_conflicts = Vec::new();
    for p in add.iter().chain(update.iter()) {
        let action = if add_ids.contains(p.id.as_str()) {
            "add"
        } else {
            "update"
        };
        let already_accepted = results.iter().any(|item| {
            item["action"] == action && item["id"] == p.id && item["status"] == "accepted"
        });
        if !already_accepted {
            continue;
        }
        if action == "update" {
            if let Some(original) = old.points.iter().find(|old| old.id == p.id) {
                if !gateway_core::config::meter_addressing_changed(original, p) {
                    continue;
                }
            }
        }
        if let Some(conflict) =
            gateway_core::config::find_data_id_conflict(&new_expanded, p, Some(p.id.as_str()))
        {
            di_conflicts.push(conflict);
        }
    }
    for conflict in di_conflicts {
        let id = conflict.point_id.as_str();
        let is_add = add_ids.contains(id);
        let is_update = update_ids.contains(id);
        if !is_add && !is_update {
            continue;
        }
        let action = if is_add { "add" } else { "update" };
        let Some(item) = results.iter_mut().find(|item| {
            item["action"] == action && item["id"] == id && item["status"] == "accepted"
        }) else {
            continue;
        };

        if is_add {
            config.points.retain(|p| p.id != id);
            added -= 1;
        } else if let Some(original) = old.points.iter().find(|p| p.id == id) {
            if let Some(current) = config.points.iter_mut().find(|p| p.id == id) {
                *current = original.clone();
            }
            updated -= 1;
        }
        errors += 1;
        *item = edit_item_json(
            action,
            id,
            "error",
            gateway_core::config::POINT_DATA_ID_DUP,
            &conflict.reason(),
        );
        if let Some(object) = item.as_object_mut() {
            object.insert(
                "data_id".into(),
                serde_json::Value::String(conflict.data_id),
            );
            object.insert(
                "conflict_with".into(),
                serde_json::Value::String(conflict.with_point_id),
            );
        }
    }

    let accepted = added + updated + deleted;
    let problems = skipped + errors;
    // 状态语义：
    // - ok：全部条目 accepted；
    // - partial：有 accepted 也有 skipped/error；
    // - skipped：没有任何 accepted，且只有因目标状态不满足而跳过（没有冲突）；
    // - error：没有任何 accepted，且存在请求冲突或非法条目。
    let status = if accepted == 0 && errors > 0 {
        "error"
    } else if accepted == 0 && skipped > 0 {
        "skipped"
    } else if problems > 0 {
        "partial"
    } else {
        "ok"
    };

    let mut resp = serde_json::json!({
        "status": status,
        "total": delete.len() + update.len() + add.len(),
        "accepted": accepted,
        "skipped": skipped,
        "errors": errors,
        // accepted 条目整批一次保存；保存失败则整批不生效。
        "atomic": true,
        "saved": accepted > 0,
        "added": added,
        "updated": updated,
        "deleted": deleted,
        "results": results,
    });

    if accepted > 0 {
        let (outcome, _effective) =
            crate::web::config_apply::persist_then_apply(state, &old, &config).await?;
        outcome.apply_to(&mut resp);
    } else {
        // 没有任何可执行条目时不触发保存/热重载，避免无意义的重载与指标噪声。
        resp["applied"] = serde_json::json!([]);
        resp["restart_required"] = serde_json::json!(false);
    }
    Ok(Json(resp))
}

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
    match collector.read(&point).await {
        Ok(dp) => Ok(Json(serde_json::json!({
            "status": "ok",
            "point_id": dp.point_id,
            "value": dp.value,
            "raw_value": dp.raw_value,
            "quality": dp.quality,
        }))),
        Err(e) => Ok(Json(serde_json::json!({
            "status": "error",
            "point_id": point_id,
            "error": e.to_string(),
            "quality": e.to_quality(),
        }))),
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
    let idempotency_key = req
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty());
    if let Some(key) = idempotency_key {
        if let Some(cached) = state.platform.write_idempotency.get(key) {
            return Ok(Json(cached).into_response());
        }
    }

    let items = write_points_core(&state, &req.writes, mode, req.operator.clone()).await?;

    // 单写：失败通过非 2xx + 业务码返回，让前端统一走错误提示路径。
    // G-02：按写结果三态区分——5101 明确失败（可安全重试），
    // 5102 结果未知（设备可能已执行，禁止自动重试）。
    if mode == WriteMode::Single {
        if let Some(err) = &items[0].error {
            // R1：不要用 `Json(..)` 包裹——`Json` 会强制 HTTP 200。
            // 直接用 `ApiResponse` 的 IntoResponse，由 error_codes::http_status 统一映射。
            return Ok(ApiResponse::<serde_json::Value>::err(
                write_failure_code(err.outcome),
                write_failure_message(err),
            )
            .into_response());
        }
    }
    let body = write_summary_json(&items);
    // 幂等键只缓存「不可安全重发」的响应（与 write_idempotency 模块文档一致）。
    // `retryable=true` 表示全部明确失败（无已生效、无结果未知）——批写失败恰恰是
    // 最需要上游重试的场景，缓存首次失败体会让同一 key 的重试在 TTL(600s) 内
    // 永远命中缓存写不进去。
    let cacheable = body.get("retryable").and_then(|v| v.as_bool()) != Some(true);
    if let Some(key) = idempotency_key {
        if cacheable {
            state.platform.write_idempotency.put(key, body.clone());
        }
    }
    Ok(Json(body).into_response())
}

/// 单写与批写的唯一业务实现（B2 · ROI-35）
///
/// 执行全部委托给 `GatewayRuntime::execute_point_writes`（core 的
/// `runtime::write_service`）：白名单 / 范围校验 / 三态 / 读回核实 / 审计 /
/// 指标只有一份实现，OPC UA 写回与 Web 写入口走同一条路。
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
                results.push(serde_json::json!({
                    "point_id": item.point_id,
                    // 粗粒度状态（既有契约，兼容旧客户端）
                    "status": "error",
                    // 写结果三态（G-02：新增，供上游判断该不该重试）
                    "outcome": e.outcome.as_str(),
                    "error": e.message,
                    "quality": e.quality,
                }));
            }
            None => {
                succeeded += 1;
                results.push(serde_json::json!({
                    "point_id": item.point_id,
                    "status": "ok",
                    "outcome": WriteOutcome::Ok.as_str(),
                    "value": item.value,
                }));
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
