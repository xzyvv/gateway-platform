use std::time::{SystemTime, UNIX_EPOCH};

use super::{CommandResponse, CommandResultItem};
use crate::engine::write::{PointWriteResult, WriteOutcome, WriteRequest};

/// 逐点结果码：被拒写优先用稳定拒绝原因，其次按三态结果归类。
fn result_code(result: &PointWriteResult) -> &'static str {
    if let Some(reason) = result.reject {
        return match reason {
            crate::engine::write::RejectReason::NotFound => "NOT_FOUND",
            crate::engine::write::RejectReason::NotWritable => "NOT_WRITABLE",
            crate::engine::write::RejectReason::OutOfRange => "OUT_OF_RANGE",
            crate::engine::write::RejectReason::NoCollector => "NO_COLLECTOR",
        };
    }
    match result.outcome {
        WriteOutcome::Ok => "OK",
        WriteOutcome::Failed => "WRITE_FAILED",
        WriteOutcome::Uncertain => "WRITE_UNCERTAIN",
    }
}

/// 组装逐点写结果响应：status=ok / partial / failed，results 与请求 writes 严格一一对应。
///
/// 执行器返回数量少于 writes 时，缺失项补为 uncertain（RESULT_MISSING），
/// 不能静默省略——否则调用方可能误判“全部处理完成”。
pub(super) fn build_write_response(
    request_id: &str,
    gateway_id: &str,
    operation: &str,
    writes: &[WriteRequest],
    results: Vec<PointWriteResult>,
    received_at_ms: u64,
    completed_at_ms: u64,
) -> CommandResponse {
    let mut items = Vec::with_capacity(writes.len().max(results.len()));
    let mut results_iter = results.into_iter();
    let mut ok = 0usize;
    let mut uncertain = 0usize;
    let mut failed = 0usize;

    for write in writes {
        let Some(result) = results_iter.next() else {
            uncertain += 1;
            items.push(CommandResultItem {
                point_id: write.id.clone(),
                outcome: WriteOutcome::Uncertain.as_str().to_string(),
                code: "RESULT_MISSING".to_string(),
                retryable: false,
                value: write.value,
                message: Some("执行器未返回该点位结果，写入结果未知".to_string()),
                readback: None,
                verified: None,
            });
            continue;
        };

        let outcome = result.outcome.as_str();
        let code = result_code(&result);
        // 仅真正下发后明确失败才可自动重试；未下发的拒绝（点位不存在/不可写/越界/无 collector）
        // 属于永久性错误，需先修正配置或取值，标记 retryable=true 会诱发无效重试风暴。
        let retryable = result.reject.is_none() && matches!(result.outcome, WriteOutcome::Failed);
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
        let id = if result.point_id.is_empty() {
            write.id.clone()
        } else {
            result.point_id
        };
        items.push(CommandResultItem {
            point_id: id,
            outcome: outcome.to_string(),
            code: code.to_string(),
            retryable,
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
            format!(
                "写入结果未知（失败 {failed}，结果未知 {uncertain}，共 {total}）；请先读回核实，不要自动重试"
            ),
        )
    } else {
        (
            "failed",
            "WRITE_FAILED",
            format!("写入失败（失败 {failed}，共 {total}）"),
        )
    };
    CommandResponse {
        version: 2,
        request_id: request_id.to_string(),
        gateway_id: gateway_id.to_string(),
        operation: operation.to_string(),
        status: status.to_string(),
        code: code.to_string(),
        message,
        results: items,
        received_at_ms,
        completed_at_ms,
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
