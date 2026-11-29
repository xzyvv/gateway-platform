//! 装配阶段辅助函数（Step 12-13：Scheduler/GatewayRuntime/AppState/Web/北向/报警/透传 + 优雅停机）
//!
//! 对应 bootstrap 三段拆分中的 GatewayHandles 阶段，以及停机序列。
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：AppState 组装、版本基线落库、Step 12-13 装配主流程
//! - `deps`：AppState 重依赖（版本库 / OTA / 诊断 / 磁盘历史）与死信门面
//! - `web`：WebConfig 准备与 Web Server 启动
//! - `license`：License 加载与重校验 / NTP 对账任务
//! - `services`：报警引擎与透传模式启动

use std::sync::Arc;

use anyhow::{Context, Result};
use tracing::{info, warn};

use gateway_api::web::AppState;
use gateway_core::config::{ConfigLoader, GatewayConfig, WebConfig};
use gateway_core::engine::metrics::Metrics;
use gateway_core::engine::supervision::spawn_supervised;
use gateway_core::north::server::{MqttPacketPassthrough, NorthServer};
use gateway_core::runtime::{GatewayComponents, GatewayRuntime};
use gateway_core::south::bus::SerialManager;
use gateway_core::south::scheduler::Scheduler;

mod deps;
mod license;
mod services;
mod web;

pub(crate) use deps::{build_app_state_dependencies, AppDeps};
#[allow(unused_imports)] // 部分入口供 bootstrap 其它模块按原路径引用
pub(crate) use license::{
    init_license, spawn_license_ntp_resync_watch, spawn_license_refresh_loop, LicenseInit,
};
pub(crate) use services::{start_alarm_engine, start_passthrough_mode};
#[allow(unused_imports)] // 部分入口供 bootstrap 其它模块按原路径引用
pub(crate) use web::{
    config_loader_arc, generate_default_web_token, prepare_web_config, start_web_server,
};

use super::super::{CollectionChain, GatewayHandles, NorthProcessing};
use super::*;
use deps::open_dead_letter;
use gateway_core::shared::default_audit_log;

// ============================================================================
// AppState 构造 + 服务启动
// ============================================================================

/// `build_app_state` 的装配参数：bootstrap 装配点唯一，
/// 用结构体承载以避免超长参数列表（clippy::too_many_arguments）。
pub(crate) struct AppStateInputs<'a> {
    pub(crate) config: &'a GatewayConfig,
    pub(crate) config_loader: &'a ConfigLoader,
    pub(crate) scheduler: &'a Arc<Scheduler>,
    pub(crate) chain: &'a CollectionChain,
    pub(crate) north: &'a NorthProcessing,
    pub(crate) deps: AppDeps,
    pub(crate) web_cfg: &'a WebConfig,
    pub(crate) gateway: &'a Arc<GatewayRuntime>,
    pub(crate) passthrough_manager: &'a Option<Arc<MqttPacketPassthrough>>,
    pub(crate) north_servers: Vec<Arc<dyn NorthServer>>,
    pub(crate) license: Arc<gateway_core::license::LicenseManager>,
    pub(crate) cellular: Option<Arc<gateway_core::platform::cellular::CellularManager>>,
    /// 审计日志实例（由 bootstrap 提前创建，同时注入北向 Server 与 AppState）
    pub(crate) audit: Arc<gateway_core::engine::audit::AuditLog>,
}

