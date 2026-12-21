//! 配置变更统一辅助（C1：收敛 web 各 handler 重复的持久化/热重载机械步骤）
//!
//! web 有 10+ 个写端点都要做「保存 config → 更新内存 → 展开设备模板 → 热重载」，
//! 历史实现散落在各 handler 中且顺序不一。本模块集中这几步，消除重复。
//!
//! # 统一顺序（D-06 / E 批 / ROI-12）
//! 所有配置写回只走 [`persist_then_apply`]：expand → **prepare（零副作用）** →
//! save（落盘）→ commit（内存交换）→ store → notify。
//!
//! 事务式三阶段（ROI-12）：prepare 负责校验/预构建（新总线、新 MQTT 连接、点位分组差异），
//! 任何失败都发生在写盘之前；落盘严格位于 prepare 与 commit 之间，因此不会出现
//! 「磁盘已新、运行态仍旧」。落盘失败时计划直接丢弃（预建资源自动释放），
//! 磁盘与运行态都保持旧配置。
//!
//! 唯一仍可能「已落盘但未生效」的窗口是 commit 阶段的串口重新打开失败；
//! 此时运行态已自愈回滚，本模块再用磁盘原始字节把磁盘退回（保持「整体不生效」）。
//! 回写也失败才退化为「磁盘已新、运行态仍旧」，届时错误消息里明确告知需重启生效。
//!
//! 历史上并存 `save_then_reload`（先写盘后热更）与 `save_and_store`（纯元数据落盘）
//! 两套路径；前者与本路径的 `expand_points` 口径存在漂移温床（现场表现为
//! 「重启后正常、热更后点位错位」），现已统一收敛，只保留单一路径。
//!
//! 调用方须**已持有 `config_reload_lock`**（本模块不负责加锁）。
//!
//! D3：所有经本模块落盘的配置变更在成功后会写入一条**真实审计记录**
//! （`AuditLog`，非 tracing 桩），消除原先「仅 `POST /api/config` 有审计、
//! 增量编辑与元数据端点多无记录」的覆盖不一致。

use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::web::error::ApiError;
use crate::web::error_codes as codes;
use crate::web::types::AppState;
use gateway_core::config::{reload_scope, GatewayConfig, PointConfig, ReloadScope};
use gateway_core::runtime::ConfigApplyError;

/// 一次配置变更的热更新结果。
///
/// - `notes`：人类可读说明（保持既有 `notes` 字段语义，前端直接展示）；
/// - `applied` / `restart_required`：稳定的分节 key，供前端/外部客户端判断
///   「哪些已在线生效、哪些必须重启网关」。未覆盖的分节不再静默成功。
#[derive(Debug, Clone, Default)]
pub(crate) struct ReloadOutcome {
    pub notes: Vec<String>,
    pub scope: ReloadScope,
}

impl ReloadOutcome {
    fn new(notes: Vec<String>, scope: ReloadScope) -> Self {
        Self { notes, scope }
    }

    /// 追加到响应 JSON 的统一片段：`notes` / `applied` / `restart_required`。
    ///
    /// `notes` 为空时省略，保持与旧响应兼容；两个 key 数组始终输出，
    /// 便于调用方无脑读取（空数组 = 无对应分节）。
    pub(crate) fn apply_to(&self, resp: &mut serde_json::Value) {
        if !self.notes.is_empty() {
            resp["notes"] = serde_json::json!(self.notes);
        }
        resp["applied"] = serde_json::json!(self.scope.applied);
        resp["restart_required"] = serde_json::json!(self.scope.restart_required);
    }
}

/// R3：配置写事务。
///
/// 统一封装各配置写 handler 重复的机械步骤：
/// 1. 获取 `config_reload_lock`，串行化「读→改→写」，防止并发配置变更丢更新；
/// 2. 读取当前生效配置快照，克隆一份可写副本 [`ConfigWrite::new_cfg`]；
/// 3. 业务代码只在副本上做校验与修改；
/// 4. 需要落盘时调用 [`ConfigWrite::commit`]，内部走唯一写回路径 [`persist_then_apply`]；
/// 5. 校验失败/业务拒绝时直接返回，事务 drop 后锁自动释放，不触碰磁盘与运行态。
///
/// 生命周期：`begin` 持有配置写锁直到事务被消费或 drop，调用方不得再自行加锁。
pub(crate) struct ConfigWrite<'a> {
    _guard: tokio::sync::MutexGuard<'a, ()>,
    old: Arc<GatewayConfig>,
    new_cfg: GatewayConfig,
}

