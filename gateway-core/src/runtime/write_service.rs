//! 写操作统一执行器（ROI-35）
//!
//! **所有写入口（Web 单写 / Web 批写）都只经过这里**。此前多处各写一套：
//! 范围校验与读回核实口径不一，被拒写不落审计、不计数，审计 detail 前缀各写各的
//! （DD-33/34/35/36）。
//!
//! 本模块不持有运行态：点位表、collector 表、指标、审计全部由调用方传入，
//! 因此 Web 层可以继续用配置里的点位 + mock collector。
//!
//! 这里的职责：
//! 1. `writable` 白名单 + `write_min/write_max` 范围校验（越界不下发）；
//! 2. 三态写语义（[`WriteOutcome`]），`Uncertain` 时读回核实；
//! 3. **每一条**结果都落审计 + 计数（含被拒的写），detail 用统一格式；
//! 4. 审计 `source` 取真实操作人（[`WriteContext::audit_source`]）。

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use crate::config::PointConfig;
use crate::engine::audit::AuditLog;
use crate::engine::metrics::Metrics;
use crate::engine::model::Quality;
use crate::engine::write::{
    write_audit_detail, write_error_message, write_readback_matches, PointWriteResult,
    RejectReason, WriteContext, WriteMode, WriteOutcome, WriteRequest,
};
use crate::south::protocol::decode::{readback_quant_step_at, reverse_convert};
use crate::south::protocol::{Collector, CollectorError};

/// 执行一批写请求，返回与入参**等长且逐位对应**的结果。
///
/// 单写模式（[`WriteMode::Single`]）要求恰好一条；被拒项以
/// [`PointWriteResult::reject`] 标明，由调用方决定 HTTP/OPC UA 映射。
pub async fn execute_writes(
    points: &[PointConfig],
    collectors: &HashMap<String, Arc<dyn Collector>>,
    metrics: &Metrics,
    audit: &AuditLog,
    writes: &[WriteRequest],
    mode: WriteMode,
    ctx: &WriteContext,
) -> Vec<PointWriteResult> {
    if writes.is_empty() {
        return Vec::new();
    }
    if mode == WriteMode::Single {
        return vec![execute_single(points, collectors, metrics, audit, &writes[0], ctx).await];
    }
    execute_batch(points, collectors, metrics, audit, writes, ctx).await
}

/// 写入前置校验拒绝信息（单写与批写共用）。
///
/// 只保留审计/响应需要的点位摘要字段，避免在 `Result::Err` 中携带整个
/// `PointConfig` 触发 `clippy::result_large_err`。
struct WriteRejection {
    point_id: String,
    point_name: Option<String>,
    device_id: Option<String>,
    bus: String,
    reason: RejectReason,
    message: String,
}

impl WriteRejection {
    fn not_found(id: &str) -> Self {
        Self {
            point_id: id.to_string(),
            point_name: None,
            device_id: None,
            bus: String::new(),
            reason: RejectReason::NotFound,
            message: format!("point {id} not found"),
        }
    }

    fn for_point(point: &PointConfig, reason: RejectReason, message: String) -> Self {
        Self {
            point_id: point.id.clone(),
            point_name: point.name.clone(),
            device_id: point.device_id.clone(),
            bus: point.bus.clone(),
            reason,
            message,
        }
    }

    fn no_collector(point: &PointConfig, bus: &str) -> Self {
        Self::for_point(
            point,
            RejectReason::NoCollector,
            format!("collector for bus {bus} not found"),
        )
    }
}

/// 写入前置校验唯一判定点：点位存在、写入白名单、公式可逆、量程范围。
///
/// 单写与批写共用，保证同一非法请求在两个入口得到相同拒绝原因与文案。
/// collector 可用性不在此检查（批写需按 bus 分组后再判定）。
fn validate_point_write(
    points: &[PointConfig],
    w: &WriteRequest,
) -> Result<PointConfig, Box<WriteRejection>> {
    let Some(point) = points.iter().find(|p| p.id == w.id) else {
        return Err(Box::new(WriteRejection::not_found(&w.id)));
    };
    // S11: 写入白名单——未标记 writable 的点位拒绝写入。
    if !point.writable {
        return Err(Box::new(WriteRejection::for_point(
            point,
            RejectReason::NotWritable,
            whitelist_message(point),
        )));
    }
    // ROI-66：自定义公式无法反推原始值，静默按 scale/offset 反算会写错值；
    // 仅内置可逆预设公式允许写入，其余在入口直接拒绝、不下发。
    if let Some(message) = formula_write_error(point) {
        return Err(Box::new(WriteRejection::for_point(
            point,
            RejectReason::NotWritable,
            message,
        )));
    }
    // ROI-06（W-1）：越界直接拒绝，不下发到设备。
    if let Some(message) = point.write_range_error(w.value) {
        return Err(Box::new(WriteRejection::for_point(
            point,
            RejectReason::OutOfRange,
            message,
        )));
    }
    // 公式可逆预设仍可能因当前值定义域不满足（如指数公式负底数）无法反推；
    // 在下发前拦截，避免协议层拿到 NaN 原始值。
    if let Some(message) = formula_reverse_value_error(point, w.value) {
        return Err(Box::new(WriteRejection::for_point(
            point,
            RejectReason::OutOfRange,
            message,
        )));
    }
    Ok(point.clone())
}

