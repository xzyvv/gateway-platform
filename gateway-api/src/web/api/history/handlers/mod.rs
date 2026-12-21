//! 历史 API 处理函数

use super::*;
use crate::web::clock::now_ms;
use serde::Serialize;

/// 历史查询/导出共用的 limit 上限：防止 `limit=999999999` 造成 OOM 与超大响应。
const MAX_HISTORY_LIMIT: usize = 10000;

fn clamp_history_limit(limit: usize) -> usize {
    limit.min(MAX_HISTORY_LIMIT)
}

/// CSV 字段转义（ROI-69）。
///
/// `point_id` / `raw_type` / `quality` 来自查询参数或运行态字符串，直接拼进 CSV 会：
/// 1. 含 `,` / `"` / 换行时破坏列结构（外部脚本按列号解析会错位）；
/// 2. 以 `=` / `+` / `-` / `@` 开头时被 Excel 当公式执行（CSV 注入，匿名只读模式下
///    只需诱导运维点开构造的导出链接）。
///
/// 因此按需加引号并转义内部引号，公式前缀前置 `'`。数值列不走本函数（负号必须保留）。
fn csv_field(s: &str) -> String {
    let formula_char = |c: char| matches!(c, '=' | '+' | '-' | '@');
    // 公式前缀可能被前导空白/控制字符（空格、Tab、CR/LF）掩盖：Excel 等表格
    // 软件会先清理单元格前导空白再按公式解析，故需对首字符与首个非空白字符
    // 同时判定，并对以 Tab/CR/LF 开头的字段加前缀，避免绕过 CSV 注入防护。
    let starts_formula = s.chars().next().is_some_and(formula_char)
        || s.trim_start().chars().next().is_some_and(formula_char)
        || s.starts_with(['\t', '\r', '\n']);
    let guarded = if starts_formula {
        format!("'{s}")
    } else {
        s.to_string()
    };
    if guarded
        .chars()
        .any(|c| matches!(c, ',' | '"' | '\n' | '\r'))
    {
        format!("\"{}\"", guarded.replace('"', "\"\""))
    } else {
        guarded
    }
}