impl<'a> ConfigWrite<'a> {
    /// 获取配置写锁并准备可写副本。
    pub(crate) async fn begin(state: &'a Arc<AppState>) -> Self {
        let guard = state.config.config_reload_lock.lock().await;
        let old = state.config.load_full();
        let new_cfg = old.as_ref().clone();
        Self {
            _guard: guard,
            old,
            new_cfg,
        }
    }

    /// 当前生效的旧配置快照（事务持锁期间读取，保证与本次写入串行）。
    pub(crate) fn old(&self) -> &GatewayConfig {
        &self.old
    }

    /// 待写入的新配置副本（可写）。
    pub(crate) fn new_cfg(&mut self) -> &mut GatewayConfig {
        &mut self.new_cfg
    }

    /// 同时访问旧配置与可写副本（需要按旧值计算差异时使用）。
    pub(crate) fn split(&mut self) -> (&GatewayConfig, &mut GatewayConfig) {
        (&self.old, &mut self.new_cfg)
    }

    /// 落盘并热应用当前副本，返回本次热更结果。
    ///
    /// 走 [`persist_then_apply`]：结构校验 + 模板展开校验 + DI 冲突校验 +
    /// 落盘 + 热重载 + 更新内存 + 审计，任一步失败都保留旧配置。
    pub(crate) async fn commit(self, state: &Arc<AppState>) -> Result<ReloadOutcome, ApiError> {
        let (outcome, _effective) = persist_then_apply(state, &self.old, &self.new_cfg).await?;
        Ok(outcome)
    }
}

/// F-04：配置热更指标写入（total / succeeded / rejected + 细分原因）。
///
/// 历史上这 6 个 counter 的唯一写入点在
/// `gateway_core::config::loader::reload_atomic`，而该函数全仓零调用（死代码），
/// 运维看板上的 `gateway_config_reload_*` 因此恒为 0。现将写入点迁到真实热更路径
/// （本模块的 `persist_then_apply*`）：进入保存流程即 +1 total，
/// 成功 +1 succeeded，任何阶段被拒 +1 rejected 并按阶段分桶（见 [`RejectBucket`]）。
fn record_reload_attempt(state: &Arc<AppState>) {
    state
        .platform
        .metrics
        .lifecycle
        .config_reload_total
        .fetch_add(1, Ordering::Relaxed);
}

fn record_reload_success(state: &Arc<AppState>) {
    state
        .platform
        .metrics
        .lifecycle
        .config_reload_succeeded
        .fetch_add(1, Ordering::Relaxed);
}

/// 拒绝原因分桶：由调用方按**阶段**显式传入。
///
/// 旧实现按 `err.message` 是否含 "schema" / "decrypt" / "validate" / "include"
/// 猜分桶，但能走到 `record_reload_rejected` 的只有 Persist / Prepare / Commit
/// 三类错误（消息形如 `save config failed: …` / `internal server error`），四个
/// 细分桶恒为 0；现场最常见的校验 / DI 冲突拒绝又在计数点之前就 `?` 返回，
/// 连 total 都不计。改为按阶段分桶后各 counter 才与实际拒绝原因对应。
#[derive(Clone, Copy)]
enum RejectBucket {
    /// 结构完整性校验失败（`validate_config`）
    Schema,
    /// 设备模板展开失败（`validate_template_expansion`）
    Include,
    /// 语义校验失败（展开后点位 id 唯一性 / 新增 DI 冲突）
    Validate,
    /// 其余（落盘 / prepare / commit）
    Other,
}

fn record_reload_rejected(state: &Arc<AppState>, bucket: RejectBucket) {
    let metrics = &state.platform.metrics.lifecycle;
    metrics
        .config_reload_rejected_total
        .fetch_add(1, Ordering::Relaxed);
    let counter = match bucket {
        RejectBucket::Schema => &metrics.config_reload_rejected_schema,
        RejectBucket::Include => &metrics.config_reload_rejected_include,
        RejectBucket::Validate => &metrics.config_reload_rejected_validate,
        RejectBucket::Other => &metrics.config_reload_rejected_other,
    };
    counter.fetch_add(1, Ordering::Relaxed);
}

