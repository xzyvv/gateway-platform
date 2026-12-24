//! 边缘处理管道（§8.2）
//!
//! 采用**插件化管道**架构：每个数据处理步骤是一个 `PipelineNode`，
//! 按配置顺序串联执行。新增处理逻辑只需实现 trait 并加入管道，
//! 无需修改 `EdgeProcessor` 主体。
//!
//! 当前内置节点：
//! - `AggregationNode`：窗口聚合（last/avg/max/min/sum）
//! - `DeadbandNode`：死区过滤
//! - `ChangeNode`：变化上传
//!
//! 扩展示例：`FormulaNode`（公式计算）、`UnitNode`（单位换算）、
//! `OutlierNode`（异常值剔除）等。

use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};

use crate::config::PointConfig;
use crate::engine::model::DataPoint;
use crate::engine::model::{AggFn, Quality};

/// 管道节点 trait
///
/// 每个节点接收一个数据点，返回处理后的结果：
/// - `Some(dp)`：继续传给下一个节点（或最终上传）
/// - `None`：被该节点过滤，管道终止
///
/// 节点应保持无状态或内部状态线程安全。
///
/// `flush_aggregated` / `flush_all` 用于节点维护的时间窗口状态
/// （如 `AggregationNode` 的窗口缓冲）。默认实现返回空 Vec，
/// 无窗口状态的节点（`DeadbandNode`、`ChangeNode` 等）无需重写。
pub trait PipelineNode: Send + Sync {
    /// 节点名称（用于日志/调试）
    fn name(&self) -> &'static str;

    /// 处理单个数据点
    fn process(&self, point: &PointConfig, dp: DataPoint) -> Option<DataPoint>;

    /// 处理"刷新产物"数据点（`flush_aggregated` / `flush_all` 的返回值再次进入管道时）
    ///
    /// 默认与 [`process`](Self::process) 相同。维护窗口缓冲的节点（`AggregationNode`）
    /// **必须**重写为直接放行：flush 产物已是最终结果，若再走 `process` 会被重新塞回
    /// 窗口缓冲并返回 `None`（该值当轮丢失），而下一轮 flush 又把它输出、再次重入 ——
    /// 形成"每秒重复上报同一个聚合值"的循环。
    fn process_flushed(&self, point: &PointConfig, dp: DataPoint) -> Option<DataPoint> {
        self.process(point, dp)
    }

    /// 处理「携带质量恢复边沿」的刷新产物
    ///
    /// 恢复样本若被聚合节点吸收进窗口（`process_recovered` 返回 `None`），
    /// 过滤类节点（死区/变化上传）在采样路径上并未见到该样本，基线仍是故障前
    /// 的旧值；等聚合窗口 flush 出恢复值时，必须按「质量恢复」语义更新基线并
    /// 放行一次，否则恢复值落在旧基线死区内会被过滤，云端一直卡在 Bad。
    ///
    /// 默认实现等同于 [`process_flushed`](Self::process_flushed)（保持无状态节点
    /// 与聚合节点直接放行的既有行为）；过滤类节点应重写为更新基线 + 放行。
    fn process_flushed_recovered(&self, point: &PointConfig, dp: DataPoint) -> Option<DataPoint> {
        self.process_flushed(point, dp)
    }

    /// 处理「质量恢复」样本（Bad/Uncertain → Good 的第一个 Good 样本）
    ///
    /// 必须放行：Bad 样本绕过管道，死区/变化节点并不知道发生过故障，其基线仍是
    /// 故障前的值；若恢复后的数值恰好相同，会被当作「未变化」过滤掉，云端将一直
    /// 停留在 Bad 状态。过滤类节点应重写为**更新基线并放行**；聚合节点保持默认
    /// 实现（恢复样本仍需进入窗口，不能漏统计）。
    fn process_recovered(&self, point: &PointConfig, dp: DataPoint) -> Option<DataPoint> {
        self.process(point, dp)
    }