/// 统一的失败/未知结果构造（避免各分支手工拼装 PointWriteResult 字段）。
#[derive(Default)]
struct WriteResultExtras {
    message: Option<String>,
    quality: Option<Quality>,
    readback: Option<f64>,
    verified: Option<bool>,
}

fn build_write_result(
    point: Option<&PointConfig>,
    point_id: &str,
    value: f64,
    outcome: WriteOutcome,
    extras: WriteResultExtras,
) -> PointWriteResult {
    let (point_name, device_id, bus) = match point {
        Some(p) => (p.name.clone(), p.device_id.clone(), p.bus.clone()),
        None => (None, None, String::new()),
    };
    PointWriteResult {
        point_id: point_id.to_string(),
        point_name,
        device_id,
        bus,
        value,
        outcome,
        message: extras.message,
        quality: extras.quality,
        readback: extras.readback,
        verified: extras.verified,
        reject: None,
    }
}

/// 写入审计与指标记录（单写/批写共用，参数收敛以移除 too_many_arguments 豁免）。
struct WriteAudit<'a> {
    audit: &'a AuditLog,
    metrics: &'a Metrics,
    ctx: &'a WriteContext,
}

impl<'a> WriteAudit<'a> {
    fn new(audit: &'a AuditLog, metrics: &'a Metrics, ctx: &'a WriteContext) -> Self {
        Self {
            audit,
            metrics,
            ctx,
        }
    }

    fn record(
        &self,
        point: &PointConfig,
        value: f64,
        outcome: WriteOutcome,
        message: Option<&str>,
    ) {
        self.metrics
            .record_point_write(matches!(outcome, WriteOutcome::Ok) && message.is_none());
        let name = point.name.clone().unwrap_or_else(|| point.id.clone());
        let detail = audit_detail_with_generation(&name, value, outcome, message, self.ctx);
        let target = point.device_id.clone().unwrap_or_else(|| point.bus.clone());
        self.audit
            .log("point.write", &target, &detail, self.ctx.audit_source());
    }

    fn reject(&self, value: f64, rejection: WriteRejection) -> PointWriteResult {
        self.metrics.record_point_write(false);
        let name = rejection
            .point_name
            .clone()
            .unwrap_or_else(|| rejection.point_id.clone());
        let detail = audit_detail_with_generation(
            &name,
            value,
            WriteOutcome::Failed,
            Some(&rejection.message),
            self.ctx,
        );
        let target = rejection
            .device_id
            .clone()
            .or_else(|| (!rejection.bus.is_empty()).then(|| rejection.bus.clone()))
            .unwrap_or_else(|| rejection.point_id.clone());
        self.audit
            .log("point.write", &target, &detail, self.ctx.audit_source());
        PointWriteResult::rejected(
            &rejection.point_id,
            rejection.point_name,
            rejection.device_id,
            rejection.bus,
            value,
            rejection.reason,
            rejection.message,
        )
    }
}

/// 单点读回核实结果（写后校验与结果未知读回共用）。
struct ProbeResult {
    readback: Option<f64>,
    quality: Option<Quality>,
    matched: bool,
    note: String,
}

