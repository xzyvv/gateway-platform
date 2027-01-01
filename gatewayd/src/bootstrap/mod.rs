//! 网关启动流程（gatewayd 二进制：main.rs 仅保留入口，启动逻辑在此）
//!
//! 启动编排整体位于 gatewayd；gateway-core 引擎侧仅保留启动期共享支撑
//! （`gateway_core::runtime::GatewayRuntime` 与 `gateway_core::shared::*`），避免引擎反向依赖二进制。
//!
//! 13 步启动（§11）：
//!  1. 加载配置（ConfigLoader + validate_all）
//!  2. 初始化日志（JSON + 日志轮转）
//!  3. 启动看门狗（软件 + 可选硬件）
//!  4. 初始化 NTP 同步
//!  6. 打开串口总线 + BusManager
//!  7. 初始化 Collector（ProtocolRegistry 创建）
//!  8. 初始化 SQLite 队列（DataQueue）
//!  9. 初始化 MQTT 客户端（可选）

//! 11. 初始化 EdgeProcessor + ProcessingPipeline
//! 12. 启动 Scheduler（按协议 + 总线分组）
//! 13. 启动 Web Server（带 api_token 校验）
//!
//! god 函数拆分（保留所有 spawn 时机与行为）：
//! - `init_collection_chain`：Step 2-7（helpers/collection.rs）
//! - `init_north_and_processing`：Step 8-11（helpers/north.rs）
//! - `assemble_and_start_services`：Step 12-13（helpers/assemble.rs）

use std::sync::Arc;

use anyhow::{Context, Result};
use tracing::info;

use gateway_core::config::ConfigLoader;
use gateway_core::engine::shutdown::wait_for_shutdown;
use gateway_core::shared::default_config_path;

mod helpers;
use helpers::*;

/// 启动期清理守卫：覆盖正常退出与**任何** `?` 提前返回两条路径。
///
/// r15-WD8 (fix)：原实现把 `graceful_shutdown` 与 `shutdown_logging` 写在
/// `run_with_config_path` 末尾，但 Step 1（配置加载）、Step 2-7、Step 8-11、
/// Step 12-13 四处的 `?` 会直接从函数 return，绕过全部清理。现场表现：
/// Linux 上配置校验失败 → 进程退出但 Step 3 已启动的硬件看门狗仍 armed
/// → 15s 内无人喂狗 → 整机复位 → systemd 拉起 → 再次失败 → 启动-崩溃死循环。
/// 原注释声称末尾调用「覆盖启动失败提前 return」与实际控制流不符。
///
/// 两个清理动作都幂等（`stop_platform_watchdog` 的 fd `take` 后为 no-op，
/// `shutdown_logging` 的 WorkerGuard `take` 后为 no-op），因此正常路径上
/// graceful_shutdown 已做过的清理不会重复产生副作用。
struct StartupCleanupGuard;

fn cleanup_on_startup_exit() {
    gateway_core::platform::hardware_watchdog::stop_platform_watchdog();
    gateway_core::engine::logging::shutdown_logging();
}

impl Drop for StartupCleanupGuard {
    fn drop(&mut self) {
        cleanup_on_startup_exit();
    }
}

//  ============================================================================
// 3 个结构体承载子函数之间的依赖传递
// ============================================================================

/// 采集链（Step 2-7 产物）：logging/watchdog/NTP/串口总线/采集器初始化结果。
pub(crate) struct CollectionChain {
    pub(crate) ntp: Arc<gateway_core::platform::NtpManager>,
    pub(crate) bus_managers:
        std::collections::HashMap<String, Arc<gateway_core::south::bus::BusManager>>,
    pub(crate) collectors:
        std::collections::HashMap<String, Arc<dyn gateway_core::south::protocol::Collector>>,
    pub(crate) expanded_points: Vec<gateway_core::config::PointConfig>,
    pub(crate) templates: Arc<gateway_core::config::TemplateManager>,
}