/// 展开设备模板为最终点位列表（无 devices 或为空时回退 `cfg.points`）。
///
/// 收敛原 post_config / rollback / apply_reload / reload_points / batch_* 中
/// 逐字重复的展开逻辑。
///
/// S1 修复：展开失败**不再静默**。原实现 `unwrap_or_else(|_| cfg.points.clone())`
/// 会把「模板不存在 / 设备重名」吞成一个空点位列表，表现为「配置保存成功、界面正常、
/// 但全站 0 点位」，现场极难定位。现在：
/// - 保存前由 [`validate_template_expansion`] fail-fast 拦住并返回可读错误；
/// - 这里作为兜底仍回退 `cfg.points`（热重载链路不能因一个坏设备整站不可用），
///   但必须落 `error!` 日志，把失败设备与原因写清楚。
///
/// BUG-H 修复：模板展开结果必须与**手动点位 `cfg.points` 合并**，不能只保留模板点位。
/// 原实现 `Ok(points) => points` 会把手动点位整体丢弃，导致「热重载后手动点位消失、
/// 重启后又回来」的诡异现象。本函数的口径必须与启动路径
/// `gatewayd/src/bootstrap/helpers/collection.rs::expand_config_points` **完全一致**
/// （`cfg.points.clone()` + extend 展开结果），两处任一处改动都要同步另一处。
pub(crate) fn expand_points(state: &Arc<AppState>, cfg: &GatewayConfig) -> Vec<PointConfig> {
    let mut all = cfg.points.clone();
    if let Some(devices) = cfg.devices.as_ref().filter(|d| !d.is_empty()) {
        match state.config.templates.expand_devices(devices) {
            Ok(points) => all.extend(points),
            Err(e) => {
                tracing::error!(
                    devices = devices.len(),
                    "expand device templates failed, keeping {} raw point(s) only: {}",
                    cfg.points.len(),
                    e
                );
            }
        }
    }
    /* 直配点位继承设备级 PT / CT 变比默认值（仅电表计量类型生效），与模板展开口径一致 */
    if let Some(devices) = cfg.devices.as_deref() {
        gateway_core::config::apply_device_ratio_defaults(&mut all, devices);
    }
    all
}

/// 模板展开后的点位集合校验（`validate_all` 看不到模板库，必须在此补拦）：
///
/// 1. 手工点位与模板展开点位可能撞名（模板点位 id 形如 `{device.name}_{pt.name}`）。
///    队列去重索引是 `(point_id, timestamp)`，撞名会在同一批次互相覆盖，确定性丢数；
/// 2. 模板点位的采集周期 / snapshot 聚合窗口完全不经过 `validate_all`，坏模板会让
///    采集周期落后于北向上报，或让聚合结果在同周期内被折叠丢弃。
///
/// 规则实现统一在 `gateway_core::config::validate_expanded_points`，与启动路径共用。
fn validate_expanded_point_set(
    points: &[PointConfig],
    manual_count: usize,
    mqtt: &gateway_core::config::MqttConfig,
    buses: &[gateway_core::config::BusConfig],
) -> Result<(), ApiError> {
    let mut errs =
        gateway_core::config::validate_expanded_points(points, manual_count, mqtt, buses);
    errs.extend(gateway_core::config::validate_expanded_addressing(
        points,
        manual_count,
    ));
    let Some(first) = errs.first() else {
        return Ok(());
    };
    let message = if errs.len() == 1 {
        first.clone()
    } else {
        format!("{}；另有 {} 处展开点位配置错误", first, errs.len() - 1)
    };
    Err(ApiError::bad_request(message))
}

/// 保存前的模板展开校验（fail-fast）。
///
/// S1：`validate_config` 只做结构校验，看不到模板库，无法发现「模板名拼错 / 设备重名」。
/// 这两类问题会让 `expand_devices` 失败并静默退化为 0 点位，因此必须在落盘前显式拦下。
/// 无 devices 时直接通过（纯 points 模式不涉及模板）。
pub(crate) fn validate_template_expansion(
    state: &Arc<AppState>,
    cfg: &GatewayConfig,
) -> Result<(), ApiError> {
    let Some(devices) = cfg.devices.as_ref().filter(|d| !d.is_empty()) else {
        return Ok(());
    };
    state
        .config
        .templates
        .expand_devices(devices)
        .map(|_| ())
        .map_err(|e| ApiError::bad_request(format!("设备模板展开失败: {}", e)))
}

