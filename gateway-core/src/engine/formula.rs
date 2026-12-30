//! 点位级换算公式（§3.7 formula 字段）
//!
//! 基于 evalexpr crate，支持加减乘除、幂运算与括号组合。
//! 公式中 `raw` 表示原始解析值，`scale` / `offset` 表示点位配置的换算倍率与偏移量。
//!
//! 示例："raw*0.1-50"、"raw / scale + offset"、"raw ^ scale + offset"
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

/// 点位换算内置的可逆公式预设。
///
/// 前端「计算公式」下拉只提供这几个简单公式；写路径需要反推原始值时，
/// 仅这些已知形状允许写入，自定义公式仍然拒绝（无法保证反推正确）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormulaPreset {
    /// `raw * scale + offset`（等价于不配置 formula 的线性换算）
    Linear,
    /// `raw / scale + offset`
    Divide,
    /// `raw ^ scale + offset`
    Power,
    /// `(raw + offset) * scale`
    OffsetFirst,
}

/// 去除全部空白后识别公式预设，兼容前端保存的带空格写法。
pub fn formula_preset(formula: &str) -> Option<FormulaPreset> {
    let compact: String = formula.chars().filter(|c| !c.is_whitespace()).collect();
    match compact.as_str() {
        "raw*scale+offset" => Some(FormulaPreset::Linear),
        "raw/scale+offset" => Some(FormulaPreset::Divide),
        "raw^scale+offset" => Some(FormulaPreset::Power),
        "(raw+offset)*scale" => Some(FormulaPreset::OffsetFirst),
        _ => None,
    }
}

/// 公式预设的反向换算：工程量（已除回 CT/PT 变比）→ 原始值 `raw`。
///
/// 仅支持 [`FormulaPreset`]；自定义公式、`scale == 0`、定义域不满足（如指数
/// 公式出现负底数）或回代误差过大时返回错误，写入口会据此拒绝下发。
pub fn reverse_formula_with_params(
    formula: &str,
    engineering: f64,
    scale: f64,
    offset: f64,
) -> GatewayResult<f64> {
    if !engineering.is_finite() || !scale.is_finite() || !offset.is_finite() {
        return Err(GatewayError::Formula(format!(
            "formula reverse rejected: non-finite input (engineering={engineering}, scale={scale}, offset={offset})"
        )));
    }
    let preset = formula_preset(formula).ok_or_else(|| {
        GatewayError::Formula(format!(
            "formula reverse rejected: 仅支持可逆预设公式（线性/除法/指数/先偏移再乘），自定义公式不可反推: {formula}"
        ))
    })?;
    if scale == 0.0 {
        return Err(GatewayError::Formula(format!(
            "formula reverse rejected: scale 不能为 0 ({formula})"
        )));
    }
    let raw = match preset {
        FormulaPreset::Linear => (engineering - offset) / scale,
        FormulaPreset::Divide => (engineering - offset) * scale,
        FormulaPreset::OffsetFirst => engineering / scale - offset,
        FormulaPreset::Power => {
            let base = engineering - offset;
            if base < 0.0 {
                return Err(GatewayError::Formula(format!(
                    "formula reverse rejected: 指数公式要求 (工程值 - offset) >= 0，当前为 {base}"
                )));
            }
            let inv = 1.0 / scale;
            if base == 0.0 && inv <= 0.0 {
                return Err(GatewayError::Formula(format!(
                    "formula reverse rejected: 指数公式在底数为 0 且指数 {inv} <= 0 时无定义"
                )));
            }
            let raw = base.powf(inv);
            if !raw.is_finite() {
                return Err(GatewayError::Formula(format!(
                    "formula reverse rejected: 反推结果非有限值 (base={base}, scale={scale})"
                )));
            }
            let forward = apply_formula_with_params(formula, raw, scale, offset)?;
            let tol = engineering.abs().max(1.0) * 1e-9;
            if (forward - engineering).abs() > tol {
                return Err(GatewayError::Formula(format!(
                    "formula reverse rejected: 反推回代误差过大 (raw={raw}, forward={forward}, target={engineering})"
                )));
            }
            raw
        }
    };
    if !raw.is_finite() {
        return Err(GatewayError::Formula(format!(
            "formula reverse rejected: 反推结果非有限值 ({formula})"
        )));
    }
    Ok(raw)
}

/// 公式白名单校验：只允许字符 `0-9 . + - * / ^ ( )`、空白，
/// 以及变量标识符 `raw` / `scale` / `offset`。
///
/// `scale` / `offset` 让前端「计算公式」预设可以直接引用点位配置里的
/// 换算倍率与偏移量，例如 `raw / scale + offset`、`raw ^ scale + offset`。
fn is_formula_safe(formula: &str) -> bool {
    let bytes = formula.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let ident = &formula[start..i];
            if !matches!(ident, "raw" | "scale" | "offset") {
                return false;
            }
        } else if b.is_ascii_digit()
            || matches!(b, b'.' | b'+' | b'-' | b'*' | b'/' | b'^' | b'(' | b')')
            || b.is_ascii_whitespace()
        {
            i += 1;
        } else {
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
    const PROBES: [(f64, f64, f64); 2] = [(1.37, 1.1, 0.5), (2.19, 0.9, -0.3)];
    if PROBES
        .iter()
        .any(|&(raw, scale, offset)| apply_formula_with_params(formula, raw, scale, offset).is_ok())
    {
        return Ok(());
    }
    Err(GatewayError::Formula(format!(
        "formula syntax or arithmetic error ({}): 无法完成求值",
        formula
    )))
}

/// 兼容旧调用：未提供 scale/offset 参数时按中性值 `scale=1, offset=0` 求值。
#[cfg_attr(feature = "tracing", tracing::instrument(skip_all, level = "debug"))]
pub fn apply_formula(formula: &str, raw: f64) -> GatewayResult<f64> {
    apply_formula_with_params(formula, raw, 1.0, 0.0)
}

/// 按点位配置求值：公式可引用 `raw`、`scale`（换算倍率）、`offset`（偏移量）。
///
/// 公式存在时它就是完整的工程量换算表达式（例如 `raw / scale + offset`），
/// 不再在公式结果外重复叠加一次 scale/offset；未配置公式时由调用方走线性换算。
#[cfg_attr(feature = "tracing", tracing::instrument(skip_all, level = "debug"))]
pub fn apply_formula_with_params(
    formula: &str,
    raw: f64,
    scale: f64,
    offset: f64,
) -> GatewayResult<f64> {
    if !is_formula_safe(formula) {
        return Err(GatewayError::Formula(format!(
            "formula rejected by allowlist (only digits, +-*/^(), 'raw' and 'scale'/'offset' are allowed): {}",
            formula
        )));
    }

    let context = context_map! {
        "raw" => Value::Float(raw),
        "scale" => Value::Float(scale),
        "offset" => Value::Float(offset),
    }
    .map_err(|e| GatewayError::Formula(format!("formula context error: {}", e)))?;

    let result = eval_float_with_context(formula, &context)
        .map_err(|e| GatewayError::Formula(format!("formula eval error ({}): {}", formula, e)))?;

    if !result.is_finite() {
        return Err(GatewayError::Formula(format!(
            "formula produced non-finite result (raw={}, scale={}, offset={}, formula={}): {}",
            raw, scale, offset, formula, result
        )));
    }

    Ok(result)
}

#[cfg(test)]
mod tests;
