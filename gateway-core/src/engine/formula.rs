//! 点位级换算公式（§3.7 formula 字段）
//!
//! 基于 evalexpr crate，支持加减乘除组合运算。
//! 公式中 `raw` 变量表示原始解析值。
//!
//! 示例："raw*0.1-50"
//!
//! # 位置说明
//!
//! 本模块原先位于 `pipeline::formula`，被南向 `south::protocol::common::decode.rs`
//! 消费，构成"协议层 → 处理层"的越层依赖。现上提至 `engine::formula`，
//! 与 [`codec`](super::codec)、[`model`](super::model) 同级：南向与处理层都允许
//! 引用中立层，但中立层不反向依赖任何业务层。
//!
//! 与虚拟点位公式 [`pipeline::vformula`](crate::pipeline::vformula) 刻意不合并——
//! 合并会把点位换算的白名单边界撑破。

use evalexpr::{build_operator_tree, context_map, eval_float_with_context, Value};

use crate::engine::error::{GatewayError, GatewayResult};

/// 公式白名单校验：只允许字符 `0-9 . + - * / ( )`、空白，以及连续的 `raw` 标识符。
fn is_formula_safe(formula: &str) -> bool {
    let bytes = formula.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // 本轮必须至少前进一个字节：白名单扫描没有「原地重试」语义，
        // 索引一旦不动就会无限循环，把调用线程卡死。这里显式兜底，
        // 让异常情况退化成「公式被拒绝」而不是「挂住」。
        let before = i;
        let b = bytes[i];
        if b == b'r' && i + 3 <= bytes.len() && &bytes[i..i + 3] == b"raw" {
            if i + 3 < bytes.len() {
                let next = bytes[i + 3];
                let next_ok = next.is_ascii_whitespace()
                    || matches!(next, b'+' | b'-' | b'*' | b'/' | b'(' | b')');
                if !next_ok {
                    return false;
                }
            }
            i += 3;
        } else {
            let ok = b.is_ascii_digit()
                || matches!(b, b'.' | b'+' | b'-' | b'*' | b'/' | b'(' | b')')
                || b.is_ascii_whitespace();
            if !ok {
                return false;
            }
            i += 1;
        }
        if i <= before {
            return false;
        }
    }
    true
}

/// 公式配置期校验：检查白名单与语法，并用两个探针值试算拦住残缺表达式。
///
/// 运行期 [`apply_formula`] 失败会静默回退 `scale*raw+offset` 并逐点刷 warn；
/// 若不在保存/启动阶段拦截，拼错的公式一样能落盘，但上送的是未换算的原始值。
/// `build_operator_tree` 会放过 `"raw*"` 这类残缺表达式（解析树能构造、求值必失败），
/// 所以再用非特殊探针值试算；合法公式几乎不可能在两个探针上都恰好无定义。
pub fn validate_formula_syntax(formula: &str) -> GatewayResult<()> {
    if !is_formula_safe(formula) {
        return Err(GatewayError::Formula(format!(
            "formula rejected by allowlist (only digits and +-*/() with 'raw' are allowed): {}",
            formula
        )));
    }
    build_operator_tree(formula)
        .map_err(|e| GatewayError::Formula(format!("formula syntax error ({}): {}", formula, e)))?;
    const PROBES: [f64; 2] = [1.37, 2.19];
    if PROBES
        .iter()
        .any(|&raw| apply_formula(formula, raw).is_ok())
    {
        return Ok(());
    }
    Err(GatewayError::Formula(format!(
        "formula syntax or arithmetic error ({}): 无法完成求值",
        formula
    )))
}

#[cfg_attr(feature = "tracing", tracing::instrument(skip_all, level = "debug"))]
pub fn apply_formula(formula: &str, raw: f64) -> GatewayResult<f64> {
    if !is_formula_safe(formula) {
        return Err(GatewayError::Formula(format!(
            "formula rejected by allowlist (only digits and +-*/() with 'raw' are allowed): {}",
            formula
        )));
    }

    let context = context_map! {
        "raw" => Value::Float(raw),
    }
    .map_err(|e| GatewayError::Formula(format!("formula context error: {}", e)))?;

    let result = eval_float_with_context(formula, &context)
        .map_err(|e| GatewayError::Formula(format!("formula eval error ({}): {}", formula, e)))?;

    if !result.is_finite() {
        return Err(GatewayError::Formula(format!(
            "formula produced non-finite result (raw={}, formula={}): {}",
            raw, formula, result
        )));
    }

    Ok(result)
}

#[cfg(test)]
mod tests;