async fn probe_point_readback(
    collector: &Arc<dyn Collector>,
    point: &PointConfig,
    written: f64,
) -> ProbeResult {
    let budget = collector.batch_timeout_budget_for(std::slice::from_ref(point));
    match tokio::time::timeout(budget, collector.read(point)).await {
        Ok(Ok(dp)) => {
            if matches!(dp.quality, Quality::Good) {
                if write_readback_matches(written, dp.value, readback_quant_step_at(point, written))
                {
                    ProbeResult {
                        readback: Some(dp.value),
                        quality: Some(dp.quality),
                        matched: true,
                        note: String::new(),
                    }
                } else {
                    ProbeResult {
                        readback: Some(dp.value),
                        quality: Some(dp.quality),
                        matched: false,
                        note: format!(
                            "读回值 {} 与写入值 {} 不一致，仍无法确认写入是否生效",
                            dp.value, written
                        ),
                    }
                }
            } else {
                ProbeResult {
                    readback: None,
                    quality: Some(dp.quality),
                    matched: false,
                    note: format!(
                        "读回质量非 Good（{:?}），仍无法确认写入是否生效",
                        dp.quality
                    ),
                }
            }
        }
        Ok(Err(e)) => ProbeResult {
            readback: None,
            quality: Some(e.to_quality()),
            matched: false,
            note: format!("读回核实失败（{e}），仍无法确认写入是否生效"),
        },
        Err(_) => ProbeResult {
            readback: None,
            quality: None,
            matched: false,
            note: format!("读回核实超时（预算 {budget:?}），仍无法确认写入是否生效"),
        },
    }
}

async fn execute_single(
    points: &[PointConfig],
    collectors: &HashMap<String, Arc<dyn Collector>>,
    metrics: &Metrics,
    audit: &AuditLog,
    w: &WriteRequest,
    ctx: &WriteContext,
) -> PointWriteResult {
    let write_audit = WriteAudit::new(audit, metrics, ctx);
    let point = match validate_point_write(points, w) {
        Ok(point) => point,
        Err(rejection) => return write_audit.reject(w.value, *rejection),
    };
    let Some(collector) = collectors.get(&point.bus).cloned() else {
        let rejection = WriteRejection::no_collector(&point, &point.bus);
        return write_audit.reject(w.value, rejection);
    };

    match collector.write(&point, w.value).await {
        Ok(()) => {
            // 点位配置 verify_readback=true 时，由后端在写成功后读回并按量化容差
            // 比对；不一致/读回失败升级为 Uncertain（禁止盲目重试），不假装成功。
            if point.verify_readback {
                let probe = probe_point_readback(&collector, &point, w.value).await;
                if probe.matched {
                    tracing::info!(
                        point = %point.id,
                        value = w.value,
                        readback = ?probe.readback,
                        "写后校验通过：读回值与写入值一致"
                    );
                    write_audit.record(&point, w.value, WriteOutcome::Ok, None);
                    return ok_result_with(&point, w.value, probe.readback, Some(true));
                }
                let message = format!("写入成功但写后校验未通过；{}", probe.note);
                write_audit.record(&point, w.value, WriteOutcome::Uncertain, Some(&message));
                return build_write_result(
                    Some(&point),
                    &point.id,
                    w.value,
                    WriteOutcome::Uncertain,
                    WriteResultExtras {
                        message: Some(message),
                        quality: probe.quality,
                        readback: probe.readback,
                        verified: Some(false),
                    },
                );
            }
            write_audit.record(&point, w.value, WriteOutcome::Ok, None);
            ok_result(&point, w.value)
        }
        Err(e) => {
            let outcome = e.write_outcome();
            let mut message = write_error_message(&e.to_string(), outcome);
            let quality = Some(e.to_quality());
            let mut readback = None;
            let mut verified = None;

            // G-03：写结果未知时读回核实。只有读到**同样的值**才判定写已生效；
            // 读到不同值或读不到，都保持「结果未知」。
            // 预算与调度/批量读回同一口径（点位 timeout_ms × 3，钳制 [5s, 60s]），
            // 避免慢设备按固定 5s 被提前判超时。
            if outcome.is_uncertain() {
                let probe = probe_point_readback(&collector, &point, w.value).await;
                if probe.matched {
                    tracing::info!(
                        point = %point.id,
                        value = w.value,
                        readback = ?probe.readback,
                        "写结果未知，读回值与写入值一致，判定写入已生效"
                    );
                    write_audit.record(&point, w.value, WriteOutcome::Ok, None);
                    return ok_result_with(&point, w.value, probe.readback, Some(true));
                }
                readback = probe.readback;
                verified = Some(false);
                message = format!("{message}；{}", probe.note);
            }

            write_audit.record(&point, w.value, outcome, Some(&message));
            build_write_result(
                Some(&point),
                &point.id,
                w.value,
                outcome,
                WriteResultExtras {
                    message: Some(message),
                    quality,
                    readback,
                    verified,
                },
            )
        }
    }
}

