//! 采集链辅助函数（Step 2-7：logging/watchdog/NTP/串口/采集器）
//!
//! 对应 bootstrap 三段拆分中的 CollectionChain 阶段。

use std::collections::HashMap;
use std::sync::Arc;
// Duration 仅在 linux 平台的硬件看门狗启动分支中使用，cfg-gate 避免其他平台 unused 警告。
#[cfg(target_os = "linux")]
use std::time::Duration;

use anyhow::Result;
use tracing::{info, warn};

use gateway_core::config::{GatewayConfig, NtpConfig, PointConfig, TemplateManager};
use gateway_core::platform::NtpManager;
#[cfg(target_os = "linux")]
use gateway_core::platform::Watchdog;
use gateway_core::south::bus::{BusManager, SerialManager};
use gateway_core::south::protocol::Collector;

use gateway_core::shared::{default_template_builtin, default_template_custom};

use super::super::CollectionChain;

/// 打开所有串口/TCP 总线，返回 SerialManager 和按端口名索引的 BusManager 映射。
///
/// 打开失败的总线会被跳过并汇总到单条 warn 日志（Bug 86），
/// 避免 N 条 warn 被海量 trace 淹没。
pub(crate) fn open_serial_buses(
    config: &GatewayConfig,
    metrics: Arc<gateway_core::engine::metrics::Metrics>,
) -> (SerialManager, HashMap<String, Arc<BusManager>>) {
    let serial_mgr = SerialManager::new();
    let mut bus_managers: HashMap<String, Arc<BusManager>> = HashMap::new();
    let mut bus_open_errors = Vec::new();

    for bus_cfg in &config.buses {
        let serial = if bus_cfg.tcp_addr.is_some() {
            None
        } else {
            match serial_mgr.open_bus(bus_cfg) {
                Ok(s) => Some(s),
                Err(e) => {
                    bus_open_errors.push((bus_cfg.port_name.clone(), e.to_string()));
                    continue;
                }
            }
        };
        let bm = BusManager::spawn(bus_cfg, serial, metrics.clone());
        bus_managers.insert(bus_cfg.port_name.clone(), Arc::new(bm));
    }

    if !bus_open_errors.is_empty() {
        let ports: Vec<&str> = bus_open_errors.iter().map(|(p, _)| p.as_str()).collect();
        warn!(
            "failed to open {}/{} bus(es): [{}]",
            bus_open_errors.len(),
            config.buses.len(),
            ports.join(", ")
        );
        for (port, err) in &bus_open_errors {
            warn!("  bus '{}': {}", port, err);
        }
    }
    info!(
        "opened {} bus(es){}",
        bus_managers.len(),
        if bus_open_errors.is_empty() {
            ""
        } else {
            " (with errors, see above)"
        }
    );

    (serial_mgr, bus_managers)
}

/// `init_collectors` 的返回三元组：按总线名索引的 collector 表、展开后的点位列表、模板管理器。
/// 抽取为类型别名，避免函数签名触发 clippy::type_complexity。
pub(crate) type CollectorRegistry = (
    HashMap<String, Arc<dyn Collector>>,
    Vec<PointConfig>,
    Arc<TemplateManager>,
);