/// 构造 AppState：把 chain / north / deps / web_cfg / gateway / passthrough 聚合到
/// 单一共享状态中。
pub(crate) fn build_app_state(inputs: AppStateInputs<'_>) -> Arc<AppState> {
    let AppStateInputs {
        config,
        config_loader,
        scheduler,
        chain,
        north,
        deps,
        web_cfg,
        gateway,
        passthrough_manager,
        north_servers,
        license,
        cellular,
        audit,
    } = inputs;
    use gateway_api::web::types::{ConfigRefs, NorthRefs, PlatformRefs, SouthRefs};
    Arc::new(AppState {
        config: ConfigRefs {
            config: arc_swap::ArcSwap::new(std::sync::Arc::new(config.clone())),
            config_loader: config_loader_arc(config_loader),
            config_reload_lock: Arc::new(tokio::sync::Mutex::new(())),
            version_store: deps.version_store.clone(),
            templates: chain.templates.clone(),
            uplink_test_history: deps.uplink_test_history.clone(),
            generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        },
        north: NorthRefs {
            ota: deps.ota.clone(),
            cert_manager: Arc::new(north.cert_manager.clone()),
            gateway: gateway.clone(),
            north_servers: north_servers.clone(),
            north_dispatcher: north.north_dispatcher.clone(),
            // 模拟消费者实例（恒存在）：Web 侧的状态接口与启停接口操作的就是它。
            sim_consumer: north.sim_consumer.clone(),
            // 北向队列观测句柄：/apin 从这里读积压/背压，不新增后台采样任务。
            north_feed: north.pipeline.north_sender(),
            // 死信查询/重投门面：独立打开 outbox 库（同文件第二连接，WAL 下安全）。
            // 打不开时降级为 Noop——死信是运维辅助能力，不该阻断网关启动。
            dead_letter: open_dead_letter(),
        },
        south: SouthRefs {
            scheduler: scheduler.clone(),
            queue: north.queue.clone(),
            realtime_bus: north.realtime_bus.clone(),
            passthrough: passthrough_manager.clone(),
        },
        platform: PlatformRefs {
            gpio: chain.gpio.clone(),
            ntp: chain.ntp.clone(),
            cellular,
            diagnostics: deps.diagnostics.clone(),
            metrics: deps.metrics.clone(),
            disk_history: deps.disk_history.clone(),
            heal_events: Arc::new(gateway_api::web::heal::HealEventStore::new()),
            license,
            // S2: 跨平台审计日志路径（与北向 Server 写回共用同一实例）
            audit,
            rate_rules: deps.rate_rules.clone(),
            quality_rule_store: deps.quality_rule_store.clone(),
            // DD-14：与 pipeline 共享同一质量规则运行时，写接口经此重装规则。
            quality_rule_installer: north.quality_rules.clone(),
            api_keys: deps.api_keys.clone(),
            sched_tasks: deps.sched_tasks.clone(),
            write_idempotency: Arc::new(
                gateway_api::web::write_idempotency::WriteIdempotencyStore::new(),
            ),
        },
        web: web_cfg.clone(),
        rate_limiter: Arc::new(gateway_api::web::middleware::RateLimiter::default()),
    })
}

// ============================================================================
// 阶段函数：Step 12-13（组装并启动服务）
// ============================================================================

/// P2-1：配置版本库为空时，用当前生效配置落一条基线快照。
///
/// 说明：`state.config` 是启动时解密/模板展开后的生效配置；`save_version`
/// 内部会重新加密敏感字段，因此落库的是可回滚的真实快照（各版本的读取
/// 接口仍按 GET /api/config 的口径脱敏）。失败只告警不阻塞启动——版本库
/// 不可用不应让网关起不来，用户仍可在配置页手动保存生成版本。
fn seed_baseline_config_version(state: &AppState) {
    let store = state.config.version_store.as_ref();
    let cfg = state.config.load_full();
    seed_baseline_version_if_empty(store, &cfg);
}

/// 版本库为空则落基线；返回是否新写入（便于单测断言）。
fn seed_baseline_version_if_empty(
    store: &gateway_core::config::ConfigVersionStore,
    config: &GatewayConfig,
) -> bool {
    match store.list_versions() {
        Ok(list) if list.is_empty() => match store.save_version(config, "initial baseline") {
            Ok(id) => {
                info!("config baseline version v{} saved", id);
                true
            }
            Err(e) => {
                warn!("failed to save config baseline version: {}", e);
                false
            }
        },
        Ok(_) => false,
        Err(e) => {
            warn!("failed to inspect config version history: {}", e);
            false
        }
    }
}