/// 北向与处理链（Step 8-11 产物）：队列/证书/MQTT/Pipeline/实时总线。
pub(crate) struct NorthProcessing {
    pub(crate) queue: Arc<gateway_core::queue::DataQueue>,
    pub(crate) cert_manager: gateway_core::crypto::cert::CertManager,
    pub(crate) cert_pair: Option<gateway_core::crypto::cert::CertPair>,
    pub(crate) mqtt: Option<Arc<gateway_core::north::mqtt::MqttClient>>,
    /// Webhook 运行通道管理器（当前客户端 / run 句柄 / connector 注册，支持热重载）
    pub(crate) webhook_runtime: Option<Arc<gateway_core::north::webhook::WebhookRuntime>>,
    pub(crate) pipeline: Arc<gateway_core::pipeline::ProcessingPipeline>,
    /// 虚拟点位引擎（与 pipeline 共享同一实例；GatewayRuntime 持有用于热重载 swap 与 API 查询）
    pub(crate) virtual_points: Arc<gateway_core::pipeline::VirtualPointEngine>,
    pub(crate) realtime_bus: Arc<gateway_core::pipeline::RealtimeBus>,
    pub(crate) north_dispatcher: Arc<gateway_core::north::NorthDispatcher>,
    /// P3：北向 run 循环通道表（webhook 等，非 Clone 的 JoinHandle）；
    /// 装配阶段补充报警引擎后交给 graceful_shutdown 统一停机。
    pub(crate) channels: Vec<NorthChannel>,
}

/// 网关服务句柄（Step 12-13 产物）：主函数等待退出与优雅停机时使用。
pub(crate) struct GatewayHandles {
    pub(crate) scheduler: Arc<gateway_core::south::scheduler::Scheduler>,
    pub(crate) health_handles: Vec<tokio::task::JoinHandle<()>>,
    /// 自愈执行器停机句柄（仅 [self_heal] opt-in 启用时 Some），停机时交给 graceful_shutdown。
    pub(crate) self_heal: Option<SelfHealShutdown>,
    /// r66-SD1：NorthDispatcher run 循环 JoinHandle，停机时在 shutdown_token
    /// 触发后 await 其退出——确保 fan-out task 真正停掉再推进停机序。
    pub(crate) north_dispatcher_run: Option<tokio::task::JoinHandle<()>>,
    /// P3：北向 run 循环通道表（webhook / 报警），
    /// 停机序按表顺序统一 stop + await。
    pub(crate) north_channels: Vec<NorthChannel>,
    /// r74-SD1：Web 优雅停机信号（step 13a 必 Some），停机序**最前**触发，
    /// 阻止停机窗口内继续接受写请求。
    pub(crate) web_shutdown: Option<gateway_api::web::ShutdownSignal>,
    /// r74-SD1：Web run 循环 JoinHandle，触发停机信号后 await 其真正退出。
    pub(crate) web_run: Option<tokio::task::JoinHandle<()>>,
}

// ============================================================================
// 入口
// ============================================================================

/// 网关入口：完整启动流程 + 等待停机
pub async fn run() -> Result<()> {
    run_with_config_path(default_config_path()).await
}