    /// 清理已下线点位的内部基线（默认无状态节点无操作）
    ///
    /// `active` 是当前配置中的全部点位 ID。有状态节点（死区/变化上传）应丢弃
    /// 不在其中的条目，避免点位删除后基线表随运行时间单调增长（DD-16）。
    fn prune(&self, _active: &HashSet<String>) {}

    /// 刷新所有到期的窗口状态（默认无操作）
    ///
    /// 周期性调用（如每秒），节点应返回已到期但尚未输出的数据点。
    /// 无窗口状态的节点返回空 Vec。
    fn flush_aggregated(&self, _points: &[PointConfig]) -> Vec<DataPoint> {
        Vec::new()
    }

    /// 强制刷新所有窗口状态（默认无操作）
    ///
    /// 用于退出前清理，节点应返回所有未输出的缓冲数据。
    fn flush_all(&self, _points: &[PointConfig]) -> Vec<DataPoint> {
        Vec::new()
    }
}

/// 聚合缓冲区
use super::nodes::*;

pub struct EdgeProcessor {
    nodes: Vec<Box<dyn PipelineNode>>,
    /// 每个点位上一次样本的质量，用于识别 Bad/Uncertain → Good 的恢复边沿
    last_quality: Mutex<HashMap<String, Quality>>,
    /// 已被聚合窗口吸收、尚未随 flush 产物走恢复路径的点位（待处理恢复边沿）
    pending_recovery: Mutex<HashSet<String>>,
}

impl EdgeProcessor {
    /// 创建默认管道：聚合 → 死区 → 变化上传
    ///
    /// `AggregationNode` 位于首位，对 Good 样本进入聚合缓冲区；
    /// 非聚合点位会原样透传给后续节点。
    pub fn new() -> Self {
        let nodes: Vec<Box<dyn PipelineNode>> = vec![
            Box::new(AggregationNode::new()),
            Box::new(DeadbandNode::new()),
            Box::new(ChangeNode::new()),
        ];
        Self {
            nodes,
            last_quality: Mutex::new(HashMap::new()),
            pending_recovery: Mutex::new(HashSet::new()),
        }
    }

    /// 用自定义节点列表创建管道
    ///
    /// 调用方完全控制节点序列，不强制注入 `AggregationNode`。
    /// 若未包含聚合节点，`flush_aggregated` / `flush_all` 将返回空 Vec。
    pub fn with_nodes(nodes: Vec<Box<dyn PipelineNode>>) -> Self {
        Self {
            nodes,
            last_quality: Mutex::new(HashMap::new()),
            pending_recovery: Mutex::new(HashSet::new()),
        }
    }

    /// 处理一个采集数据点
    ///
    /// 依次经过管道中的所有节点。返回 `Some(dp)` 表示需要上传，
    /// `None` 表示被过滤（或已进入聚合缓冲区）。
    ///
    /// 采集失败的数据始终上传（让平台感知设备状态），跳过所有节点。
    pub fn process(&self, point: &PointConfig, dp: DataPoint) -> Option<DataPoint> {
        // 质量边沿：Bad/Uncertain → Good 的恢复样本必须上行一次（见
        // `PipelineNode::process_recovered`）。质量更新放在最前面，Bad 样本
        // 也要记账，否则恢复边沿永远识别不到。
        let recovered = {
            let mut last_quality = self.last_quality.lock();
            let prev = last_quality.insert(dp.point_id.clone(), dp.quality);
            prev.is_some_and(|q| q != Quality::Good) && dp.quality == Quality::Good
        };
        if dp.quality != Quality::Good {
            return Some(dp);
        }
        let mut current = dp;
        if recovered {
            for node in &self.nodes {
                match node.process_recovered(point, current) {
                    Some(next) => current = next,
                    None => {
                        // 恢复样本被聚合窗口吸收：过滤类节点尚未见到该样本，
                        // 记录待恢复边沿，等聚合窗口 flush 产物再走恢复路径。
                        self.pending_recovery.lock().insert(point.id.clone());
                        return None;
                    }
                }
            }
            // 恢复样本已完整穿过管道（基线已在 process_recovered 更新），无需补恢复
            self.pending_recovery.lock().remove(&point.id);
            return Some(current);
        }
        for node in &self.nodes {
            current = node.process(point, current)?;
        }
        Some(current)
    }