/// Step 12-13：组装并启动所有服务（Scheduler/GatewayRuntime/AppState/Web/HA/北向/报警/透传）。
///
/// 接收 `config_loader`（主函数保留所有权）用于 `AppState.config_loader`
/// 字段——`config_loader_arc(&config_loader)` 重建等价实例。
pub(crate) async fn assemble_and_start_services(
    config: &GatewayConfig,
    chain: &CollectionChain,
    north: &mut NorthProcessing,
    config_loader: &ConfigLoader,
    metrics: Arc<Metrics>,
) -> Result<(Arc<AppState>, GatewayHandles)> {
    // ===== Step 12: Scheduler =====
    // 1.2: metrics 由调用方注入（替代全局 metrics::get()）
    let gateway_metrics = metrics.clone();
    let scheduler = Arc::new(Scheduler::new(
        chain.collectors.clone(),
        chain.expanded_points.clone(),
        north.pipeline.clone(),
        gateway_metrics.clone(),
    ));
    scheduler.start();
    info!(
        "scheduler started with {} point(s)",
        chain.expanded_points.len()
    );

    // ===== 步骤 13 之前：构造 GatewayRuntime / AppState =====
    let disk_status = Arc::new(gateway_core::engine::monitor::health::DiskStatus::new());
    let gateway = Arc::new(GatewayRuntime::new(GatewayComponents {
        bus_managers: chain.bus_managers.clone(),
        mqtt: north.mqtt.clone(),
        scheduler: scheduler.clone(),
        queue: north.queue.clone(),
        ntp: chain.ntp.clone(),
        serial_mgr: SerialManager::new(),
        metrics: gateway_metrics.clone(),
        disk_status: disk_status.clone(),
        convert: north.convert.clone(),
        virtual_points: north.virtual_points.clone(),
    }));

    // Bug C8: 把配置里的 OTA 签名密钥接入运行时的 OtaManager——原实现恒传 None，
    // 导致 web.ota_signing_key 配了也从不验签（强制签名形同虚设）。
    // 未配置 → None（保持向后兼容）；配置了但 base64 不合法 → fail-closed 阻断启动。
    let ota_signing_key = match config
        .web
        .as_ref()
        .and_then(|w| w.ota_signing_key.as_deref())
    {
        Some(s) if !s.is_empty() => Some(
            gateway_core::platform::ota::parse_signing_key(s)
                .context("解析 web.ota_signing_key 失败")?,
        ),
        _ => None,
    };
    // DD-40 / ROI-43：固件验签公钥 = 编译内置 + web.ota_public_keys（hex）。
    // 任一把格式非法或超上限 → fail-closed 阻断启动，避免静默降级为「拒绝一切固件」。
    let extra_ota_keys = config
        .web
        .as_ref()
        .and_then(|w| w.ota_public_keys.as_deref())
        .unwrap_or(&[]);
    let ota_public_keys = gateway_core::platform::ota::parse_ota_public_keys(extra_ota_keys)
        .context("解析 web.ota_public_keys 失败")?;
    let deps =
        build_app_state_dependencies(ota_signing_key, ota_public_keys, gateway_metrics.clone())?;

    // ===== P4：硬件看门狗 abort 前的 flush 回调接线 =====
    // 看门狗超时 = 进程卡死，此时唯一的补救是在 `std::process::abort()` 前把
    // 内存态落盘。此前 `set_flush_callback` 零调用 ⇒ 该分支直接 abort，
    // 内存 fallback 缓冲里的数据点与 OTA 进行中标记全部丢失——
    // 保护机制在自己最该生效的场景下反而丢数据。
    //
    // 回调体全部同步执行（卡死场景下 tokio 运行时可能无法调度，异步路径不可用），
    // 实现见 core 的 `platform::watchdog_flush`；这里只做装配。
    gateway_core::platform::watchdog_flush::install_watchdog_flush(
        north.queue.clone(),
        deps.ota.clone(),
        std::path::PathBuf::from(gateway_core::shared::default_watchdog_state()),
    );
    info!(
        "watchdog flush callback installed (state={})",
        gateway_core::shared::default_watchdog_state()
    );

    spawn_software_watchdog(gateway_metrics.clone());

    let web_cfg = prepare_web_config(config)?;

    let passthrough_manager: Option<Arc<MqttPacketPassthrough>> = if config.mqtt.enabled {
        north.mqtt.clone().map(|mqtt_client| {
            MqttPacketPassthrough::new(mqtt_client, gateway.clone(), &config.mqtt.topic)
        })
    } else {
        None
    };

    // License 初始化（§12 路径解析 + §7 启动校验 + load）
    let license = init_license(config);

    // ===== Step 13f: 蜂窝模块（仅配置 enabled 时构造并启动）=====
    // 此前 PlatformRefs.cellular 硬编码 None：cellular 配置可写、可校验、可计费，
    // 但运行时从不实例化，`/api/cellular/status` 永远为空。此处按 enabled 构造并启动
    // （非 Linux 平台只跑 monitor/failover），实例交由 graceful_shutdown 统一停机。
    let cellular: Option<Arc<gateway_core::platform::cellular::CellularManager>> =
        config.cellular.clone().filter(|c| c.enabled).map(|cfg| {
            let mgr = gateway_core::platform::cellular::CellularManager::new(cfg);
            mgr.clone().start();
            info!("cellular manager started");
            mgr
        });

    // ===== Step 13c: 协议转换层（南向采集 -> 北向服务）=====
    //
    // 审计实例提前到北向 Server 启动之前：OPC UA 写回需要与 AppState 共用
    // 同一个 AuditLog（同一个写线程/文件句柄），避免两个实例并发写同一文件。
    let audit = Arc::new(gateway_core::engine::audit::AuditLog::new(
        std::path::PathBuf::from(default_audit_log()),
    ));
    let (north_servers, north_dispatcher_run) = start_north_servers(
        config,
        &north.north_dispatcher,
        &north.cert_pair,
        &north.cert_manager,
        &gateway,
        &audit,
        &chain.expanded_points,
    );

    let app_state = build_app_state(AppStateInputs {
        config,
        config_loader,
        scheduler: &scheduler,
        chain,
        north: &*north,
        deps,
        web_cfg: &web_cfg,
        gateway: &gateway,
        passthrough_manager: &passthrough_manager,
        north_servers: north_servers.clone(),
        license: license.manager.clone(),
        cellular: cellular.clone(),
        audit: audit.clone(),
    });

    // ===== P2-1: 保证配置版本库有基线快照 =====
    // 版本快照此前只在 POST /api/config 保存时写入：全新安装/换机导入后从未通过
    // 网页保存过配置，版本列表就是空的，"回滚到出厂配置"入口形同虚设。启动时
    // 若版本库为空，就把当前生效配置落成基线（后续保存会自然追加新版本）。
    seed_baseline_config_version(&app_state);

    // 启动 license 每日重校验后台任务（§7 refresh_loop）
    spawn_license_refresh_loop(license.manager.clone());
    // 启动 NTP 校时 → 时钟基准对账任务（§9：断电恢复场景自动洗白，无需重启）
    spawn_license_ntp_resync_watch(license.manager.clone(), chain.ntp.clone());
    // 历史保留天数与 license 无关（v2.1：配额只管采集点数），队列启动即固定 30 天，
    // 由 maintenance 周期按 FIFO 截断执行；如需调整走运维配置，不再随 license 变化。

    // ===== Step 13i: 计划任务调度执行器 =====
    // 轮询 scheduled_tasks 表的到期任务并执行（读点位/备份配置/NTP 校时）。
    // panic 由 spawn_supervised 按退避重启，任务执行失败只回写记录不影响循环。
    {
        let st = app_state.clone();
        spawn_supervised("scheduled_tasks", move || {
            let st = st.clone();
            async move {
                gateway_api::web::api::access::executor::run_loop(st).await;
            }
        });
        info!("scheduled task executor started");
    }

    // ===== Step 13a: 启动 Web Server =====
    // r74-SD1：捕获 ShutdownSignal + run 句柄，透传到停机序（停机最前触发）。
    let (web_shutdown, web_run) = start_web_server(&app_state, &web_cfg)?;

    // ===== Step 13d: 报警引擎（限值报警 + MQTT 上报）=====
    // r73-SD1：捕获 AlarmEngine + run 句柄，透传到停机序。
    let (alarm_engine, alarm_engine_run) =
        start_alarm_engine(chain, north, &config.mqtt.topic, gateway_metrics.clone());

    // ===== Step 13e: 透传模式（透明传输）=====
    // r73-SD1：捕获 MqttPacketPassthrough + run 句柄，透传到停机序。
    let (passthrough, passthrough_run) =
        start_passthrough_mode(&passthrough_manager, &config.mqtt.topic);

    // ===== 后台监控任务 =====
    // Bug 85: spawn_disk_monitor 内部使用 spawn_supervised（self-recovery），
    // 不返回 JoinHandle，因此 health_handles 始终为空；graceful_shutdown 中
    // 的 abort() 在空 Vec 上是 no-op（符合预期）。
    let health_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    // ===== Step 13g: 自愈执行器（opt-in，默认关闭，存量部署零影响）=====
    // P4: 参数从 `[self_heal]` 配置节读取（缺省即 enabled=false）→ 默认不 spawn，
    // 运行时不产生任何调用者，行为与接入前一致。
    let self_heal = {
        let settings: gateway_api::web::heal::SelfHealSettings =
            config.self_heal.clone().map(Into::into).unwrap_or_default();
        if settings.enabled {
            let (cancel, handle) =
                gateway_api::web::heal::spawn_executor(app_state.clone(), settings);
            info!("self-heal executor started");
            Some(SelfHealShutdown { cancel, handle })
        } else {
            info!("self-heal executor disabled (opt-in; enable via [self_heal] config)");
            None
        }
    };

    // P3：统一北向通道表——顺序即停机序：webhook（NorthProcessing 已装入，
    // mem::take 保持原顺序）-> 报警引擎 -> 透传管理器。
    let mut north_channels = std::mem::take(&mut north.channels);
    north_channels.extend(NorthChannel::new(
        "alarm engine",
        alarm_engine,
        alarm_engine_run,
    ));
    north_channels.extend(NorthChannel::new(
        "passthrough",
        passthrough,
        passthrough_run,
    ));

    Ok((
        app_state,
        GatewayHandles {
            scheduler,
            north_servers,
            health_handles,
            cellular,
            self_heal,
            // r66-SD1：NorthDispatcher run 循环 JoinHandle（fan-out 退出等待）。
            north_dispatcher_run: Some(north_dispatcher_run),
            // P3：北向 run 循环通道表（顺序即停机序）。
            north_channels,
            // r74-SD1：Web 停机信号 + run 句柄，停机序最前触发优雅停机。
            web_shutdown: Some(web_shutdown),
            web_run: Some(web_run),
        },
    ))
}

