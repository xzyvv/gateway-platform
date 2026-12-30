//! MQTT 反向控制响应组装、幂等指纹与时间工具（从 command.rs 拆出，控制单文件行数）。

use std::time::{SystemTime, UNIX_EPOCH};

use super::{CommandResponse, CommandResultItem};
use crate::engine::write::{PointWriteResult, WriteOutcome, WriteRequest};

/// 组装逐点写结果响应：status=ok / partial / failed，results 保持入参顺序。
pub(super) fn build_write_response(
    request_id: &str,
    gw_id: &str,
    op: &str,
    writes: &[WriteRequest],
    results: Vec<PointWriteResult>,
    now: u64,
) -> CommandResponse {
    let mut items = Vec::with_capacity(results.len().max(writes.len()));
    let mut ok = 0usize;
    let mut uncertain = 0usize;
    let mut failed = 0usize;
    for (idx, result) in results.into_iter().enumerate() {
        let fallback = writes.get(idx);
        let id = if result.point_id.is_empty() {
            fallback.map(|w| w.id.clone()).unwrap_or_default()
        } else {
            result.point_id.clone()
        };
        let outcome = result.outcome.as_str();
        match result.outcome {
            WriteOutcome::Ok => ok += 1,
            WriteOutcome::Uncertain => uncertain += 1,
            WriteOutcome::Failed => failed += 1,
        }
        let message = match (result.reject, result.message) {
            (Some(reason), Some(msg)) => Some(format!("{}: {msg}", reason.as_str())),
            (Some(reason), None) => Some(reason.as_str().to_string()),
            (None, msg) => msg,
        };
        items.push(CommandResultItem {
            id,
            outcome: outcome.to_string(),
            value: result.value,
            message,
            readback: result.readback,
            verified: result.verified,
        });
    }
    let total = items.len();
    let (status, code, message) = if total > 0 && ok == total {
        ("ok", "OK", format!("全部写入成功（{ok}/{total}）"))
    } else if ok > 0 {
        (
            "partial",
            "PARTIAL",
            format!("部分成功（成功 {ok}，失败 {failed}，结果未知 {uncertain}，共 {total}）"),
        )
    } else if uncertain > 0 {
        (
            "failed",
            "WRITE_UNCERTAIN",
            format!("写入结果未知（失败 {failed}，结果未知 {uncertain}，共 {total}）；请先读回核实，不要自动重试"),
        )
    } else {
        (
            "failed",
            "WRITE_FAILED",
            format!("写入失败（失败 {failed}，共 {total}）"),
        )
    };
    CommandResponse {
        version: 1,
        request_id: request_id.to_string(),
        gw_id: gw_id.to_string(),
        op: op.to_string(),
        status: status.to_string(),
        code: code.to_string(),
        message,
        results: items,
        ts: now,
    }
}

/// 幂等指纹：同一 idempotency_key 只允许对应同一组写入内容与操作员；
/// 数值按 IEEE754 位模式编码，避免不同写法/精度比较漂移。
pub(super) fn idempotency_fingerprint(writes: &[WriteRequest], operator: &str) -> String {
    let mut out = String::with_capacity(operator.len() + writes.len() * 32 + 8);
    out.push_str(operator);
    out.push('\u{1f}');
    for w in writes {
        out.push_str(&w.id);
        out.push('=');
        out.push_str(&format!("{:016x}", w.value.to_bits()));
        out.push(';');
    }
    out
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