pub(crate) async fn history_export_csv(
    State(state): State<Arc<AppState>>,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Result<impl IntoResponse, ApiError> {
    let point_id = params.get("point_id").cloned().unwrap_or_default();
    let start: Option<i64> = params.get("start").and_then(|s| s.parse().ok());
    let end: Option<i64> = params.get("end").and_then(|s| s.parse().ok());
    let (start, end) = resolve_history_window(start, end, now_ms());
    let limit: usize = clamp_history_limit(
        params
            .get("limit")
            .and_then(|s| s.parse().ok())
            .unwrap_or(MAX_HISTORY_LIMIT),
    );
    // P2-1：导出与查询共用同一套降采样语义（桶宽秒数，0/缺省 = 原始行）
    let downsample: Option<u32> = params.get("downsample").and_then(|s| s.parse().ok());

    let result = state
        .south
        .queue
        .history_ex(&point_id, start, end, limit, downsample)
        .await
        .map_err(ApiError::from)?;
    // 列顺序保持既有前 6 列不变（外部脚本按列号解析），聚合列追加在尾部
    let mut csv = String::from(
        "timestamp,point_id,value,raw_value,raw_type,quality,min_value,max_value,sample_count\n",
    );
    for item in &result.items {
        csv.push_str(&format!(
            "{},{},{},{},{},{},{},{},{}\n",
            item.timestamp,
            csv_field(&point_id),
            item.value,
            item.raw_value.map(|v| v.to_string()).unwrap_or_default(),
            csv_field(item.raw_type.as_deref().unwrap_or_default()),
            csv_field(&item.quality.to_string()),
            item.min_value.map(|v| v.to_string()).unwrap_or_default(),
            item.max_value.map(|v| v.to_string()).unwrap_or_default(),
            item.sample_count
        ));
    }
    // ④ 截断标记：CSV 正文保持纯净（可直接导入 Excel），元信息放响应头。
    // 导出默认 limit=10000，超过时 X-History-Truncated=true，运维可据此提示
    // 「文件只是窗口内最新的一部分」。
    let header = [
        (
            "Content-Type".to_string(),
            "text/csv; charset=utf-8".to_string(),
        ),
        (
            "Content-Disposition".to_string(),
            "attachment; filename=history.csv".to_string(),
        ),
        ("X-History-Total".to_string(), result.total.to_string()),
        (
            "X-History-Returned".to_string(),
            result.returned.to_string(),
        ),
        (
            "X-History-Truncated".to_string(),
            result.truncated.to_string(),
        ),
        ("X-History-Window-Start".to_string(), start.to_string()),
        ("X-History-Window-End".to_string(), end.to_string()),
    ];
    Ok((header, csv))
}

/// 多点叠加查询上限：防止一次请求拼接过多点位导致查询放大。
const MAX_MULTI_POINTS: usize = 8;

/// 多点历史查询响应
#[derive(Debug, Serialize)]
pub(crate) struct MultiHistoryResponse {
    pub series: Vec<MultiHistorySeries>,
}

/// 单点位叠加序列
#[derive(Debug, Serialize)]
pub(crate) struct MultiHistorySeries {
    pub point_id: String,
    #[serde(flatten)]
    pub result: gateway_core::engine::HistoryQueryResult,
}

/// 多点历史查询（`GET /api/history/multi`）：同一时间窗 / 桶宽 / limit 下
/// 并行查询多个点位，供历史数据页叠加对比曲线使用。单点查询 `GET /api/history`
/// 语义保持不变。
pub(crate) async fn history_multi(
    State(state): State<Arc<AppState>>,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> Result<impl IntoResponse, ApiError> {
    let raw_ids = params.get("point_ids").cloned().unwrap_or_default();
    let mut ids: Vec<String> = Vec::new();
    for id in raw_ids.split([',', '|']) {
        let id = id.trim();
        if !id.is_empty() && !ids.iter().any(|x| x == id) {
            ids.push(id.to_string());
        }
    }
    if ids.is_empty() {
        return Err(ApiError::bad_request("point_ids 不能为空"));
    }
    if ids.len() > MAX_MULTI_POINTS {
        return Err(ApiError::bad_request(format!(
            "一次最多同时查询 {MAX_MULTI_POINTS} 个点位"
        )));
    }
    let start: Option<i64> = params.get("start").and_then(|s| s.parse().ok());
    let end: Option<i64> = params.get("end").and_then(|s| s.parse().ok());
    let (start, end) = resolve_history_window(start, end, now_ms());
    let limit: usize = clamp_history_limit(
        params
            .get("limit")
            .and_then(|s| s.parse().ok())
            .unwrap_or(MAX_HISTORY_LIMIT),
    );
    let downsample: Option<u32> = params.get("downsample").and_then(|s| s.parse().ok());
    let mut series = Vec::with_capacity(ids.len());
    for point_id in ids {
        let result = state
            .south
            .queue
            .history_ex(&point_id, start, end, limit, downsample)
            .await
            .map_err(ApiError::from)?;
        series.push(MultiHistorySeries { point_id, result });
    }
    Ok(Json(crate::web::types::ApiResponse::ok(
        MultiHistoryResponse { series },
    )))
}

/// 未指定时间窗时的默认回看长度：24 小时。
///
/// 直连调试常用 `curl /api/history?point_id=xxx` 快速验证链路，早期实现把
/// `start`/`end` 声明为必填，缺参直接 400，排查时反而多一步。
const DEFAULT_HISTORY_WINDOW_MS: i64 = 24 * 3600 * 1000;

/// 解析查询 / 导出共用的时间窗（P2-8）。
///
/// - 缺省 `end` = 当前时间，缺省 `start` = `end - 24h`（导出与查询同一口径，
///   避免导出默认 `[0, i64::MAX]` 全表扫描与语义不一致）；
/// - `end` 为极小值时用 `saturating_sub` 防溢出 panic；
/// - `start` 晚于 `end` 时收敛为 `[end, end]` 空窗口（与既有语义一致）。
fn resolve_history_window(start: Option<i64>, end: Option<i64>, now: i64) -> (i64, i64) {
    let end = end.unwrap_or(now);
    let start = start
        .unwrap_or_else(|| end.saturating_sub(DEFAULT_HISTORY_WINDOW_MS))
        .min(end);
    (start, end)
}

pub(crate) async fn history(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HistoryQuery>,
) -> Result<impl IntoResponse, ApiError> {
    // 与导出接口共用同一上限，防止恶意请求 limit=999999999 导致 OOM
    let limit = clamp_history_limit(q.limit);
    // 缺省的窗口参数补成「最近 24 小时」；start/end 传反时按空区间处理
    let (start, end) = resolve_history_window(q.start, q.end, now_ms());
    let result = state
        .south
        .queue
        .history_ex(&q.point_id, start, end, limit, q.downsample)
        .await
        .map_err(ApiError::from)?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_limit_is_clamped_for_both_endpoints() {
        assert_eq!(clamp_history_limit(0), 0);
        assert_eq!(clamp_history_limit(500), 500);
        assert_eq!(clamp_history_limit(MAX_HISTORY_LIMIT), MAX_HISTORY_LIMIT);
        assert_eq!(clamp_history_limit(999_999_999), MAX_HISTORY_LIMIT);
    }

    /// 文本契约：导出接口也必须走钳制，不能只修普通查询接口。
    #[test]
    fn export_endpoint_uses_clamped_limit() {
        let src = include_str!("mod.rs");
        let export_fn = src
            .find("pub(crate) async fn history_export_csv")
            .expect("导出 handler 必须存在");
        let clamp = src
            .find("let limit: usize = clamp_history_limit(")
            .expect("导出接口必须使用统一钳制");
        assert!(clamp > export_fn, "钳制必须出现在导出 handler 内部");
    }

    /// P2-8：缺省窗口统一为最近 24h，且极端 end 值不得溢出 panic。
    #[test]
    fn history_window_defaults_and_extreme_values() {
        let now = 1_700_000_000_000_i64;
        let (start, end) = resolve_history_window(None, None, now);
        assert_eq!(end, now);
        assert_eq!(start, now - DEFAULT_HISTORY_WINDOW_MS);

        // 旧实现 `end - DEFAULT_HISTORY_WINDOW_MS` 在 i64::MIN 时溢出
        let (start, end) = resolve_history_window(None, Some(i64::MIN), now);
        assert_eq!(end, i64::MIN);
        assert_eq!(start, i64::MIN, "start 应收敛到 end（空窗口）");

        let (start, end) = resolve_history_window(Some(0), Some(100), now);
        assert_eq!((start, end), (0, 100));
        let (start, end) = resolve_history_window(Some(200), Some(100), now);
        assert_eq!((start, end), (100, 100), "start > end 收敛为空窗口");
    }

    #[test]
    fn export_csv_guards_formula_like_fields_including_leading_whitespace() {
        assert_eq!(csv_field("=cmd"), "'=cmd");
        assert_eq!(csv_field("+1+1"), "'+1+1");
        assert_eq!(csv_field("@SUM(A1)"), "'@SUM(A1)");
        // 前导空格/Tab 不能绕过公式注入防护
        assert_eq!(csv_field(" =1+1"), "' =1+1");
        assert_eq!(csv_field("\t=1+1"), "'\t=1+1");
        assert_eq!(csv_field("\r=1+1"), "\"'\r=1+1\"");
        // 普通字段保持原样；含逗号/引号时按 CSV 规则转义
        assert_eq!(csv_field("p1"), "p1");
        assert_eq!(csv_field("a,b"), "\"a,b\"");
        assert_eq!(csv_field("a\"b"), "\"a\"\"b\"");
    }

    /// 文本契约：导出接口必须与查询使用同一窗口解析（不得再默认全时段）。
    #[test]
    fn export_endpoint_uses_shared_window_resolver() {
        let src = include_str!("mod.rs");
        let export_fn = src
            .find("pub(crate) async fn history_export_csv")
            .expect("导出 handler 必须存在");
        let call = src
            .find("let (start, end) = resolve_history_window(")
            .expect("导出接口必须使用统一窗口解析");
        assert!(call > export_fn, "窗口解析必须出现在导出 handler 内部");
        let export_end = src
            .find("/// 未指定时间窗时的默认回看长度")
            .expect("导出函数后的分界注释必须存在");
        let export_src = &src[export_fn..export_end];
        assert!(
            !export_src.contains("unwrap_or(i64::MAX)"),
            "导出不得再默认 end=i64::MAX 全时段扫描"
        );
    }
}