/// DI 冲突的结构化 HTTP 拒绝。`reason_code` 与配置体检、批量逐项回执一致。
pub(crate) fn data_id_conflict_error(
    conflicts: &[gateway_core::config::MeterDataIdConflict],
) -> ApiError {
    let Some(first) = conflicts.first() else {
        return ApiError::bad_request("DI 冲突列表为空");
    };
    let details = serde_json::json!({
        "reason_code": gateway_core::config::POINT_DATA_ID_DUP,
        "field": "data_id",
        "conflicts": conflicts.iter().map(|c| serde_json::json!({
            "point_id": c.point_id,
            "data_id": c.data_id,
            "conflict_with": c.with_point_id,
            "reason": c.reason(),
        })).collect::<Vec<_>>(),
    });
    ApiError {
        status: axum::http::StatusCode::BAD_REQUEST,
        code: codes::INVALID_PARAM,
        message: if conflicts.len() == 1 {
            first.reason()
        } else {
            format!(
                "{}；另有 {} 个 DI 冲突，请查看 details.conflicts",
                first.reason(),
                conflicts.len() - 1
            )
        },
        details: Some(details),
    }
}

/// 配置保存的 DI 门禁；历史重复本身不阻断无关修改。
///
/// 两道检查互补：
/// 1. 对本次新增 ID 或寻址身份变化的**显式点位**逐点检查，防止“删除旧重复点后
///    换一个新 ID 再加入”利用总数不增绕过；
/// 2. 对展开前后全集比较重复计数，覆盖设备迁移、模板变化等批量来源。
fn ensure_no_increased_data_id_conflicts(
    old: &GatewayConfig,
    new: &GatewayConfig,
    old_expanded: &[gateway_core::config::PointConfig],
    expanded: &[gateway_core::config::PointConfig],
) -> Result<(), ApiError> {
    let mut conflicts = Vec::new();
    for point in &new.points {
        let unchanged = old
            .points
            .iter()
            .find(|old| old.id == point.id)
            .is_some_and(|old| !gateway_core::config::meter_addressing_changed(old, point));
        if unchanged {
            continue;
        }
        if let Some(conflict) =
            gateway_core::config::find_data_id_conflict(expanded, point, Some(&point.id))
        {
            conflicts.push(conflict);
        }
    }

    for conflict in gateway_core::config::find_increased_data_id_conflicts(old_expanded, expanded) {
        if !conflicts
            .iter()
            .any(|existing: &gateway_core::config::MeterDataIdConflict| {
                existing.point_id == conflict.point_id
                    && existing.with_point_id == conflict.with_point_id
            })
        {
            conflicts.push(conflict);
        }
    }

    if conflicts.is_empty() {
        Ok(())
    } else {
        Err(data_id_conflict_error(&conflicts))
    }
}

/// 配置结构完整性校验（fail-fast）。
///
/// 统一入口 [`gateway_core::config::validate_collection_config`]（= `validate_all`：validator +
/// slave_id + 循环冲突 + 扩展字段）。D1：所有经 web 变更配置的保存路径共用此校验，
/// 避免「仅 `POST /api/config` 校验、增量端点放行非法配置」的覆盖缺口。
pub(crate) fn validate_config(cfg: &GatewayConfig) -> Result<(), ApiError> {
    gateway_core::config::validate_collection_config(cfg)
        .map_err(|e| ApiError::bad_request(format!("invalid config: {}", e.join("; "))))?;
    Ok(())
}

/// GET 响应中敏感配置字段的脱敏占位值（P0-2/P0-3 修复）。
///
/// 前端拿到占位值后原样回传、保存路径在此**还原为旧值**，实现
/// 「显示脱敏 + 不触碰即保留」；用户把字段**清空**（空串 / null）才是
/// 真正清除凭据（如 MQTT「留空=匿名连接」），不做还原。
pub(crate) const REDACTED_SECRET: &str = "********";

pub(crate) fn is_redacted_secret(s: &str) -> bool {
    s == REDACTED_SECRET
}

fn restore_secret_opt(old: &Option<String>, new: &mut Option<String>) {
    if new.as_deref().is_some_and(is_redacted_secret) {
        *new = old.clone();
    }
}

/// 北向目标 / 预设 `opts` 凭据的脱敏（GET /api/config 与专用目标接口共用）。
///
/// 路径清单来自 `gateway_core::config::NORTH_OPTS_SECRET_POINTERS`，与落盘加密
/// （`crypto::secret`）同源；值为非空字符串才替换，空串语义仍是「无凭据」。
pub(crate) fn redact_north_opts_secrets(opts: &mut serde_json::Value) {
    for pointer in gateway_core::config::NORTH_OPTS_SECRET_POINTERS {
        if let Some(slot) = opts.pointer_mut(pointer) {
            if slot.as_str().is_some_and(|s| !s.is_empty()) {
                *slot = serde_json::Value::String(REDACTED_SECRET.to_string());
            }
        }
    }
}