async fn execute_batch(
    points: &[PointConfig],
    collectors: &HashMap<String, Arc<dyn Collector>>,
    metrics: &Metrics,
    audit: &AuditLog,
    writes: &[WriteRequest],
    ctx: &WriteContext,
) -> Vec<PointWriteResult> {
    let mut results: Vec<Option<PointWriteResult>> = (0..writes.len()).map(|_| None).collect();
    let write_audit = WriteAudit::new(audit, metrics, ctx);

    // 按 bus 分组（组内保持入参下标顺序），同总线点位一次 write_multi 下发；
    // 前置校验与单写共用 validate_point_write，拒绝原因/文案保持一致。
    let mut by_bus: BTreeMap<String, Vec<(usize, PointConfig)>> = BTreeMap::new();
    for (i, w) in writes.iter().enumerate() {
        match validate_point_write(points, w) {
            Ok(point) => by_bus
                .entry(point.bus.clone())
                .or_default()
                .push((i, point)),
            Err(rejection) => {
                results[i] = Some(write_audit.reject(w.value, *rejection));
            }
        }
    }

    for (bus_name, group) in by_bus {
        let Some(collector) = collectors.get(&bus_name).cloned() else {
            for (i, p) in &group {
                let rejection = WriteRejection::no_collector(p, &bus_name);
                results[*i] = Some(write_audit.reject(writes[*i].value, rejection));
            }
            continue;
        };

        let pairs: Vec<(&PointConfig, f64)> =
            group.iter().map(|(i, p)| (p, writes[*i].value)).collect();
        let mut outcomes = collector.write_multi(&pairs).await;
        // 批量结果契约：write_multi 必须返回与入参等长且逐位对应的结果。
        // 不足时不能静默丢弃（否则响应缺项、不落审计、违反 HTTP 契约），
        // 缺失项按「结果未知」补齐并尝试读回核实；多余项截断并告警。
        let expected = group.len();
        let returned = outcomes.len();
        if returned != expected {
            tracing::error!(
                bus = %bus_name,
                expected,
                returned,
                "collector write_multi returned mismatched result count"
            );
            if outcomes.len() > expected {
                outcomes.truncate(expected);
            }
            while outcomes.len() < expected {
                outcomes.push(Err(CollectorError::WriteUncertain(format!(
                    "collector write_multi returned {returned} results for {expected} batched writes; missing item treated as uncertain"
                ))));
            }
        }

        // 需要读回核实的条目先挂起（写结果未知 + 写成功但配置了 verify_readback），
        // 等本轮写完再统一批量读回一次，少占总线时隙。
        enum ProbeKind {
            Uncertain,
            Verify,
        }
        struct PendingProbe {
            idx: usize,
            point: PointConfig,
            value: f64,
            kind: ProbeKind,
            item: Option<PointWriteResult>,
        }
        let mut pending: Vec<PendingProbe> = Vec::new();

        for ((i, p), outcome) in group.iter().zip(outcomes) {
            let value = writes[*i].value;
            match outcome {
                Ok(()) => {
                    if p.verify_readback {
                        pending.push(PendingProbe {
                            idx: *i,
                            point: p.clone(),
                            value,
                            kind: ProbeKind::Verify,
                            item: None,
                        });
                    } else {
                        write_audit.record(p, value, WriteOutcome::Ok, None);
                        results[*i] = Some(ok_result(p, value));
                    }
                }
                Err(e) => {
                    let write_outcome = e.write_outcome();
                    let message = write_error_message(&e.to_string(), write_outcome);
                    let item = build_write_result(
                        Some(p),
                        &p.id,
                        value,
                        write_outcome,
                        WriteResultExtras {
                            message: Some(message),
                            quality: Some(e.to_quality()),
                            readback: None,
                            verified: None,
                        },
                    );
                    if write_outcome.is_uncertain() {
                        pending.push(PendingProbe {
                            idx: *i,
                            point: p.clone(),
                            value,
                            kind: ProbeKind::Uncertain,
                            item: Some(item),
                        });
                    } else {
                        write_audit.record(p, value, write_outcome, item.message.as_deref());
                        results[*i] = Some(item);
                    }
                }
            }
        }

        // G-03 + 写后校验：统一读回核实（批量读）。
        if !pending.is_empty() {
            let probe_points: Vec<PointConfig> = pending.iter().map(|p| p.point.clone()).collect();
            // 预算口径与调度单点读回一致：考虑点位 timeout_ms，而不是只看点位个数。
            let budget = collector.batch_timeout_budget_for(&probe_points);
            let readbacks = tokio::time::timeout(budget, collector.read_batch(&probe_points)).await;

            let mut values: Vec<Option<f64>> = vec![None; pending.len()];
            let mut qualities: Vec<Option<Quality>> = vec![None; pending.len()];
            let mut probe_notes: Vec<Option<String>> = vec![None; pending.len()];
            let mut readback_timed_out = false;
            match readbacks {
                Err(_) => {
                    readback_timed_out = true;
                }
                Ok(list) => {
                    for (idx, r) in list.into_iter().enumerate() {
                        if idx >= values.len() {
                            break;
                        }
                        match r {
                            Ok(dp) if matches!(dp.quality, Quality::Good) => {
                                values[idx] = Some(dp.value);
                                qualities[idx] = Some(dp.quality);
                            }
                            Ok(dp) => {
                                qualities[idx] = Some(dp.quality);
                                probe_notes[idx] =
                                    Some(format!("读回质量非 Good（{:?}）", dp.quality));
                            }
                            Err(e) => {
                                qualities[idx] = Some(e.to_quality());
                                probe_notes[idx] = Some(format!("读回核实失败（{e}）"));
                            }
                        }
                    }
                }
            }

            for (idx, p) in pending.into_iter().enumerate() {
                let rb = values[idx];
                let matched = rb.is_some_and(|v| {
                    write_readback_matches(p.value, v, readback_quant_step_at(&p.point, p.value))
                });
                if matched {
                    let rb = rb.unwrap_or(p.value);
                    tracing::info!(
                        point = %p.point.id,
                        value = p.value,
                        readback = rb,
                        "读回值与写入值一致，判定写入已生效"
                    );
                    write_audit.record(&p.point, p.value, WriteOutcome::Ok, None);
                    results[p.idx] = Some(ok_result_with(&p.point, p.value, Some(rb), Some(true)));
                    continue;
                }
                let base = match p.kind {
                    ProbeKind::Verify => "写入成功但写后校验未通过".to_string(),
                    ProbeKind::Uncertain => p
                        .item
                        .as_ref()
                        .and_then(|it| it.message.clone())
                        .unwrap_or_default(),
                };
                let note = if let Some(rb) = rb {
                    format!(
                        "读回值 {} 与写入值 {} 不一致，仍无法确认写入是否生效",
                        rb, p.value
                    )
                } else if readback_timed_out {
                    format!("读回核实超时（预算 {budget:?}），仍无法确认写入是否生效")
                } else {
                    format!(
                        "{}，仍无法确认写入是否生效",
                        probe_notes[idx]
                            .take()
                            .unwrap_or_else(|| "读回结果缺失".to_string())
                    )
                };
                let message = format!("{base}；{note}");
                let quality = match p.kind {
                    ProbeKind::Uncertain => p.item.as_ref().and_then(|it| it.quality),
                    ProbeKind::Verify => qualities[idx],
                };
                write_audit.record(&p.point, p.value, WriteOutcome::Uncertain, Some(&message));
                results[p.idx] = Some(build_write_result(
                    Some(&p.point),
                    &p.point.id,
                    p.value,
                    WriteOutcome::Uncertain,
                    WriteResultExtras {
                        message: Some(message),
                        quality,
                        readback: rb,
                        verified: Some(false),
                    },
                ));
            }
        }
    }

    // 每个入参下标都必须有结果：万一遗漏按「结果未知」补齐并记错误日志，
    // 保证返回数组与入参等长且逐位对应（不得静默缩减响应）。
    results
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            r.unwrap_or_else(|| {
                tracing::error!("write_service 漏填结果下标 i={}", i);
                let w = &writes[i];
                build_write_result(
                    None,
                    &w.id,
                    w.value,
                    WriteOutcome::Uncertain,
                    WriteResultExtras {
                        message: Some(
                            "internal error: write result missing for this item; treated as uncertain"
                                .into(),
                        ),
                        quality: Some(Quality::Bad),
                        readback: None,
                        verified: None,
                    },
                )
            })
        })
        .collect()
}