/// 初始化 Collector（注册表 + 按总线创建）。
///
/// 返回 (collectors 按总线名索引, 展开后的点位列表, TemplateManager)。
/// Bug 82: collector key 必须与 scheduler 查找一致——按总线名索引。
pub(crate) fn init_collectors(
    config: &GatewayConfig,
    bus_managers: &HashMap<String, Arc<BusManager>>,
    metrics: Arc<gateway_core::engine::metrics::Metrics>,
) -> Result<CollectorRegistry> {
    let mut collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    let protocol_registry = gateway_core::south::protocol::ProtocolRegistry::new();

    let templates = Arc::new(TemplateManager::new(
        default_template_builtin(),
        default_template_custom(),
    ));
    // 停用点位（enabled=false）保留在配置里，但不参与采集调度/collector 创建
    let expanded_points: Vec<PointConfig> = expand_config_points(config, &templates)?
        .into_iter()
        .filter(|p| p.enabled)
        .collect();

    for point in &expanded_points {
        if let Some(bus) = bus_managers.get(&point.bus) {
            let key = point.bus.clone();
            if let std::collections::hash_map::Entry::Vacant(e) = collectors.entry(key) {
                let collector = protocol_registry
                    .create(&point.protocol, &point.bus, bus.clone(), metrics.clone())
                    .ok_or_else(|| anyhow::anyhow!("协议未注册: {}", point.protocol))?;
                e.insert(collector);
            }
        }
    }
    warn_unavailable_bus_points(config, &expanded_points, bus_managers);
    let mut buses_with_collector: Vec<&String> = collectors.keys().collect();
    buses_with_collector.sort();
    info!(
        "created {} collector(s) for bus(es): [{}]",
        collectors.len(),
        buses_with_collector
            .iter()
            .map(|s| s.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    );

    Ok((collectors, expanded_points, templates))
}

/// 找出「所属总线没有可用 BusManager」的点位。
///
/// 这类点位在 `init_collectors` 里会被跳过，导致配置加载成功、界面正常，
/// 但这几个点位**永远采不到数据**。必须显式告警，否则现场只能靠逐点试错定位。
fn points_with_unavailable_bus<'a>(
    points: &'a [PointConfig],
    bus_managers: &HashMap<String, Arc<BusManager>>,
) -> Vec<(&'a str, &'a str)> {
    points
        .iter()
        .filter(|p| !bus_managers.contains_key(&p.bus))
        .map(|p| (p.bus.as_str(), p.id.as_str()))
        .collect()
}

/// 汇总告警：按总线聚合，避免 N 条点位刷屏。
fn warn_unavailable_bus_points(
    config: &GatewayConfig,
    points: &[PointConfig],
    bus_managers: &HashMap<String, Arc<BusManager>>,
) {
    let missing = points_with_unavailable_bus(points, bus_managers);
    if missing.is_empty() {
        return;
    }

    // 区分「没配置」和「配置了但打开失败」——两者现场排查方向完全不同
    let configured: std::collections::HashSet<&str> =
        config.buses.iter().map(|b| b.port_name.as_str()).collect();
    let mut by_bus: std::collections::BTreeMap<&str, Vec<&str>> = std::collections::BTreeMap::new();
    for (bus, point) in missing {
        by_bus.entry(bus).or_default().push(point);
    }

    warn!(
        "{} point(s) will never be collected: no open collector for their bus",
        by_bus.values().map(|v| v.len()).sum::<usize>()
    );
    for (bus, points) in by_bus {
        let reason = if configured.contains(bus) {
            "declared in config.buses but failed to open"
        } else {
            "not declared in config.buses"
        };
        warn!(
            "  bus '{}' {}; affected point(s): [{}]",
            bus,
            reason,
            points.join(", ")
        );
    }
}

/// 把 devices 展开成 points（template 模式 → point 模式）。
///
/// 展开后必须在**全集**上补一次跨源校验：`validate_all` 只遍历 `cfg.points`，
/// 看不到模板库。手工编辑配置后重启时，手工点位与模板点位撞名（队列键
/// `(point_id, timestamp)` 会互相覆盖）、或模板点位的周期/聚合规则不合法，
/// 都会静默进入运行态。API 保存路径走同一套规则（`validate_expanded_points`）。
pub(crate) fn expand_config_points(
    config: &GatewayConfig,
    templates: &Arc<TemplateManager>,
) -> Result<Vec<PointConfig>> {
    let mut all = config.points.clone();
    if let Some(devices) = &config.devices {
        let expanded = templates
            .expand_devices(devices)
            .map_err(|e| anyhow::anyhow!("expand devices failed: {}", e))?;
        all.extend(expanded);
    }
    if let Some(devices) = &config.devices {
        gateway_core::config::apply_device_ratio_defaults(&mut all, devices);
    }
    // 存量模板的 snapshot 聚合窗口兜底：模板文件不经过 GatewayConfig 的
    // sanitize（loader 只覆盖手工 points / devices），展开后按同一策略抬到上报
    // 周期并留痕；Web 保存路径仍由 validate_expanded_points 严格拒绝。
    let manual_count = config.points.len();
    if config.mqtt.enabled && config.mqtt.is_snapshot() {
        let north = config.mqtt.publish_interval;
        for p in all.iter_mut().skip(manual_count) {
            if let Some(agg) = p.aggregation.as_mut() {
                if agg.window != 0 && agg.window < north {
                    warn!(
                        "point '{}' 聚合窗口 {}s < 上报周期 {}s（snapshot 模式会把同周期多个聚合窗口折叠成 1 条），已按上报周期 {}s 加载；请手工修正聚合窗口",
                        p.id, agg.window, north, north
                    );
                    agg.window = north;
                }
            }
        }
    }
    let mut errors = gateway_core::config::validate_expanded_points(
        &all,
        manual_count,
        &config.mqtt,
        &config.buses,
    );
    errors.extend(gateway_core::config::validate_expanded_addressing(
        &all,
        manual_count,
    ));
    if let Some(first) = errors.first() {
        return Err(anyhow::anyhow!(
            "expanded points validation failed: {}{}",
            first,
            if errors.len() > 1 {
                format!("; and {} more", errors.len() - 1)
            } else {
                String::new()
            }
        ));
    }
    if let Some(vps) = &config.virtual_points {
        if let Some(first) =
            gateway_core::config::validate_virtual_point_id_collisions(vps, &all).first()
        {
            return Err(anyhow::anyhow!("virtual point id collision: {}", first));
        }
    }
    Ok(all)
}

