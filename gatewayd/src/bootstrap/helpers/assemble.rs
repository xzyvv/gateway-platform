//! 装配阶段辅助函数（Step 12-13：Scheduler/GatewayRuntime/AppState/Web/北向/报警 + 优雅停机）
//!
//! 对应 bootstrap 三段拆分中的 GatewayHandles 阶段，以及停机序列。
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：AppState 组装、Step 12-13 装配主流程
//! - `deps`：AppState 重依赖（诊断 / 磁盘历史）与 Outbox 待发统计门面
//! - `web`：WebConfig 准备与 Web Server 启动
//! - `services`：报警引擎启动

use std::sync::Arc;

use anyhow::Result;
use tracing::info;

use gateway_api::web::AppState;
use gateway_core::config::{ConfigLoader, GatewayConfig, WebConfig};
use gateway_core::engine::metrics::Metrics;
use gateway_core::runtime::{GatewayComponents, GatewayRuntime};
use gateway_core::south::bus::SerialManager;
use gateway_core::south::scheduler::Scheduler;

mod deps;
mod services;
mod web;

pub(crate) use deps::{build_app_state_dependencies, AppDeps};
pub(crate) use services::start_alarm_engine;
#[allow(unused_imports)] // 部分入口供 bootstrap 其它模块按原路径引用
pub(crate) use web::{
    config_loader_arc, generate_default_web_token, prepare_web_config, start_web_server,
};

use super::super::{CollectionChain, GatewayHandles, NorthProcessing};
use super::*;
use deps::open_outbox_stats;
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
    /// 审计日志实例（由 bootstrap 提前创建并注入 AppState）
    pub(crate) audit: Arc<gateway_core::engine::audit::AuditLog>,
}

/// 构造 AppState：把 chain / north / deps / web_cfg / gateway 聚合到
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
        audit,
    } = inputs;
    use gateway_api::web::types::{ConfigRefs, NorthRefs, PlatformRefs, SouthRefs};
    Arc::new(AppState {
        config: ConfigRefs {
            config: arc_swap::ArcSwap::new(std::sync::Arc::new(config.clone())),
            config_loader: config_loader_arc(config_loader),
            config_reload_lock: Arc::new(tokio::sync::Mutex::new(())),
            templates: chain.templates.clone(),
            generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        },
        north: NorthRefs {
            cert_manager: Arc::new(north.cert_manager.clone()),
            gateway: gateway.clone(),
            north_dispatcher: north.north_dispatcher.clone(),
            // 北向队列观测句柄：/apin 从这里读积压/背压，不新增后台采样任务。
            north_feed: north.pipeline.north_sender(),
            // Outbox 待发统计门面：独立打开 outbox 库（同文件第二连接，WAL 下安全）。
            // 打不开时降级为 Noop，只影响状态页待发量展示，不阻断网关启动。
            outbox: open_outbox_stats(),
        },
        south: SouthRefs {
            scheduler: scheduler.clone(),
            queue: north.queue.clone(),
            realtime_bus: north.realtime_bus.clone(),
        },
        platform: PlatformRefs {
            ntp: chain.ntp.clone(),
            diagnostics: deps.diagnostics.clone(),
            metrics: deps.metrics.clone(),
            disk_history: deps.disk_history.clone(),
            heal_events: Arc::new(gateway_api::web::heal::HealEventStore::new()),
            // S2: 跨平台审计日志路径
            audit,
            write_idempotency: Arc::new(
                gateway_api::web::write_idempotency::WriteIdempotencyStore::new(),
            ),
        },
        web: web_cfg.clone(),
        rate_limiter: Arc::new(gateway_api::web::middleware::RateLimiter::default()),
        sessions: if web_cfg.session_persist {
            let path = gateway_api::web::session::SessionStore::resolve_persist_path();
            info!("web session persistence enabled: {}", path.display());
            gateway_api::web::session::SessionStore::with_persistence(
                path,
                std::time::Duration::from_secs(web_cfg.session_idle_secs),
                std::time::Duration::from_secs(web_cfg.session_abs_secs),
            )
        } else {
            gateway_api::web::session::SessionStore::new()
        },
    })
}

// ============================================================================
// 阶段函数：Step 12-13（组装并启动服务）
// ============================================================================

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
    alarm_state: Arc<gateway_core::engine::alarm::AlarmRuntimeState>,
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
        virtual_points: north.virtual_points.clone(),
        alarm_state: Some(alarm_state.clone()),
        webhook_runtime: north.webhook_runtime.clone(),
    }));

    let deps = build_app_state_dependencies(gateway_metrics.clone())?;

    // ===== P4：硬件看门狗 abort 前的 flush 回调接线 =====
    // 看门狗超时 = 进程卡死，此时唯一的补救是在 `std::process::abort()` 前把
    // 内存态落盘。此前 `set_flush_callback` 零调用 ⇒ 该分支直接 abort，
    // 内存 fallback 缓冲里的数据点全部丢失——
    // 保护机制在自己最该生效的场景下反而丢数据。
    //
    // 回调体全部同步执行（卡死场景下 tokio 运行时可能无法调度，异步路径不可用），
    // 实现见 core 的 `platform::watchdog_flush`；这里只做装配。
    gateway_core::platform::watchdog_flush::install_watchdog_flush(
        north.queue.clone(),
        std::path::PathBuf::from(gateway_core::shared::default_watchdog_state()),
    );
    info!(
        "watchdog flush callback installed (state={})",
        gateway_core::shared::default_watchdog_state()
    );

    spawn_software_watchdog(gateway_metrics.clone());

    let web_cfg = prepare_web_config(config)?;

    // ===== Step 13c: 北向服务启动 =====
    //
    // 审计实例在 Web / 北向服务装配前创建，供 AppState 与自治组件共用同一 AuditLog。
    let audit = Arc::new(gateway_core::engine::audit::AuditLog::new(
        std::path::PathBuf::from(default_audit_log()),
    ));
    let north_dispatcher_run = start_north_runtime(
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
        audit: audit.clone(),
    });

    // MQTT 反向控制写执行器：AppState 就绪后注入，复用统一写服务；
    // 热重载重建 MQTT 客户端时由 GatewayRuntime 沿用同一执行器。
    let mqtt_executor: Arc<dyn gateway_core::north::mqtt::PointWriteExecutor> = Arc::new(
        gateway_api::web::mqtt_command::MqttCommandExecutor::new(&app_state),
    );
    gateway.set_mqtt_command_executor(Some(mqtt_executor));

    // ===== Step 13a: 启动 Web Server =====
    // r74-SD1：捕获 ShutdownSignal + run 句柄，透传到停机序（停机最前触发）。
    let (web_shutdown, web_run) = start_web_server(&app_state, &web_cfg)?;

    // ===== Step 13d: 报警引擎（限值报警 + MQTT 上报）=====
    // r73-SD1：捕获 AlarmEngine + run 句柄，透传到停机序。
    let (alarm_engine, alarm_engine_run) =
        start_alarm_engine(chain, north, config, alarm_state, gateway_metrics.clone());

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
    // mem::take 保持原顺序）-> 报警引擎。
    let mut north_channels = std::mem::take(&mut north.channels);
    north_channels.extend(NorthChannel::new(
        "alarm engine",
        alarm_engine,
        alarm_engine_run,
    ));

    Ok((
        app_state,
        GatewayHandles {
            scheduler,
            health_handles,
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
