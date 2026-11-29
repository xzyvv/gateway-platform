//! AppState 重依赖构造：版本库 / 上行测试历史 / OTA / 诊断 / 指标 / 磁盘历史 / 死信门面。
//!
//! 从 `assemble.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use anyhow::{Context, Result};
use tracing::warn;

use gateway_core::config::{ConfigVersionStore, UplinkTestHistoryStore};
use gateway_core::engine::metrics::Metrics;
use gateway_core::engine::Diagnostics;
use gateway_core::platform::ota::OtaManager;

use gateway_core::shared::{
    default_diag_log, default_ota_staging, default_outbox_db, default_version_db,
};

/// AppState 依赖聚合：版本库/上行测试历史/OTA/诊断/指标/磁盘历史。
///
/// 这些对象构造较重（打开数据库、初始化 OTA 分区管理器、打开磁盘历史存储），
/// 但相互之间无依赖，集中构造便于在 god 函数拆分中作为单一返回值传递。
pub(crate) struct AppDeps {
    pub(crate) version_store: Arc<ConfigVersionStore>,
    pub(crate) uplink_test_history: Arc<UplinkTestHistoryStore>,
    pub(crate) rate_rules: Arc<gateway_core::config::RateRuleStore>,
    pub(crate) quality_rule_store: Arc<gateway_core::config::QualityRuleStore>,
    pub(crate) api_keys: Arc<gateway_core::config::ApiKeyStore>,
    pub(crate) sched_tasks: Arc<gateway_core::config::ScheduledTaskStore>,
    pub(crate) ota: Arc<OtaManager>,
    pub(crate) diagnostics: Arc<Diagnostics>,
    pub(crate) metrics: Arc<Metrics>,
    pub(crate) disk_history: Arc<gateway_core::engine::monitor::health::DiskHistoryStore>,
}

/// 构造 AppState 所需的重依赖：版本库/上行测试历史/OTA/诊断/指标/磁盘历史。
///
/// `ota_signing_key`：由 `web.ota_signing_key`（base64）解码后的旧 HMAC 密钥，仅兼容旧包。
/// `ota_public_keys`：内置公钥 + `web.ota_public_keys`，用于 Ed25519 验签（DD-40）。
pub(crate) fn build_app_state_dependencies(
    ota_signing_key: Option<Vec<u8>>,
    ota_public_keys: Vec<[u8; 32]>,
    metrics: Arc<Metrics>,
) -> Result<AppDeps> {
    let version_store = Arc::new(
        ConfigVersionStore::new(default_version_db())
            .with_context(|| format!("打开版本库失败: {}", default_version_db()))?,
    );
    let uplink_test_history = Arc::new(
        UplinkTestHistoryStore::new(default_version_db())
            .with_context(|| format!("打开上行测试历史库失败: {}", default_version_db()))?,
    );
    // 访问控制域存储（限流规则 / API 密钥 / 计划任务）：与版本库共用同一 SQLite 文件
    let rate_rules = Arc::new(
        gateway_core::config::RateRuleStore::new(default_version_db())
            .with_context(|| format!("打开限流规则库失败: {}", default_version_db()))?,
    );
    // 数据质量规则：与版本库共用同一 SQLite 文件。规则在 Step 8-11 装配
    // （`init_north_and_processing`）时读入运行时实例，并与 pipeline 共享；
    // 此处只保留 store 供 Web CRUD 使用。
    let quality_rule_store = Arc::new(
        gateway_core::config::QualityRuleStore::new(default_version_db())
            .with_context(|| format!("打开质量规则库失败: {}", default_version_db()))?,
    );
    let api_keys = Arc::new(
        gateway_core::config::ApiKeyStore::new(default_version_db())
            .with_context(|| format!("打开 API 密钥库失败: {}", default_version_db()))?,
    );
    let sched_tasks = Arc::new(
        gateway_core::config::ScheduledTaskStore::new(default_version_db())
            .with_context(|| format!("打开计划任务库失败: {}", default_version_db()))?,
    );
    // Bug 216: 原实现此处新建独立 Metrics 实例，导致 Web /api/metrics 暴露的实例
    // 与调度器/处理链实际写入的实例不是同一个（所有运行期指标恒为 0）。
    // 改为使用调用方注入的共享实例。
    // OTA A/B 分区：走 AbPartitionConfig::default()，与 gateway-core 保持单一来源。
    // 分区路径可由 GATEWAY_OTA_SLOT_A / GATEWAY_OTA_SLOT_B 覆盖（现场介质不一定是
    // eMMC）；此处不再写死 /dev/mmcblk0p2/p3，避免代码与 systemd DeviceAllow 漂移。
    let ota = OtaManager::new(
        gateway_core::platform::ota::AbPartitionConfig::default(),
        default_ota_staging(),
        ota_signing_key,
        ota_public_keys,
        metrics.clone(),
    );
    // Bug 155: OtaManager::new 已按 bootloader 环境校正 active_slot；
    // 此处再执行启动自检——bootcount >= 3 时触发 A/B 自动回滚（非 Linux 为 no-op）。
    ota.boot_rollback_check();
    let diagnostics = Diagnostics::new(default_diag_log());
    let disk_history = Arc::new(
        gateway_core::engine::monitor::health::DiskHistoryStore::new(1440, default_version_db())?,
    );
    Ok(AppDeps {
        version_store,
        uplink_test_history,
        rate_rules,
        quality_rule_store,
        api_keys,
        sched_tasks,
        ota,
        diagnostics,
        metrics,
        disk_history,
    })
}

/// 构造死信门面。
///
/// 独立打开一次 outbox 库（与 webhook/MQTT 各持一个连接，WAL + busy_timeout
/// 下写锁冲突可控）。失败时降级为 `NoopDeadLetter`：死信查询/重投是运维辅助
/// 能力，若因库打不开就让整个 Web 面起不来，属于「辅助功能拖挂主功能」。
pub(super) fn open_dead_letter() -> Arc<dyn gateway_api::web::traits::DeadLetterTrait> {
    let path = std::path::Path::new(default_outbox_db());
    match gateway_api::web::traits::SqliteDeadLetter::open(path) {
        Ok(dl) => Arc::new(dl),
        Err(e) => {
            warn!(
                outbox = %path.display(),
                error = %e,
                "死信库打开失败，死信查询/重投接口将返回 503（北向上报不受影响）"
            );
            Arc::new(gateway_api::web::traits::NoopDeadLetter)
        }
    }
}