/// 启动软件看门狗（W1）：每 5 秒检查一次心跳，独立 spawn_catch_unwind 任务。
pub(crate) fn spawn_software_watchdog(metrics: Arc<gateway_core::engine::metrics::Metrics>) {
    let watchdog = gateway_core::engine::monitor::heartbeat::init(
        std::time::Duration::from_secs(5),
        metrics.clone(),
    );
    let wd = watchdog.clone();
    gateway_core::engine::supervision::spawn_catch_unwind("watchdog", async move {
        wd.run().await;
    });
    info!("watchdog started, check interval = 5s");
}

/// 硬件看门狗设备的候选路径（按优先级）。
///
/// r15-WD7 (fix): 原实现硬编码 `/dev/watchdog`。不同 BSP / 内核配置下设备名
/// 可能是 `/dev/watchdog0`、`/dev/watchdog1`（多路看门狗时内核按序号创建），
/// 少数板卡用 `/dev/softdog` / `/dev/intel-wdt` 等兼容节点。硬编码路径在
/// 这些板卡上直接 open 失败 → 只剩软件看门狗 → 整机卡死时不会被复位。
///
/// 判定逻辑（选哪个候选）抽成纯函数 [`select_watchdog_device`]，可在
/// Windows 上直接单测。
#[cfg(any(target_os = "linux", test))]
pub(crate) const WATCHDOG_DEVICE_CANDIDATES: &[&str] = &[
    "/dev/watchdog",
    "/dev/watchdog0",
    "/dev/watchdog1",
    "/dev/softdog",
];

/// 软件看门狗默认超时（毫秒）。
///
/// 可用 `GATEWAY_WATCHDOG_TIMEOUT_MS` 覆盖；0 = 关闭看门狗。
/// 设备上由 systemd 拉起重启，15s 足以判定「运行时整体卡死」且重启代价可接受。
#[cfg(target_os = "linux")]
const WATCHDOG_TIMEOUT_MS_DEFAULT: u64 = 15_000;

/// 从候选列表中选出第一个存在的设备路径（**纯函数**）。
///
/// - `exists`：给定路径是否存在（调用方注入，便于跨平台单测）
#[cfg(any(target_os = "linux", test))]
fn select_watchdog_device(candidates: &[&str], exists: impl Fn(&str) -> bool) -> Option<String> {
    candidates
        .iter()
        .copied()
        .find(|p| exists(p))
        .map(|p| p.to_string())
}

/// 探测硬件看门狗设备路径；一个都不存在时返回 None（纯软件看门狗）。
#[cfg(target_os = "linux")]
fn pick_watchdog_device() -> Option<String> {
    let selected = select_watchdog_device(WATCHDOG_DEVICE_CANDIDATES, |p| {
        std::path::Path::new(p).exists()
    });
    match &selected {
        Some(dev) => info!("hardware watchdog device detected: {}", dev),
        None => warn!(
            "no hardware watchdog device found (tried: {}) — only the software watchdog \
             will protect the device; a hard hang will NOT trigger a hardware reset",
            WATCHDOG_DEVICE_CANDIDATES.join(", ")
        ),
    }
    selected
}

