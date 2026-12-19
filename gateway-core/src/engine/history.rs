//! 历史 / 趋势查询的共享数据类型。
//!
//! 上提至 engine 中立层，供 web/api 与 queue 存储实现共同引用，
//! 避免 engine 反向依赖 queue（依赖倒置门禁 C22 / O-4）。

use serde::Serialize;

/// 历史样本：原始行与时间桶聚合结果**共用同一形状**。
///
/// P2-1/P2-3：`/api/history` 与 `/api/history/export` 都消费这一结构。
/// 前端按 `min_value`/`sample_count` 是否为 `null`/`1` 区分原始行与聚合桶，
/// 因此不为两种粒度定义两套类型——避免前端「按形状猜测」的分支。
#[derive(Debug, Clone, Serialize)]
pub struct HistorySample {
    /// 时间戳（毫秒）：原始行 = 采集时刻；聚合桶 = 桶起点
    pub timestamp: i64,
    /// 代表值：原始行 = 采集值；聚合桶 = 桶内平均值
    pub value: f64,
    /// 桶内最小值（原始行为 `None`）
    pub min_value: Option<f64>,
    /// 桶内最大值（原始行为 `None`）
    pub max_value: Option<f64>,
    /// 归入本行的样本数（原始行恒为 1）
    pub sample_count: i64,
    /// 质量标签：原始行透传落库 quality；聚合桶固定 `"aggregated"`
    pub quality: String,
    /// 原始值（仅原始行有；聚合桶为 `None`）
    pub raw_value: Option<f64>,
    /// 原始类型（仅原始行有；聚合桶为 `None`）
    pub raw_type: Option<String>,
}

/// 采集量趋势时间桶（`/api/diagnostics/trend`）。
///
/// 以队列落库样本为口径按固定桶宽聚合：`total` 为桶内样本数，`good` /
/// `uncertain` / `bad` 分别为对应质量计数，供概览页绘制真实采集趋势。
#[derive(Debug, Clone, Serialize)]
pub struct TrendBucket {
    /// 桶起点（unix 毫秒，按桶宽向下对齐）
    pub timestamp: i64,
    /// 桶内样本总数
    pub total: i64,
    /// 质量 good 的样本数
    pub good: i64,
    /// 质量 uncertain 的样本数
    pub uncertain: i64,
    /// 质量 bad 的样本数
    pub bad: i64,
}

/// 历史查询结果（含分页/截断元信息，供 `/api/history` 直接序列化）。
///
/// 语义约定：查询始终保留窗口内**最新**的 `limit` 条，因此
/// `truncated == has_more`（都是"窗口内还有更早数据未返回"）。
/// 保留两个字段是为了前端能直接消费 `has_more` 语义，而不必理解截断口径。
#[derive(Debug, Clone, Serialize)]
pub struct HistoryQueryResult {
    /// 返回的样本，按时间升序
    pub items: Vec<HistorySample>,
    /// 窗口内匹配的样本总数（原始行数 / 聚合桶数）
    pub total: i64,
    /// 实际返回条数（= `items.len()`）
    pub returned: usize,
    /// 是否因 `limit` 只返回了窗口内最新的部分数据
    pub truncated: bool,
    /// 与 `truncated` 同义（"是否还有更早的数据"）
    pub has_more: bool,
    /// 实际粒度：`"raw"` 或 `"second:N"`（N 为桶宽秒数）
    pub granularity: String,
}

impl HistoryQueryResult {
    /// 由"已裁剪到 limit 的样本 + 窗口匹配总数"构造结果，自动推导截断标记。
    pub fn new(items: Vec<HistorySample>, total: i64, granularity: impl Into<String>) -> Self {
        let returned = items.len();
        let truncated = total > returned as i64;
        Self {
            items,
            total,
            returned,
            truncated,
            has_more: truncated,
            granularity: granularity.into(),
        }
    }

    /// 空结果（"窗口内没有数据"），供不支持查询的后端/桩实现使用。
    pub fn empty() -> Self {
        Self::new(Vec::new(), 0, "raw")
    }
}