    /// 处理"刷新产物"数据点（聚合窗口 flush 的返回值）
    ///
    /// 与 [`process`](Self::process) 的唯一区别是逐节点调用
    /// [`PipelineNode::process_flushed`](PipelineNode::process_flushed) 而非 `process`：
    /// 聚合节点在该路径下直接放行，避免把已完成的聚合值重新塞回窗口缓冲。
    /// 若该点位存在待处理的质量恢复边沿（恢复样本被聚合窗口吸收），则改走
    /// [`PipelineNode::process_flushed_recovered`](PipelineNode::process_flushed_recovered)：
    /// 死区/变化上传节点更新基线并放行一次恢复值；其余节点默认等同 `process_flushed`。
    pub fn process_flushed(&self, point: &PointConfig, dp: DataPoint) -> Option<DataPoint> {
        if dp.quality != Quality::Good {
            return Some(dp);
        }
        let recovery_pending = self.pending_recovery.lock().contains(&dp.point_id);
        let mut current = dp;
        if recovery_pending {
            for node in &self.nodes {
                current = node.process_flushed_recovered(point, current)?;
            }
            self.pending_recovery.lock().remove(&current.point_id);
            return Some(current);
        }
        for node in &self.nodes {
            current = node.process_flushed(point, current)?;
        }
        Some(current)
    }

    /// 刷新所有到期的窗口状态
    ///
    /// 遍历管道中所有节点，收集各自到期的聚合数据点。
    pub fn flush_aggregated(&self, points: &[PointConfig]) -> Vec<DataPoint> {
        self.nodes
            .iter()
            .flat_map(|n| n.flush_aggregated(points))
            .collect()
    }

    /// 强制刷新所有窗口状态（用于退出前）
    pub fn flush_all(&self, points: &[PointConfig]) -> Vec<DataPoint> {
        self.nodes
            .iter()
            .flat_map(|n| n.flush_all(points))
            .collect()
    }

    /// 清理已下线点位的节点基线与质量边沿（DD-16）
    ///
    /// 由调度器在点位热重载提交后调用：点位删除后，死区/变化上传基线与
    /// `last_quality` 若无淘汰点，会随运行时间单调增长。
    pub fn prune(&self, active: &HashSet<String>) {
        for node in &self.nodes {
            node.prune(active);
        }
        self.last_quality.lock().retain(|id, _| active.contains(id));
        self.pending_recovery
            .lock()
            .retain(|id| active.contains(id));
    }
}

impl Default for EdgeProcessor {
    fn default() -> Self {
        Self::new()
    }
}