// ============================================================================
// 阶段函数：Step 2-7（采集链初始化）
// ============================================================================

/// Step 2-7：初始化采集链（logging/watchdog/NTP/串口总线/采集器）。
///
/// 注意：Step 1（config 加载）保留在主函数，因为 `config_loader` 需供
/// `AppState` 使用；本函数只接收已加载的 `config: &GatewayConfig`。
pub(crate) async fn init_collection_chain(
    config: &GatewayConfig,
    metrics: Arc<gateway_core::engine::metrics::Metrics>,
) -> Result<CollectionChain> {
    // ===== Step 2: 日志 =====
    gateway_core::engine::logging::init_logging(config.telemetry.as_ref());
    if let Err(e) = gateway_core::engine::logging::set_log_level(&config.logging.level) {
        tracing::warn!("apply configured logging.level failed: {}", e);
    }

    // 生效时区必须在日志里可见：计划任务按**墙钟**解释 cron 表达式，
    // 设备时区与客户预期差 8 小时会导致「每天 02:00」整体偏移，且无任何报错。
    info!(
        "device timezone: {}",
        gateway_core::shared::cron::tz_description()
    );

    // ===== Step 3: Watchdog =====
    #[cfg(target_os = "linux")]
    {
        // 看门狗超时可用 `GATEWAY_WATCHDOG_TIMEOUT_MS` 覆盖（0 = 关闭）。
        //
        // 默认 15s：设备上由 systemd 拉起重启，运行时整体卡死时越快 abort 越好。
        // 但 abort 的价值完全依赖「有 supervisor 拉起」这一前提——CI / 容器 /
        // k8s 里没有 supervisor 时，abort 只会让进程**直接消失且无法自愈**，
        // 一次瞬时卡顿就变成整轮测试/作业报废。此时应显式调大或关闭。
        let timeout_ms = std::env::var("GATEWAY_WATCHDOG_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(WATCHDOG_TIMEOUT_MS_DEFAULT);
        if timeout_ms == 0 {
            info!("platform watchdog disabled (GATEWAY_WATCHDOG_TIMEOUT_MS=0)");
        } else {
            let watchdog_hw = pick_watchdog_device();
            let watchdog =
                Watchdog::start(Duration::from_millis(timeout_ms), watchdog_hw.as_deref());
            // P0 修复：原实现为 `let _watchdog = Watchdog::start(...)`，该绑定随本块
            // 结束即被 drop；而 `Watchdog` 没有 `Drop` 实现，其监控线程仍持有 Arc 存活，
            // 此后**全进程再无任何 `kick()` 调用**（其余 kick 属另一套 Heartbeat）→
            // 15s 后监控线程必然执行 `std::process::abort()`，进程被 systemd 反复拉起，
            // 形成启动-崩溃循环（仅 Linux 触发，故 Windows 开发机上从未暴露）。
            //
            // 现将句柄移入常驻 task 周期喂狗：只要 tokio 运行时仍在正常调度，进程即存活；
            // 若运行时整体卡死（死锁/调度饥饿），本 task 不再被调度，看门狗仍会在超时后
            // 按设计 abort —— 保留了它作为"整机兜底"的能力，同时不再误杀正常进程。
            //
            // r15-WD6 (fix): 原用裸 `tokio::spawn` —— task panic 会被 tokio 静默吞掉
            // （JoinHandle 被丢弃），表现为「喂狗循环莫名停止」且日志无任何线索，
            // 超时后整机被硬件看门狗复位。改用 `spawn_catch_unwind`（同文件
            // `spawn_software_watchdog` 的做法）：panic 会被记录 error 日志并计入
            // `task_panic_total` 指标。
            gateway_core::engine::supervision::spawn_catch_unwind("hw_watchdog_kick", async move {
                // 5s 周期，为 15s 超时留出 3 倍余量，避免调度抖动导致误触发
                let mut ticker = tokio::time::interval(Duration::from_secs(5));
                loop {
                    ticker.tick().await;
                    // r15-WD3: 优雅停机会调用 `stop_platform_watchdog()` 解除
                    // 硬件看门狗 armed 状态；此时本喂狗循环必须退出，否则会继续
                    // 向已解除的设备写心跳，把看门狗重新 arm 起来（等于没解除）。
                    if !watchdog.is_running() {
                        info!("watchdog stopped: kick loop exiting");
                        break;
                    }
                    watchdog.kick();
                }
            });
            match watchdog_hw.as_deref() {
                Some(dev) => info!("watchdog started (device={}, periodic kick every 5s)", dev),
                None => info!(
                    "watchdog started (no hardware watchdog device found, periodic kick every 5s)"
                ),
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        info!("platform watchdog skipped (non-linux)");
    }

    // ===== Step 4: NTP =====
    let ntp_config = config.ntp.clone().unwrap_or_else(|| NtpConfig {
        server: "pool.ntp.org".to_string(),
        sync_interval: 3600,
    });
    let ntp_server = ntp_config.server.clone();
    let ntp = Arc::new(NtpManager::new(ntp_config));
    ntp.start();
    info!("ntp manager started (server={})", ntp_server);

    // ===== Step 6: 打开串口总线 =====
    let (_serial_mgr, bus_managers) = open_serial_buses(config, metrics.clone());

    // ===== Step 7: 初始化 Collector（注册表 + 按总线创建） =====
    let (collectors, expanded_points, templates) =
        init_collectors(config, &bus_managers, metrics.clone())?;

    Ok(CollectionChain {
        ntp,
        bus_managers,
        collectors,
        expanded_points,
        templates,
    })
}

#[cfg(test)]
mod tests {
    use super::points_with_unavailable_bus;
    use super::select_watchdog_device;
    use super::WATCHDOG_DEVICE_CANDIDATES;
    use gateway_core::config::PointConfig;
    use gateway_core::south::bus::BusManager;
    use std::collections::HashMap;
    use std::sync::Arc;

    fn point(id: &str, bus: &str, protocol: &str) -> PointConfig {
        PointConfig {
            id: id.to_string(),
            bus: bus.to_string(),
            protocol: protocol.to_string(),
            ..Default::default()
        }
    }

    /// 回归：总线未配置/打开失败时点位会被跳过，必须能被识别出来用于告警。
    #[test]
    fn reports_points_on_missing_bus() {
        let points = vec![
            point("p_missing", "ghost", "modbus"),
            point("p_other_bus", "bus0", "dlt645"),
        ];
        let buses: HashMap<String, Arc<BusManager>> = HashMap::new();
        let missing = points_with_unavailable_bus(&points, &buses);
        assert_eq!(
            missing,
            vec![("ghost", "p_missing"), ("bus0", "p_other_bus")],
            "缺失总线点位都要告警"
        );
    }

    /// r15-WD7 (fix): 硬件看门狗设备路径必须**按候选顺序**探测，不能硬编码
    /// `/dev/watchdog`。多路看门狗板卡上内核创建的是 `/dev/watchdog0`、`/dev/watchdog1`，
    /// 硬编码路径 open 失败 → 整机卡死时不会被硬件复位。
    #[test]
    fn picks_first_existing_watchdog_candidate_in_order() {
        // /dev/watchdog 存在 → 优先选它
        assert_eq!(
            select_watchdog_device(WATCHDOG_DEVICE_CANDIDATES, |p| p == "/dev/watchdog"),
            Some("/dev/watchdog".to_string())
        );
        // /dev/watchdog 不存在但 /dev/watchdog0 存在 → 退到 watchdog0
        assert_eq!(
            select_watchdog_device(WATCHDOG_DEVICE_CANDIDATES, |p| p == "/dev/watchdog0"),
            Some("/dev/watchdog0".to_string())
        );
        // 只有 softdog → 选 softdog
        assert_eq!(
            select_watchdog_device(WATCHDOG_DEVICE_CANDIDATES, |p| p == "/dev/softdog"),
            Some("/dev/softdog".to_string())
        );
        // 多个都存在时取优先级最高的（列表顺序）
        assert_eq!(
            select_watchdog_device(WATCHDOG_DEVICE_CANDIDATES, |_| true),
            Some("/dev/watchdog".to_string())
        );
        // 都不存在 → None（纯软件看门狗）
        assert_eq!(
            select_watchdog_device(WATCHDOG_DEVICE_CANDIDATES, |_| false),
            None
        );
    }
}