/// [`redact_north_opts_secrets`] 的逆操作：占位符回填旧值，其余原样保留。
pub(crate) fn restore_north_opts_secrets(old: &serde_json::Value, new: &mut serde_json::Value) {
    for pointer in gateway_core::config::NORTH_OPTS_SECRET_POINTERS {
        let is_placeholder = new
            .pointer(pointer)
            .and_then(|v| v.as_str())
            .is_some_and(is_redacted_secret);
        if !is_placeholder {
            continue;
        }
        if let Some(orig) = old.pointer(pointer).and_then(|v| v.as_str()) {
            if let Some(slot) = new.pointer_mut(pointer) {
                *slot = serde_json::Value::String(orig.to_string());
            }
        }
    }
}

/// 保存前把 new 中被脱敏的敏感字段还原为 old 的实际值。
///
/// 字段集合与 `system::handlers::config::redact_config_secrets` 共用唯一来源
/// [`gateway_core::config::sensitive_field_paths`]（静态路径）；`webhook.headers`
/// 是动态键 Map，两侧均按 [`gateway_core::config::SENSITIVE_SECRET_HEADERS_PATH`]
/// 逐键处理。新增含密字段时只改清单，并由本模块的 round-trip 测试守护两侧覆盖一致。
pub(crate) fn restore_redacted_secrets(old: &GatewayConfig, new: &mut GatewayConfig) {
    if let (Some(o), Some(n)) = (&old.web, &mut new.web) {
        if is_redacted_secret(&n.api_token) {
            n.api_token = o.api_token.clone();
        }
        if is_redacted_secret(&n.password_hash) {
            n.password_hash = o.password_hash.clone();
        }
    }
    restore_secret_opt(&old.mqtt.username, &mut new.mqtt.username);
    restore_secret_opt(&old.mqtt.password, &mut new.mqtt.password);
    // Bug: webhook.headers 逐项脱敏（见 system::handlers::config::redact_config_secrets），
    // 保存时按键还原：键名保留，值为占位符即回填旧值；旧配置无此键则保持前端原样输入。
    if let (Some(o), Some(n)) = (&old.webhook, &mut new.webhook) {
        for (name, v) in n.headers.iter_mut() {
            if is_redacted_secret(v) {
                if let Some(orig) = o.headers.get(name) {
                    *v = orig.clone();
                }
            }
        }
    }
    // P0-3: buses[].opcua 凭据按 **port_name** 匹配还原（数组下标在前端增删总线后不稳定）。
    // 匹配不到同名旧总线时退回同下标旧项，避免前端仅调整顺序时凭据被占位符覆盖；
    // 两者都找不到（新增总线却回传占位符）则保持输入，交由校验/用户修正。
    for (i, bus) in new.buses.iter_mut().enumerate() {
        let Some(new_opcua) = bus.opcua.as_mut() else {
            continue;
        };
        let old_opcua = old
            .buses
            .iter()
            .find(|b| b.port_name == bus.port_name)
            .or_else(|| old.buses.get(i))
            .and_then(|b| b.opcua.as_ref());
        let Some(old_opcua) = old_opcua else {
            continue;
        };
        restore_secret_opt(&old_opcua.username, &mut new_opcua.username);
        restore_secret_opt(&old_opcua.password, &mut new_opcua.password);
    }
    // 北向目标 / 预设：`opts` 凭据按名称匹配还原（数组下标随前端排序不稳定）；
    // 名称匹配不到时退回同下标旧项，避免仅调整顺序时凭据被占位符覆盖。
    for (i, t) in new.north_targets.iter_mut().enumerate() {
        let old_opts = old
            .north_targets
            .iter()
            .find(|o| o.name == t.name)
            .or_else(|| old.north_targets.get(i))
            .map(|o| o.opts.clone());
        if let Some(old_opts) = old_opts {
            restore_north_opts_secrets(&old_opts, &mut t.opts);
        }
    }
    for (i, p) in new.north_presets.iter_mut().enumerate() {
        let old_opts = old
            .north_presets
            .iter()
            .find(|o| !p.id.is_empty() && o.id == p.id)
            .or_else(|| old.north_presets.get(i))
            .map(|o| o.opts.clone());
        if let Some(old_opts) = old_opts {
            restore_north_opts_secrets(&old_opts, &mut p.opts);
        }
    }
}

