//! License 加载与后台重校验 / NTP 对账任务。
//!
//! 从 `assemble.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use gateway_core::config::GatewayConfig;
use gateway_core::engine::supervision::spawn_supervised;
use gateway_core::shared::default_license_clock_db;

/// License 加载器返回的 helper 视图：已加载的管理器
pub(crate) struct LicenseInit {
    pub(crate) manager: Arc<gateway_core::license::LicenseManager>,
}

/// 解析 license 路径：环境变量 > config 节 > 默认 `./license.lic`。
/// 不存在文件不报错（开源版/未授权版可用，§7 一视同仁）。
pub(crate) fn init_license(config: &GatewayConfig) -> LicenseInit {
    let env_path = std::env::var("GATEWAY_LICENSE_PATH").ok();
    let cfg_path = config.license.as_ref().and_then(|l| l.path.clone());
    let resolved = env_path
        .or(cfg_path)
        .unwrap_or_else(|| "./license.lic".to_string());
    let path = std::path::PathBuf::from(&resolved);
    let manager = Arc::new(gateway_core::license::LicenseManager::new(
        std::path::Path::new(default_license_clock_db()),
    ));
    // v2.0 注入 tier_quotas 配置：bootstrap 阶段已有 GatewayConfig 完整加载，直接拿 license 节
    // 缺省时 None → LicenseManager.current() 对"quota 全空"的 license 兜底为 DEFAULT_ABSENT_QUOTA（不再等于无限）
    if let Some(lic_cfg) = config.license.clone() {
        manager.set_quota_config(lic_cfg);
    }
    if let Err(e) = manager.load(&path) {
        // 启动期校验失败仅 warn：缺 license 文件也是合法起步态
        tracing::warn!("license load rejected: {} (continuing in degraded mode)", e);
    } else {
        match manager.current().status {
            gateway_core::license::LicenseStatus::Ok => tracing::info!(
                "license loaded from {} (tier={:?})",
                path.display(),
                manager.current().tier
            ),
            _ => tracing::warn!(
                "license loaded but invalid (continuing in degraded mode): {}",
                path.display()
            ),
        }
    }
    // v2.0 启动告警：tier_quotas 没写全四档时，这些档位会回落到代码内置默认表
    // （该档应有数值，不会退到开源版 absent 兜底），但运维无法在 config.json 里
    // 调整这几档的配额。配置缺失在启动时是唯一能提前发现它的时机。
    if let Some(lic_cfg) = config.license.as_ref() {
        let missing = lic_cfg.missing_tiers();
        if !missing.is_empty() {
            tracing::warn!(
                "license.tier_quotas missing tiers: {:?} — quotas for these tiers fall back to the built-in default table; write all four tiers in config.json to tune them per deployment",
                missing
            );
        }
        let s = manager.current();
        if s.present && s.quota_source == gateway_core::license::QuotaSource::TierMissing {
            tracing::warn!(
                "license tier {:?} has no tier_quotas mapping — quota taken from the built-in default table (max_points={:?}); add this tier to license.tier_quotas in config.json to customize it",
                s.tier,
                s.quota.max_points
            );
        }
    }
    LicenseInit { manager }
}

/// 启动 License 每日重校验后台任务（§7 refresh_loop）。
/// LicenseManager::apply_ntp_resync 在 NTP 校时成功时调用即可（§9）。
pub(crate) fn spawn_license_refresh_loop(manager: Arc<gateway_core::license::LicenseManager>) {
    spawn_supervised("license_refresh", move || {
        let m = manager.clone();
        async move {
            m.refresh_loop().await;
        }
    });
}

/// 启动 License 时钟基准对账任务（§9：NTP 校时成功 → ClockGuard 重置基准）。
///
/// NtpManager 每次校时成功会刷新 `last_sync`（NTP 服务器时间，毫秒），且不修改系统时钟；
/// 本任务按 `last_sync` 对账：发现新的成功校时即调 `apply_ntp_resync`——把回拨基准重置为
/// NTP 真实时间并立即重校验。覆盖两类场景：
/// 1. 断电 RTC 漂移超 48h 阈值 → 启动时判 Tampered 降级 core → 校时后自动洗白，无需重启；
/// 2. 运行中修改 NTP 配置后重新校时成功。
///
/// 首轮立即对账（启动早期 Step 3 已做过一次同步），此后 60s 周期。
pub(crate) fn spawn_license_ntp_resync_watch(
    license: Arc<gateway_core::license::LicenseManager>,
    ntp: Arc<gateway_core::platform::ntp::NtpManager>,
) {
    spawn_supervised("license_ntp_resync", move || {
        let license = license.clone();
        let ntp = ntp.clone();
        async move {
            // 上次已对账的 NTP 校时时间戳（毫秒）；None = 尚未见过成功校时
            let mut last_processed: Option<i64> = None;
            loop {
                let st = ntp.status();
                // source=="NTP" 才代表最近一次同步成功；RTC 后备时 last_sync 是旧值，跳过
                if st.source == "NTP" {
                    match st.last_sync {
                        Some(ts) if Some(ts) != last_processed => {
                            // NTP 时间为毫秒，ClockGuard 基准为秒
                            license.apply_ntp_resync(ts.div_euclid(1000));
                            last_processed = Some(ts);
                        }
                        _ => {}
                    }
                }
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            }
        }
    });
}