fn ok_result(point: &PointConfig, value: f64) -> PointWriteResult {
    ok_result_with(point, value, None, None)
}

fn ok_result_with(
    point: &PointConfig,
    value: f64,
    readback: Option<f64>,
    verified: Option<bool>,
) -> PointWriteResult {
    PointWriteResult {
        point_id: point.id.clone(),
        point_name: point.name.clone(),
        device_id: point.device_id.clone(),
        bus: point.bus.clone(),
        value,
        outcome: WriteOutcome::Ok,
        message: None,
        quality: None,
        readback,
        verified,
        reject: None,
    }
}

fn whitelist_message(point: &PointConfig) -> String {
    format!(
        "point {} 不在写入白名单中：需在点位配置中将 writable 置为 true 后方可写入",
        point.id
    )
}

/// 公式点位写入限制：仅可逆预设公式允许写入。
///
/// 读路径 `convert_value` 支持完整表达式（可含 `scale`/`offset` 变量），
/// 写路径只对前端内置预设（线性/除法/指数/先偏移再乘）做严格反推；
/// 自定义公式无法保证反推正确，仍在写入口直接拒绝、不下发到设备。
fn formula_write_error(point: &PointConfig) -> Option<String> {
    let formula = point
        .formula
        .as_deref()
        .map(str::trim)
        .filter(|f| !f.is_empty())?;
    if crate::engine::formula::formula_preset(formula).is_some() {
        if point.scale == 0.0 {
            return Some(format!(
                "point {} 配置了公式 {}，但换算倍率为 0，写入无法反推原始值",
                point.id, formula
            ));
        }
        return None;
    }
    Some(format!(
        "point {} 配置了自定义公式 {}，写入无法反推原始值（仅支持线性/除法/指数/先偏移再乘预设公式）",
        point.id, formula
    ))
}