/// 纯判定：还原脱敏后系统级凭据字段是否发生变更（便于无 AppState 单测）。
fn system_secrets_changed(old: &GatewayConfig, effective: &GatewayConfig) -> bool {
    match (&old.web, &effective.web) {
        (Some(o), Some(n)) => {
            o.api_token != n.api_token
                || o.password_hash != n.password_hash
                || o.allow_anon_read != n.allow_anon_read
        }
        // web 段整体增删属结构性变更
        (None, Some(_)) | (Some(_), None) => true,
        (None, None) => false,
    }
}

/// 系统级凭据字段变更的主 token 门禁（P0 提权修复）。
///
/// 背景：「整份配置替换」入口（POST /api/config、版本回滚）会把请求体里的
/// `web` 段原样落盘。调用方可构造请求把 `web.api_token`
/// 改成自己知道的值，等价于自造管理员凭据——完全绕过「只有主 token 是管理员」
/// 的模型。
///
/// 判定必须在 [`restore_redacted_secrets`] **之后**：前端回传 "********" 是
/// 「未改动」而非变更，否则每次普通保存都会被误判为提权。
pub(crate) fn ensure_system_secrets_allowed(
    state: &Arc<AppState>,
    headers: &axum::http::HeaderMap,
    old: &GatewayConfig,
    new: &GatewayConfig,
) -> Result<(), ApiError> {
    use crate::web::middleware::{api_token, extract_token_from_headers, token_matches};

    let mut effective = new.clone();
    restore_redacted_secrets(old, &mut effective);

    if !system_secrets_changed(old, &effective) {
        return Ok(());
    }

    let provided = extract_token_from_headers(headers)
        .ok_or_else(|| ApiError::unauthorized("missing api token"))?;
    if !token_matches(&provided, &api_token(state)) {
        state.platform.audit.log(
            "config.system_secrets_denied",
            "gateway",
            "config:write attempted to change web.api_token / password_hash / allow_anon_read",
            "api",
        );
        return Err(ApiError {
            status: axum::http::StatusCode::FORBIDDEN,
            code: codes::SENSITIVE_FIELD_DENIED,
            message: "changing system credentials requires the primary api token".to_string(),
            details: None,
        });
    }
    state.platform.audit.log(
        "config.system_secrets_changed",
        "gateway",
        "web credentials changed with primary token",
        "api",
    );
    Ok(())
}

/// 整份替换路径（A5 / E 批 / ROI-12）：expand → prepare → save → commit → store → notify，
/// 返回 `(热重载说明列表, 实际生效配置)`。
///
/// 事务式顺序：prepare 阶段零副作用且可失败（校验/预构建失败直接返回，磁盘与运行态均未改）；
/// 落盘成功后 commit 做内存交换。commit 阶段（仅串口重新打开）失败时回写旧配置让磁盘一起退回；
/// 回写也失败才退化为「磁盘已新、运行态仍旧」，并在错误消息里说明需重启生效。
///
/// 返回的第二个元素是**还原脱敏占位后的真实配置**（即真正落盘/生效的那份）。
/// 调用方（版本快照 / 变更判定 / 审计）必须用它，绝不能再用入参 `new`：
/// 前端可能原样回传 `GET /api/config` 的 `"********"` 占位值，若拿入参做快照
/// 会把占位串当作凭据落库（回滚时读到错误凭据），也会因占位值 != 旧值而误报「已变更」。
///
/// D-06：本函数是**唯一**的用户配置写回路径（整份替换 / 增量编辑 / 元数据变更共用）。
pub(crate) async fn persist_then_apply(
    state: &Arc<AppState>,
    old: &GatewayConfig,
    new: &GatewayConfig,
) -> Result<(ReloadOutcome, GatewayConfig), ApiError> {
    persist_then_apply_inner(state, old, new, true).await
}

/// 从磁盘重新加载配置：跳过“新增 DI 重复”门禁。
///
/// 磁盘文件可能包含升级前的历史重复项，现场手工修复后也需要能重载；
/// 不能因为旧运行快照缺少这些点位，就把它们误判成这次 API 新写入。
/// 配置体检仍会报告现存重复，新的 API 写入也仍会逐项拒绝。
pub(crate) async fn persist_then_apply_disk_reload(
    state: &Arc<AppState>,
    old: &GatewayConfig,
    new: &GatewayConfig,
) -> Result<(ReloadOutcome, GatewayConfig), ApiError> {
    persist_then_apply_inner(state, old, new, false).await
}

