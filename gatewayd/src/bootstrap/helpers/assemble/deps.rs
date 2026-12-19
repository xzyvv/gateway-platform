//! AppState 重依赖构造：上行测试历史 / 诊断 / 指标 / 磁盘历史 / Outbox 统计门面。
//!
//! 从 `assemble.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use anyhow::{Context, Result};
use tracing::warn;

use gateway_core::engine::metrics::Metrics;
use gateway_core::engine::Diagnostics;

use gateway_core::shared::{default_diag_log, default_outbox_db, default_version_db};

/// AppState 依赖聚合：诊断/指标/磁盘历史。
///
/// 这些对象构造较重（打开数据库、打开磁盘历史存储），
/// 但相互之间无依赖，集中构造便于在 god 函数拆分中作为单一返回值传递。
pub(crate) struct AppDeps {
    pub(crate) rate_rules: Arc<gateway_core::config::RateRuleStore>,
    pub(crate) quality_rule_store: Arc<gateway_core::config::QualityRuleStore>,
    pub(crate) diagnostics: Arc<Diagnostics>,
    pub(crate) metrics: Arc<Metrics>,
    pub(crate) disk_history: Arc<gateway_core::engine::monitor::health::DiskHistoryStore>,
}

/// 构造 AppState 所需的重依赖：诊断/指标/磁盘历史。
pub(crate) fn build_app_state_dependencies(metrics: Arc<Metrics>) -> Result<AppDeps> {
    // 访问控制域存储（限流规则）：共用同一 SQLite 文件
    let rate_rules = Arc::new(
        gateway_core::config::RateRuleStore::new(default_version_db())
            .with_context(|| format!("打开限流规则库失败: {}", default_version_db()))?,
    );
    // 数据质量规则：共用同一 SQLite 文件。规则在 Step 8-11 装配
    // （`init_north_and_processing`）时读入运行时实例，并与 pipeline 共享；
    // 此处只保留 store 供 Web CRUD 使用。
    let quality_rule_store = Arc::new(
        gateway_core::config::QualityRuleStore::new(default_version_db())
            .with_context(|| format!("打开质量规则库失败: {}", default_version_db()))?,
    );
    // Bug 216: 原实现此处新建独立 Metrics 实例，导致 Web /api/metrics 暴露的实例
    // 与调度器/处理链实际写入的实例不是同一个（所有运行期指标恒为 0）。
    // 改为使用调用方注入的共享实例。
    let diagnostics = Diagnostics::new(default_diag_log());
    let disk_history = Arc::new(
        gateway_core::engine::monitor::health::DiskHistoryStore::new(1440, default_version_db())?,
    );
    Ok(AppDeps {
        rate_rules,
        quality_rule_store,
        diagnostics,
        metrics,
        disk_history,
    })
}

/// 构造 Outbox 待发统计门面。
///
/// 独立打开一次 outbox 库（与 webhook/MQTT 各持一个连接，WAL + busy_timeout
/// 下写锁冲突可控）。失败时降级为 `NoopOutboxStats`：状态页待发量显示 0，
/// 但不会因库打不开让整个 Web 面起不来。
pub(super) fn open_outbox_stats() -> Arc<dyn gateway_api::web::traits::OutboxStatsTrait> {
    let path = std::path::Path::new(default_outbox_db());
    match gateway_api::web::traits::SqliteOutboxStats::open(path) {
        Ok(store) => Arc::new(store),
        Err(e) => {
            warn!(
                outbox = %path.display(),
                error = %e,
                "outbox 库打开失败，北向状态页待发积压将显示为 0（北向上报不受影响）"
            );
            Arc::new(gateway_api::web::traits::NoopOutboxStats)
        }
    }
}