/// 可逆预设公式在具体写入值下仍可能定义域不满足（如指数公式出现负底数），
/// 下发前校验反推结果必须为有限值。
fn formula_reverse_value_error(point: &PointConfig, value: f64) -> Option<String> {
    let formula = point
        .formula
        .as_deref()
        .map(str::trim)
        .filter(|f| !f.is_empty())?;
    let raw = reverse_convert(point, value);
    if raw.is_finite() {
        return None;
    }
    Some(format!(
        "写入值 {value} 无法通过公式 {formula} 反推原始值（请检查底数/指数定义域）"
    ))
}

/// 写审计 detail 的统一格式 + U-4 配置代次后缀。
///
/// 代次只追加在末尾（` [cfg:<n>]`），解析侧（[`crate::engine::write::parse_write_detail`]）
/// 会先剥离再解析，不改变既有三态格式。
fn audit_detail_with_generation(
    name: &str,
    value: f64,
    outcome: WriteOutcome,
    message: Option<&str>,
    ctx: &WriteContext,
) -> String {
    let detail = write_audit_detail(name, value, outcome, message);
    match ctx.config_generation {
        Some(generation) => format!("{detail} [cfg:{generation}]"),
        None => detail,
    }
}

// 写入结果/拒绝的审计与指标记录统一收敛在 `WriteAudit` 方法中（见上）。

#[cfg(test)]
mod tests {
    use super::*;

    /// U-4：写审计 detail 必须带上发起写入时的配置代次。
    #[test]
    fn audit_detail_appends_config_generation() {
        let ctx = WriteContext::new("api").with_config_generation(Some(7));
        let ok = audit_detail_with_generation("温度", 12.5, WriteOutcome::Ok, None, &ctx);
        assert_eq!(ok, "温度=12.5 [cfg:7]");

        let failed = audit_detail_with_generation(
            "温度",
            12.5,
            WriteOutcome::Failed,
            Some("设备拒绝"),
            &ctx,
        );
        assert_eq!(failed, "温度=12.5 [失败: 设备拒绝] [cfg:7]");

        // 解析侧必须剥离代次后缀，值/状态不受影响
        let parsed = crate::engine::write::parse_write_detail(&ok);
        assert_eq!(parsed.value, Some(12.5));
        assert_eq!(parsed.status, crate::engine::write::ParsedWriteStatus::Ok);
    }

    /// 北向（OPC UA）等不提供代次的通道保持原格式，不追加后缀。
    #[test]
    fn audit_detail_omits_generation_when_absent() {
        let ctx = WriteContext::new("opcua");
        let detail = audit_detail_with_generation("温度", 1.0, WriteOutcome::Ok, None, &ctx);
        assert_eq!(detail, "温度=1");
    }
}