/// 北向目标 → mqtt/webhook 映射触发条件（加载/体检/保存统一口径）：
/// 目标列表有变化，或存在启用中的目标（启用目标才是运行节权威来源）。
fn should_apply_north_target_mapping(old: &GatewayConfig, new: &GatewayConfig) -> bool {
    old.north_targets != new.north_targets || new.north_targets.iter().any(|t| t.on)
}

async fn persist_then_apply_inner(
    state: &Arc<AppState>,
    old: &GatewayConfig,
    new: &GatewayConfig,
    check_data_id_conflicts: bool,
) -> Result<(ReloadOutcome, GatewayConfig), ApiError> {
    // P0-2：先还原脱敏占位值，校验/热重载/落盘看到的都是真实值。
    let mut new = new.clone();
    restore_redacted_secrets(old, &mut new);
    // 整份配置保存同样可能改动 north_targets（非北向页专用接口）：
    // 目标列表变化，或存在启用中的目标（启用目标才是 mqtt/webhook 运行节的权威来源，
    // 否则直接编辑 mqtt 分节会与目标页显示不一致）时，按与专用接口/加载/体检
    // 一致的规则重新映射，避免双源漂移。
    if should_apply_north_target_mapping(old, &new) {
        gateway_core::config::apply_effective_north_targets(&mut new);
    }
    // 计数点前移到所有校验之前：进入保存流程即算一次尝试，任何阶段的拒绝都要计入
    // rejected（否则最常见的校验 / 配额 / DI 冲突拒绝既不计 total 也不计 rejected，
    // 看板上的成功率与拒绝原因全是假的）。
    record_reload_attempt(state);
    if let Err(e) = validate_config(&new) {
        record_reload_rejected(state, RejectBucket::Schema);
        return Err(e);
    }
    if let Err(e) = validate_template_expansion(state, &new) {
        record_reload_rejected(state, RejectBucket::Include);
        return Err(e);
    }
    // 契约层如实上报：本次变更哪些分节可在线生效、哪些需重启（基于还原后的真实配置比较）
    let scope = reload_scope(old, &new);
    let expanded = expand_points(state, &new);
    // 跨源（手工点位 + 模板展开）撞名与模板点位的周期/聚合规则同样会丢数，
    // validate_all 看不到模板库，须在此补拦。
    if let Err(e) = validate_expanded_point_set(&expanded, new.points.len(), &new.mqtt, &new.buses)
    {
        record_reload_rejected(state, RejectBucket::Validate);
        return Err(e);
    }
    if let Some(vps) = &new.virtual_points {
        if let Some(first) =
            gateway_core::config::validate_virtual_point_id_collisions(vps, &expanded).first()
        {
            record_reload_rejected(state, RejectBucket::Validate);
            return Err(ApiError::bad_request(first.clone()));
        }
    }
    if check_data_id_conflicts {
        let old_expanded = expand_points(state, old);
        if let Err(e) = ensure_no_increased_data_id_conflicts(old, &new, &old_expanded, &expanded) {
            record_reload_rejected(state, RejectBucket::Validate);
            return Err(e);
        }
    }
    // 停用点位（enabled=false）保留在配置与点表中，但不进入采集调度与北向活跃点集。
    let collect_points: Vec<PointConfig> = expanded.iter().filter(|p| p.enabled).cloned().collect();
    let compiled_alarm_rules =
        gateway_core::engine::alarm_rules::compile_rules(&new.alarm_rules, &collect_points, &new);
    let expanded = collect_points;

    // P1-19：critical section（落盘 + 热重载提交 + 内存快照 store + 北向通知 + 审计）
    // 放进独立 tokio 任务执行。请求 future 被取消（浏览器刷新/反代超时）时，
    // spawn_blocking 写盘不会停止，但原实现后续 commit/store 会随请求被 drop，
    // 造成「磁盘已新、内存/运行态仍旧」的永久分裂；独立任务不随请求取消而中止。
    let state_owned = state.clone();
    let old_owned = old.clone();
    let new_owned = new;
    let task = tokio::spawn(async move {
        let state = &state_owned;
        let old = &old_owned;
        let new = new_owned;

        // ① 抓一份磁盘原始字节：仅 commit 阶段（串口交接）失败时才需要字节级回滚。
        // 不能只靠 `save(old)` 回写：save 会重新序列化并重新加密 secrets，
        // 语义相同但磁盘字节必然变化（同一明文 token 每次密文不同），
        // 会让"本次未保存"在字节层面不成立。
        // ROI-10：读盘改异步，避免同步文件 I/O 占住 tokio worker。
        let disk_before = tokio::fs::read(state.config.config_loader.path())
            .await
            .ok();

        // ② 事务式热重载：prepare（可失败，零副作用）→ 落盘 → commit（内存交换）。
        let save_state = state.clone();
        let save_config = new.clone();
        let notes = match state
            .north
            .gateway
            .apply_config_transaction(
                old,
                &new,
                expanded,
                Box::new(move || {
                    save_state
                        .config
                        .config_loader
                        .save(&save_config)
                        .map_err(|e| e.to_string())
                }),
            )
            .await
        {
            Ok(notes) => {
                record_reload_success(state);
                notes
            }
            Err(ConfigApplyError::Persist(msg)) => {
                // 落盘失败：运行态与磁盘都保持旧配置。
                tracing::error!("config save failed, runtime untouched: {}", msg);
                let err = ApiError::internal(format!("save config failed: {}", msg));
                record_reload_rejected(state, RejectBucket::Other);
                return Err(err);
            }
            Err(ConfigApplyError::Prepare(e)) => {
                // prepare 阶段被拒发生在落盘之前：磁盘仍是旧配置，无需回滚。
                let err: ApiError = e.into();
                record_reload_rejected(state, RejectBucket::Other);
                return Err(err);
            }
            Err(ConfigApplyError::Commit(e)) => {
                // commit 阶段（串口交接）失败：运行态已自愈回滚，但磁盘已是新配置 → 回滚磁盘。
                let err: ApiError = e.into();
                let err = rollback_saved_config(state, old, disk_before.as_deref(), err);
                record_reload_rejected(state, RejectBucket::Other);
                return Err(err);
            }
        };

        // ③ 落盘与热重载都已成功，才让内存快照与新运行态对外可见。
        state.config.store(Arc::new(new.clone()));
        // 运行期副作用：日志级别热重载 / 历史保留天数注入存储层（失败不阻断保存结果）
        if old.logging != new.logging {
            if let Err(e) = gateway_core::engine::logging::set_log_level(&new.logging.level) {
                tracing::warn!("apply logging.level failed ({}): {}", new.logging.level, e);
            }
        }
        if old.queue.retention_days != new.queue.retention_days {
            state
                .south
                .queue
                .set_storage_retention_days(Some(new.queue.retention_days))
                .await;
        }
        if old.alarm_rules != new.alarm_rules {
            gateway_core::engine::alarm_rules::set_compiled_rules(compiled_alarm_rules);
        }
        // D3: 所有配置变更（含用户/密码/分组/资产等元数据）统一落审计。
        state
            .platform
            .audit
            .log("config.update", "gateway", "config update via api", "api");
        Ok((ReloadOutcome::new(notes, scope), new))
    });

    task.await
        .map_err(|e| ApiError::internal(format!("config apply task failed: {e}")))?
}