/// 聚合计算
pub(crate) fn aggregate(values: &[(i64, f64)], func: AggFn) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    match func {
        AggFn::Last => values.last().map(|(_, v)| *v).unwrap_or(0.0),
        AggFn::Avg => {
            let sum: f64 = values.iter().map(|(_, v)| v).sum();
            sum / values.len() as f64
        }
        AggFn::Max => values
            .iter()
            .map(|(_, v)| *v)
            .fold(f64::NEG_INFINITY, f64::max),
        AggFn::Min => values.iter().map(|(_, v)| *v).fold(f64::INFINITY, f64::min),
        AggFn::Sum => values.iter().map(|(_, v)| v).sum(),
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod recovery_flush_tests {
    use super::*;
    use crate::config::AggregationConfig;
    use crate::engine::model::AggFn;

    fn agg_point(id: &str, deadband: f64, on_change: bool) -> PointConfig {
        PointConfig {
            id: id.to_string(),
            deadband,
            on_change,
            aggregation: Some(AggregationConfig {
                window: 1,
                function: AggFn::Last,
            }),
            ..PointConfig::default()
        }
    }

    fn good_sample(id: &str, val: f64, ts: i64) -> DataPoint {
        DataPoint {
            point_id: id.to_string(),
            device_id: "dev".to_string(),
            value: val,
            raw_value: val,
            raw_type: "u16".to_string(),
            quality: Quality::Good,
            quality_reason: String::new(),
            timestamp: ts,
            source_ts: ts,
            stale_count: 0,
            value_text: None,
        }
    }

    /// 回归：聚合点位的 Bad → Good 恢复样本被聚合窗口吸收后，窗口 flush 出的
    /// 恢复值即使落在旧基线死区内也必须上行一次，并更新死区/变化基线。
    #[test]
    fn aggregated_recovery_flush_uploads_and_updates_baseline() {
        let ep = EdgeProcessor::new();
        let p = agg_point("p-rec", 5.0, true);

        // 建立基线 10.0：聚合窗口产出走 process_flushed（非恢复路径）→ 上行
        assert!(ep.process(&p, good_sample("p-rec", 10.0, 0)).is_none());
        let flushed = ep.flush_all(std::slice::from_ref(&p));
        assert_eq!(flushed.len(), 1);
        assert!(
            ep.process_flushed(&p, flushed[0].clone()).is_some(),
            "首次聚合值应建立死区/变化基线并上行"
        );

        // 设备故障：Bad 样本直通上行，过滤节点基线仍停留在 10.0
        assert!(ep
            .process(
                &p,
                DataPoint::failed(
                    "p-rec",
                    "dev",
                    Some(10.0),
                    1_000,
                    Quality::Bad,
                    "timeout",
                    1
                )
            )
            .is_some());

        // 恢复后的首个 Good 样本：11.0 落在旧基线死区 5.0 内；被聚合节点吸收
        assert!(
            ep.process(&p, good_sample("p-rec", 11.0, 2_000)).is_none(),
            "聚合模式下恢复样本进入窗口缓冲"
        );
        assert!(
            ep.pending_recovery.lock().contains("p-rec"),
            "被聚合吸收的恢复边沿必须记为待处理"
        );

        // 聚合窗口 flush 出恢复值 11.0：必须放行一次（旧基线死区内）
        let flushed = ep.flush_all(std::slice::from_ref(&p));
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0].value, 11.0);
        assert!(
            ep.process_flushed(&p, flushed[0].clone()).is_some(),
            "恢复边沿的聚合值即使落在旧基线死区内也必须上行"
        );
        assert!(
            !ep.pending_recovery.lock().contains("p-rec"),
            "恢复边沿被消费后必须清理"
        );

        // 基线已更新为 11.0：后续普通 flush 值 15.5 与 11 差 4.5 < 死区 5.0 应被过滤；
        // 若基线仍停留在 10.0（差 5.5）则会被误放行。
        assert!(
            ep.process_flushed(&p, good_sample("p-rec", 15.5, 3_000))
                .is_none(),
            "普通 flush 仍按死区过滤，且基线必须已更新为恢复值 11.0"
        );
    }

    /// prune 必须清理已下线点位的待恢复集合（DD-16 同类内存增长防护）。
    #[test]
    fn prune_clears_pending_recovery() {
        let ep = EdgeProcessor::new();
        let p = agg_point("p-prune", 5.0, false);

        assert!(ep
            .process(
                &p,
                DataPoint::failed("p-prune", "dev", None, 1_000, Quality::Bad, "timeout", 1)
            )
            .is_some());
        assert!(ep
            .process(&p, good_sample("p-prune", 10.0, 2_000))
            .is_none());
        assert!(ep.pending_recovery.lock().contains("p-prune"));

        ep.prune(&HashSet::new());
        assert!(
            !ep.pending_recovery.lock().contains("p-prune"),
            "点位下线后待恢复集合必须被清理"
        );
    }
}