/// 指定配置文件路径启动（便于测试和回滚）
pub async fn run_with_config_path(config_path: &str) -> Result<()> {
    // r15-WD8：必须在**第一个 `?` 之前**建立；Drop 覆盖所有提前 return。
    let _startup_cleanup = StartupCleanupGuard;

    // P3-5：在任何初始化之前记录进程启动时刻，供 /api/diagnostics/gateway
    // 与 /api/watchdog/services 区分「进程运行时长」与「主机开机时长」
    gateway_api::web::uptime::mark_process_start();

    // ===== Step 1: 加载配置（保留在主函数：config_loader 需供 AppState 使用）=====
    let config_loader = ConfigLoader::new(config_path);
    let config = config_loader
        .load()
        .with_context(|| format!("加载配置失败: {}", config_path))?;
    info!("config loaded from {}", config_path);

    // ===== 创建 metrics 实例（1.2：全局单例改为注入）=====
    use gateway_core::engine::metrics::Metrics;
    use std::sync::Arc;
    let metrics = Arc::new(Metrics::new());
    // 1.2: 初始化 supervision 基础设施层 metrics（供 spawn_supervised 等内部读取）
    gateway_core::engine::supervision::init(metrics.clone());

    // 配置域共享库（config_versions.db）承载 api_access_logs /
    // disk_history 等表均有行数 retention，但 SQLite
    // 默认不会把 DELETE 释放的页还给文件系统 → 文件只增不减。
    // 在创建任何 Store 长驻连接之前做一次性 auto_vacuum 转换
    // （已有库需要跑一次 VACUUM），之后由 storage_maintenance 周期回收。
    gateway_core::engine::monitor::db_maintenance::ensure_incremental_auto_vacuum(
        std::path::Path::new(gateway_core::shared::default_version_db()),
    );

    // ===== Step 2-7: 采集链初始化（logging/watchdog/NTP/串口/采集器）=====
    let chain = init_collection_chain(&config, metrics.clone()).await?;
    // ===== Step 8-11: 北向与处理链初始化（队列/证书/MQTT/Pipeline）=====
    // P3：mut 供 assemble 取走北向通道表（含非 Clone 的 JoinHandle）。
    // （非 Clone，只能 move 给 ShutdownInputs）。
    let mut north = init_north_and_processing(&config, &chain, metrics.clone()).await?;

    // 报警引擎与磁盘告警共享的热更新状态：初始点位阈值、发布端口与 topic 前缀；
    // 配置/模板热重载时由 GatewayRuntime 更新。
    let alarm_points: Vec<_> = chain
        .expanded_points
        .iter()
        .filter(|p| p.alarm_high.is_some() || p.alarm_low.is_some())
        .cloned()
        .collect();
    // 报警发布端口：MQTT 与 Webhook 任一/同时启用时都接收报警事件（同时启用则扇出）
    let mut alarm_publishers: Vec<std::sync::Arc<dyn gateway_core::engine::ports::AlarmPublisher>> =
        Vec::new();
    if let Some(m) = north.mqtt.clone() {
        alarm_publishers.push(m as std::sync::Arc<dyn gateway_core::engine::ports::AlarmPublisher>);
    }
    if let Some(w) = north
        .webhook_runtime
        .as_ref()
        .and_then(|rt| rt.current_client())
    {
        alarm_publishers.push(w as std::sync::Arc<dyn gateway_core::engine::ports::AlarmPublisher>);
    }
    let alarm_publisher =
        gateway_core::north::alarm_fanout::FanoutAlarmPublisher::compose(alarm_publishers);
    let alarm_state = std::sync::Arc::new(gateway_core::engine::alarm::AlarmRuntimeState::new(
        alarm_points,
        alarm_publisher,
        &config.mqtt.topic,
        config.mqtt.effective_gateway_id(),
    ));
    alarm_state.set_alarm_topic(config.mqtt.alarm_topic.clone());

    // ===== Step 12-13: 组装并启动服务（Scheduler/GatewayRuntime/AppState/Web/北向/报警）=====
    let (app_state, handles) = assemble_and_start_services(
        &config,
        &chain,
        &mut north,
        &config_loader,
        metrics.clone(),
        alarm_state.clone(),
    )
    .await?;

    // ===== 后台监控任务 =====
    // spawn_disk_monitor 内部使用 spawn_supervised（self-recovery），
    // 不返回 JoinHandle，因此 health_handles 始终为空；graceful_shutdown 中
    // 的 abort() 在空 Vec 上是 no-op。
    //
    // 分级告警（25%/15%/10%）：档位变化时主动外呼一条系统级告警到
    // `<mqtt_topic>/system/alarm`，把"磁盘快满了"从写满后的静默丢数据
    // 提前到写满前几天可见。未配置 MQTT 时 notifier 无发布端口 —— 档位仍会
    // 记录并暴露到 /api/metrics 与 /health/report，只是没有外呼通道。
    // 与报警引擎共享 alarm_state：MQTT 热重载后发布端口与 topic 同步更新。
    let disk_alarm = std::sync::Arc::new(
        gateway_core::engine::monitor::health::DiskAlarmNotifier::new_with_state(
            alarm_state.clone(),
        ),
    );
    gateway_core::engine::monitor::health::spawn_disk_monitor(
        north.queue.clone(),
        app_state.platform.disk_history.clone(),
        app_state.north.gateway.disk_status().clone(),
        metrics.clone(),
        Some(disk_alarm),
    );

    // r52-MEM1：进程 RSS 自监控。补齐 health.rs 模块文档承诺的"内存 RSS 监控"。
    // 30s 粒度采集，写入 `gateway_process_rss_bytes` gauge（Prometheus 暴露）。
    // 同样走 spawn_supervised：panic 自恢复，不返回 JoinHandle。
    gateway_core::engine::monitor::health::spawn_memory_monitor(metrics.clone());

    // 存储维护：配置库周期 incremental_vacuum + 两个业务库的占用/空闲页采样。
    // 暴露 gateway_db_size_bytes / gateway_db_freelist_pages / gateway_aggregated_rows，
    // 让「删除是否真的把空间还给了文件系统」在现场可见。
    gateway_core::engine::monitor::db_maintenance::spawn_storage_maintenance(
        gateway_core::shared::default_db_path().to_string(),
        gateway_core::shared::default_version_db().to_string(),
        metrics.clone(),
    );

    // P8：outbox 积压深度采样 → `gateway_outbox_pending` gauge。
    // 该 gauge 此前无任何写入点（恒 0），导致「上行通道堵死」在监控上完全不可见。
    // 采样任务自己持有一条指向共享 outbox 文件的连接，统计全协议合计待发数，
    // 与 MQTT / Webhook 的启用组合解耦（任一协议积压都能被看到）。
    gateway_core::north::outbox_monitor::spawn_outbox_pending_monitor(
        std::path::PathBuf::from(gateway_core::shared::default_outbox_db()),
        metrics.clone(),
    );

    // ===== P0-3: 队列健康 → 告警联动（无条件启动）=====
    // 旧实现只在 `mqtt.is_some()` 时启动，网线直连调试（未配 MQTT）时没有任何
    // 采样者 → 积压 14.9 万条、`today_alerts` 仍恒为 0，告警链路整体失明。
    // 现在无论有无消费者都启动；判定交给 core 的 `queue_health`：
    // 有消费者时才把「超过背压阈值」当故障，无消费者时队列兼作本地历史库，
    // 只在存量达到预警阈值（warn）与逼近硬上限（critical）时告警。
    // 内置模拟消费者同样是队列的消费者：它会真的把队列数据消费掉（出队 → 处理 → ack），
    // 不是「只进不出」的积压库。故 has_consumer 判定必须把它算进去，
    // 否则启用它反而会让「无消费者」告警继续误报。
    //
    // 判定口径与 Web API 完全同源：`NorthRefs::has_north_consumer()`（实时 MQTT
    // 客户端 + 模拟消费者实际运行态）。这里传**运行期探针**而不是启动期快照：
    // 模拟消费者可被 API 随时启停，MQTT 客户端也会被热重载替换，
    // 启动期求值一次会让后台告警与 `/health/ready`、`/api/health/report`、
    // `/api/watchdog/services` 给出互斥结论。
    let north_refs = app_state.north.clone();
    let has_north_consumer = Arc::new(move || north_refs.has_north_consumer());
    north.queue.spawn_backlog_alarm_monitor(has_north_consumer);
    info!(
        "queue health alarm monitor started (north_consumer={})",
        app_state.north.has_north_consumer()
    );

    // ===== 等待退出信号 =====
    wait_for_shutdown().await;
    info!("shutdown signal received, draining...");

    // ===== 优雅停机 =====
    let GatewayHandles {
        scheduler,
        health_handles,
        self_heal,
        // r66-SD1：NorthDispatcher run 循环 JoinHandle（始终 Some）。
        north_dispatcher_run,
        // P3：北向 run 循环通道表。
        north_channels,
        // r74-SD1：Web 停机信号 + run 句柄（停机序最前触发）。
        web_shutdown,
        web_run,
    } = handles;
    graceful_shutdown(ShutdownInputs {
        scheduler,
        pipeline: north.pipeline.clone(),
        north_dispatcher: north.north_dispatcher.clone(),
        mqtt: north.mqtt.clone(),
        queue: north.queue.clone(),
        ntp: chain.ntp.clone(),
        health_handles,
        self_heal,
        // r66-SD1：NorthDispatcher run 循环 JoinHandle，
        // graceful_shutdown 在 north_dispatcher.shutdown_token() 后 await。
        north_dispatcher_run,
        // N14：Webhook 运行通道（支持热重载，停机时取当前客户端/run 收尾）。
        webhook_runtime: north.webhook_runtime.clone(),
        // P3：北向 run 循环通道表（报警）。
        north_channels,
        // r74-SD1：Web 停机信号 + run 句柄——停机序最前触发优雅停机。
        web_shutdown,
        web_run,
        // S04: 注入 metrics 给 graceful_shutdown，超时后 +1 shutdown_forced_total
        metrics: metrics.clone(),
    })
    .await;

    info!("gateway stopped cleanly");
    // OP-5：日志冲刷由函数入口的 `StartupCleanupGuard` 统一负责（见该文件顶部）。
    // 其 Drop 发生在 `info!` 之后、函数返回之前，既覆盖正常停机也覆盖启动失败
    // 提前 return；此处不再显式调用，避免两处语义漂移。
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 清理动作必须可重复调用：正常路径上 graceful_shutdown 已解除过看门狗，
    /// 守卫 Drop 会再调一次；日志 guard 同理。
    #[test]
    fn startup_cleanup_is_idempotent() {
        cleanup_on_startup_exit();
        cleanup_on_startup_exit();
    }

    /// 文本契约：守卫必须在第一处 `?`（配置加载）之前建立。
    /// 项目已有 arch_deps.rs 文本扫描门禁，风格一致。
    #[test]
    fn cleanup_guard_precedes_first_early_return() {
        let src = include_str!("mod.rs");
        let guard = src
            .find("let _startup_cleanup = StartupCleanupGuard;")
            .expect("启动清理守卫必须存在");
        let first_load = src.find("config_loader").expect("配置加载调用必须存在");
        assert!(
            guard < first_load,
            "守卫必须建立在配置加载之前，否则加载失败提前 return 仍会绕过清理"
        );
        let call = "shutdown_logging".to_owned() + "()";
        assert_eq!(
            src.matches(&call).count(),
            1,
            "日志冲刷只能由守卫唯一负责，避免两处语义漂移"
        );
    }

    /// 配置文件存在但 JSON 非法时必须 fail-fast（且错误里带路径），
    /// 不能像「文件不存在」那样回落默认配置——后者是首次装机生成默认配置的
    /// 正常路径，前者则说明文件被写坏，静默回落会让现场以为配置已生效。
    #[tokio::test]
    async fn startup_fails_on_malformed_config_json() {
        let dir = tempfile::tempdir().expect("创建临时目录");
        let path = dir.path().join("broken-config.json");
        std::fs::write(&path, "{ \"web\": ").expect("写入坏配置");
        let err = run_with_config_path(path.to_str().expect("临时路径为 UTF-8"))
            .await
            .expect_err("非法 JSON 必须返回 Err");
        let msg = format!("{err:#}");
        assert!(msg.contains("加载配置失败"), "错误链应带阶段上下文: {msg}");
        assert!(
            msg.contains("broken-config.json"),
            "错误链应带配置路径，便于现场定位: {msg}"
        );
    }
}