/// 热重载被拒后把磁盘退回旧配置。
///
/// `disk_before` 是落盘 `new` 之前抓到的原始字节，优先用它做**字节级**回滚，
/// 这样"本次未保存"在磁盘内容上也逐字节成立（`save(old)` 会重新加密 secrets，
/// 密文每次不同）。拿不到旧字节（如首次启动尚无配置文件）时退回 `save(old)`。
///
/// 成功时磁盘与运行态一起回到「本次未保存」，错误消息保持原样（前端按
/// 「配置未被修改」提示）。回写也失败时只能如实说明：磁盘上已是新配置，
/// 重启后会生效——这条消息前端专门识别（`disk holds the new config`）。
fn rollback_saved_config(
    state: &Arc<AppState>,
    old: &GatewayConfig,
    disk_before: Option<&[u8]>,
    err: ApiError,
) -> ApiError {
    let restored = match disk_before {
        Some(bytes) => state.config.config_loader.restore_raw(bytes),
        None => state.config.config_loader.save(old),
    };
    match restored {
        Ok(()) => {
            tracing::warn!(
                "config reload rejected after disk save; disk rolled back to previous config: {}",
                err.message
            );
            err
        }
        Err(re) => {
            tracing::error!(
                "config reload rejected after disk save, and rollback failed too: {}; \
                 disk holds the new config, it will take effect after restart",
                re
            );
            ApiError {
                status: err.status,
                code: err.code,
                message: format!(
                    "{} (disk holds the new config; rollback of the previous config failed: {})",
                    err.message, re
                ),
                details: err.details,
            }
        }
    }
}

/// 组装配置口径的活跃点位集（纯函数，不依赖运行态）。
///
#[cfg(test)]
mod tests;