#[cfg(test)]
mod baseline_version_tests {
    use super::*;

    /// P2-1 回归：空版本库落基线且幂等。
    ///
    /// 线上问题：版本库只在网页保存配置时写入，全新部署从未保存过配置，
    /// `GET /api/config/versions` 永远是空列表（"回滚到出厂配置"无从谈起）。
    #[test]
    fn seeds_baseline_only_when_history_is_empty() {
        // 用文件库而非 ":memory:"：与其他 Store 一样走长驻连接，
        // 内存库在 Store drop 后即消失，不利于断言落盘结果。
        let tmp = tempfile::tempdir().expect("create temp dir");
        let db_path = tmp.path().join("version-baseline.db");
        let store =
            gateway_core::config::ConfigVersionStore::new(db_path.to_str().unwrap()).unwrap();
        let cfg = GatewayConfig::default();

        assert!(
            seed_baseline_version_if_empty(&store, &cfg),
            "空版本库应落基线快照"
        );
        let versions = store.list_versions().unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].note, "initial baseline");

        // 幂等：已有历史时重启不再写第二条基线
        assert!(!seed_baseline_version_if_empty(&store, &cfg));
        assert_eq!(store.list_versions().unwrap().len(), 1);

        // 回滚输入可用：基线快照能按 id 读回，且是完整配置 JSON（含 schema_version）
        let baseline = store.get_version(1).unwrap().expect("baseline readable");
        assert!(
            baseline.config_json.contains("schema_version"),
            "基线快照应为可回滚的完整配置, got {}",
            baseline.config_json
        );
    }
}
