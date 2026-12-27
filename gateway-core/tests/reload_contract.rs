//! 热重载 / 调度点位重载契约集成测试。
//!
//! 锁定两套重载入口的输入、输出与跨层不变量（契约正文见
//! `src/runtime/gateway/reload.rs` 与 `src/south/scheduler/reload.rs` 模块文档）：
//!
//! 1. **全量配置重载**（[`GatewayRuntime`]）：`prepare → persist → commit` 的阶段语义、
//!    失败阶段映射（[`ConfigApplyError`]）、说明列表输出，以及暂停总线 / 报警阈值跨层保持；
//! 2. **调度点位重载**（[`Scheduler`]）：`available_buses` 校验失败零副作用、
//!    `force_buses` / 暂停总线保持、`Scheduler::reload` 的增量提交结果。
//!
//! 仅使用公开 API 装配真实组件（真实 Scheduler / Pipeline / BusManager），
//! 不依赖 `cfg(test)` 内部桩，因此能在集成测试构建下独立验证契约。

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};

use gateway_core::config::{BusConfig, GatewayConfig, NtpConfig, PointConfig};
use gateway_core::engine::metrics::Metrics;
use gateway_core::engine::model::DataPoint;
use gateway_core::engine::monitor::health::DiskStatus;
use gateway_core::pipeline::{
    EdgeProcessor, PipelineSpawnInputs, ProcessingPipeline, VirtualPointEngine,
};
use gateway_core::platform::NtpManager;
use gateway_core::queue::DataQueue;
use gateway_core::runtime::{ConfigApplyError, GatewayComponents, GatewayRuntime};
use gateway_core::south::bus::{BusManager, SerialHandle, SerialManager, SerialOpener};
use gateway_core::south::protocol::{Collector, CollectorError, CollectorResult};
use gateway_core::south::scheduler::Scheduler;

/// 不发起真实 IO 的采集器桩：只用于让点位组在调度层成立。
struct FakeCollector {
    bus: String,
}

impl Collector for FakeCollector {
    fn name(&self) -> &'static str {
        "modbus"
    }

    fn bus_name(&self) -> &str {
        &self.bus
    }

    fn read<'a>(
        &'a self,
        _point: &'a PointConfig,
    ) -> Pin<Box<dyn Future<Output = CollectorResult<DataPoint>> + Send + 'a>> {
        Box::pin(async { Err(CollectorError::Unsupported("test collector".into())) })
    }
}

fn fake_collectors(buses: &[&str]) -> HashMap<String, Arc<dyn Collector>> {
    buses
        .iter()
        .map(|bus| {
            (
                (*bus).to_string(),
                Arc::new(FakeCollector {
                    bus: (*bus).to_string(),
                }) as Arc<dyn Collector>,
            )
        })
        .collect()
}

fn point(id: &str, bus: &str, alarm_high: Option<f64>) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        bus: bus.to_string(),
        protocol: "modbus".to_string(),
        address: "1".to_string(),
        interval: 1,
        alarm_high,
        ..PointConfig::default()
    }
}

fn build_runtime(
    serial_mgr: SerialManager,
    bus_managers: HashMap<String, Arc<BusManager>>,
    collectors: HashMap<String, Arc<dyn Collector>>,
    points: Vec<PointConfig>,
) -> (Arc<GatewayRuntime>, Arc<Scheduler>) {
    let metrics = Arc::new(Metrics::new());
    let queue = Arc::new(DataQueue::new_memory().expect("memory queue"));
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        virtual_points: VirtualPointEngine::empty(),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: None,
        buffer: 16,
        metrics: metrics.clone(),
    });
    let scheduler = Arc::new(Scheduler::new(
        collectors,
        points,
        pipeline,
        metrics.clone(),
    ));
    let runtime = Arc::new(GatewayRuntime::new(GatewayComponents {
        bus_managers,
        mqtt: None,
        scheduler: scheduler.clone(),
        queue,
        ntp: Arc::new(NtpManager::new(NtpConfig::default())),
        serial_mgr,
        metrics,
        disk_status: Arc::new(DiskStatus::new()),
        virtual_points: VirtualPointEngine::empty(),
        alarm_state: None,
        webhook_runtime: None,
    }));
    (runtime, scheduler)
}

/// 契约 1：`persist` 严格位于 prepare 与 commit 之间——
/// 落盘闭包执行时运行态仍是旧点位，落盘成功后运行态才切换到新点位。
#[tokio::test]
async fn transaction_persist_runs_between_prepare_and_commit() {
    let old_points = vec![point("p1", "b1", Some(10.0))];
    let (runtime, scheduler) = build_runtime(
        SerialManager::new(),
        HashMap::new(),
        fake_collectors(&["b1"]),
        old_points.clone(),
    );
    scheduler.start();

    let new_points = vec![point("p1", "b1", Some(20.0)), point("p2", "b1", None)];
    let old_cfg = GatewayConfig {
        points: old_points.clone(),
        ..GatewayConfig::default()
    };
    let new_cfg = GatewayConfig {
        points: new_points.clone(),
        ..GatewayConfig::default()
    };

    let observed_in_persist: Arc<StdMutex<Option<Vec<PointConfig>>>> =
        Arc::new(StdMutex::new(None));
    let persist_scheduler = scheduler.clone();
    let persist_observed = observed_in_persist.clone();

    let notes = runtime
        .apply_config_transaction(
            &old_cfg,
            &new_cfg,
            new_points.clone(),
            Box::new(move || {
                *persist_observed.lock().expect("lock") = Some(persist_scheduler.points());
                Ok(())
            }),
        )
        .await
        .expect("transaction should succeed");

    assert_eq!(
        *observed_in_persist.lock().expect("lock"),
        Some(old_points),
        "persist 执行时运行态必须仍是旧配置（commit 尚未发生）"
    );
    assert_eq!(
        notes,
        vec!["points reloaded online (incremental)".to_string()],
        "仅点位变化时输出说明列表必须锁定为增量点位重载"
    );
    assert_eq!(
        scheduler.points(),
        new_points,
        "commit 后调度点位必须切换为新配置"
    );

    scheduler.stop().await;
}

/// 契约 2：事务失败按阶段输出固定错误变体，且三个失败阶段都不改动运行态。
#[tokio::test]
async fn transaction_failure_phases_leave_runtime_untouched() {
    let old_points = vec![point("p1", "b1", Some(10.0))];
    let (runtime, scheduler) = build_runtime(
        SerialManager::new(),
        HashMap::new(),
        fake_collectors(&["b1"]),
        old_points.clone(),
    );
    scheduler.start();
    let old_cfg = GatewayConfig {
        points: old_points.clone(),
        ..GatewayConfig::default()
    };

    // Prepare 阶段失败：点位引用不存在的总线（无 collector）。
    let ghost_points = vec![point("p_ghost", "ghost", None)];
    let ghost_cfg = GatewayConfig {
        points: ghost_points.clone(),
        ..GatewayConfig::default()
    };
    let persist_called = Arc::new(StdMutex::new(false));
    let persist_flag = persist_called.clone();
    let err = runtime
        .apply_config_transaction(
            &old_cfg,
            &ghost_cfg,
            ghost_points,
            Box::new(move || {
                *persist_flag.lock().expect("lock") = true;
                Ok(())
            }),
        )
        .await
        .expect_err("缺少 collector 必须在 prepare 阶段被拒绝");
    assert!(
        matches!(err, ConfigApplyError::Prepare(_)),
        "应映射为 Prepare 阶段错误，实际: {err:?}"
    );
    assert!(
        !*persist_called.lock().expect("lock"),
        "prepare 失败时不得调用 persist"
    );
    assert_eq!(scheduler.points(), old_points, "prepare 失败不得改动点位");

    // Persist 阶段失败：落盘闭包返回 Err。
    let next_points = vec![point("p2", "b1", None)];
    let next_cfg = GatewayConfig {
        points: next_points.clone(),
        ..GatewayConfig::default()
    };
    let err = runtime
        .apply_config_transaction(
            &old_cfg,
            &next_cfg,
            next_points.clone(),
            Box::new(|| Err("disk full".to_string())),
        )
        .await
        .expect_err("落盘失败必须返回错误");
    match err {
        ConfigApplyError::Persist(msg) => assert!(msg.contains("disk full"), "msg={msg}"),
        other => panic!("应映射为 Persist 阶段错误，实际: {other:?}"),
    }
    assert_eq!(scheduler.points(), old_points, "persist 失败不得改动点位");
    scheduler.stop().await;

    // Commit 阶段失败：串口新口打不开 → 自愈回滚并映射为 Commit。
    let opens = Arc::new(StdMutex::new(Vec::new()));
    let opener = Arc::new(FailingNewBaudOpener {
        fail_baud: 115_200,
        opens: opens.clone(),
    });
    let old_bus = BusConfig {
        port_name: "COM_RELOAD_CONTRACT".to_string(),
        protocol: "modbus".to_string(),
        tcp_addr: None,
        baud_rate: 9_600,
        ..BusConfig::default()
    };
    let new_bus = BusConfig {
        baud_rate: 115_200,
        ..old_bus.clone()
    };
    let mut bus_managers = HashMap::new();
    bus_managers.insert(
        old_bus.port_name.clone(),
        Arc::new(BusManager::spawn(
            &old_bus,
            Some(SerialHandle::from_stream(tokio::io::duplex(64).0)),
            Arc::new(Metrics::new()),
        )),
    );
    let (serial_runtime, serial_scheduler) = build_runtime(
        SerialManager::with_opener(opener),
        bus_managers,
        fake_collectors(&[old_bus.port_name.as_str()]),
        Vec::new(),
    );
    let old_serial_cfg = GatewayConfig {
        buses: vec![old_bus.clone()],
        ..GatewayConfig::default()
    };
    let new_serial_cfg = GatewayConfig {
        buses: vec![new_bus],
        ..GatewayConfig::default()
    };
    let err = serial_runtime
        .apply_config_transaction(
            &old_serial_cfg,
            &new_serial_cfg,
            Vec::new(),
            Box::new(|| Ok(())),
        )
        .await
        .expect_err("新串口打开失败必须返回 Commit 错误");
    assert!(
        matches!(err, ConfigApplyError::Commit(_)),
        "应映射为 Commit 阶段错误，实际: {err:?}"
    );
    assert_eq!(
        *opens.lock().expect("lock"),
        vec![115_200, 9_600],
        "commit 失败后必须按旧配置重开串口完成自愈"
    );
    assert!(
        serial_runtime.bus_manager(&old_bus.port_name).is_some(),
        "自愈后旧总线 manager 必须仍在运行态"
    );
    assert!(
        serial_scheduler.points().is_empty(),
        "commit 失败不得应用新点位"
    );
}

/// 契约 3：未变更分节不产生说明；NTP / 虚拟点位变更各自输出固定说明文案。
#[tokio::test]
async fn reload_config_notes_contract_for_noop_and_single_sections() {
    let (runtime, scheduler) = build_runtime(
        SerialManager::new(),
        HashMap::new(),
        HashMap::new(),
        Vec::new(),
    );
    let base = GatewayConfig::default();

    let notes = runtime
        .reload_config(&base, &base.clone(), Vec::new())
        .await
        .expect("noop reload should succeed");
    assert!(notes.is_empty(), "配置无差异时说明列表必须为空: {notes:?}");

    let mut ntp_changed = base.clone();
    ntp_changed.ntp = None;
    let notes = runtime
        .reload_config(&base, &ntp_changed, Vec::new())
        .await
        .expect("ntp reload should succeed");
    assert_eq!(
        notes,
        vec!["ntp config updated online".to_string()],
        "仅 NTP 变化时的说明列表契约"
    );

    let mut vp_changed = base.clone();
    vp_changed.virtual_points = Some(Vec::new());
    let notes = runtime
        .reload_config(&base, &vp_changed, Vec::new())
        .await
        .expect("virtual points reload should succeed");
    assert_eq!(
        notes,
        vec!["virtual points reloaded online".to_string()],
        "仅虚拟点位变化时的说明列表契约"
    );

    scheduler.stop().await;
}

/// 契约 4：`Scheduler::reload` 输入校验失败零副作用；暂停总线在重载后保持暂停，
/// 暂停总线的点位不回到调度，其余总线点位正常更新。
#[tokio::test]
async fn scheduler_reload_contract_paused_bus_and_zero_side_effect_rejection() {
    let initial = vec![point("p1", "b1", None), point("p2", "b2", None)];
    let (runtime, scheduler) = build_runtime(
        SerialManager::new(),
        HashMap::new(),
        fake_collectors(&["b1", "b2"]),
        initial.clone(),
    );
    scheduler.start();
    scheduler
        .pause_bus("b1", initial.clone())
        .await
        .expect("pause b1");
    assert!(scheduler.is_bus_paused("b1"));

    let updated = vec![point("p1", "b1", Some(88.0)), point("p2", "b2", Some(66.0))];
    scheduler
        .reload(fake_collectors(&["b1", "b2"]), updated.clone())
        .await;
    assert!(scheduler.is_bus_paused("b1"), "reload 不得解除暂停总线");
    assert_eq!(
        scheduler.points(),
        vec![updated[1].clone()],
        "暂停总线点位必须继续被过滤，其它总线点位按新配置生效"
    );

    // 输入校验失败（点位引用不存在的总线）：points / collectors / 暂停态均保持原样。
    let before_points = scheduler.points();
    let before_collectors: Vec<String> = {
        let mut keys: Vec<String> = scheduler.collectors().keys().cloned().collect();
        keys.sort();
        keys
    };
    let stats = scheduler
        .reload(
            fake_collectors(&["b1", "b2"]),
            vec![point("ghost", "ghost", None)],
        )
        .await;
    assert_eq!(
        stats.force_buses_rebuilt, 0,
        "prepare 拒绝时不得报告任何组已重建"
    );
    assert_eq!(
        scheduler.points(),
        before_points,
        "prepare 拒绝不得改动点位表"
    );
    let mut after_collectors: Vec<String> = scheduler.collectors().keys().cloned().collect();
    after_collectors.sort();
    assert_eq!(
        after_collectors, before_collectors,
        "prepare 拒绝不得替换 collectors"
    );
    assert!(
        scheduler.is_bus_paused("b1"),
        "prepare 拒绝不得改动暂停状态"
    );

    // 可用总线集合不含已暂停的 b1，且本次重载仍因 ghost 失败：
    // prepare 阶段不得提前清理 b1 的暂停标记（否则失败后运行态与配置分叉）。
    scheduler
        .reload(
            fake_collectors(&["b2"]),
            vec![point("ghost", "ghost", None)],
        )
        .await;
    assert!(
        scheduler.is_bus_paused("b1"),
        "prepare 失败时不得清理已暂停总线的标记"
    );

    // 提交成功后，已从配置删除的总线其过期暂停标记应被清理。
    scheduler
        .reload(fake_collectors(&["b2"]), vec![point("p2", "b2", None)])
        .await;
    assert!(
        !scheduler.is_bus_paused("b1"),
        "commit 后应清理不在可用总线集合中的过期暂停标记"
    );

    scheduler.stop().await;
    drop(runtime);
}

/// 契约 5：模板点位刷新（`reload_expanded_points`）输出固定说明，
/// 只更新调度点位且同样保持暂停总线不被拉起。
#[tokio::test]
async fn reload_expanded_points_contract_updates_scheduler_and_keeps_pause() {
    let initial = vec![point("p1", "b1", None), point("p2", "b2", None)];
    let (runtime, scheduler) = build_runtime(
        SerialManager::new(),
        HashMap::new(),
        fake_collectors(&["b1", "b2"]),
        initial.clone(),
    );
    scheduler.start();
    scheduler.pause_bus("b1", initial).await.expect("pause b1");

    let refreshed = vec![point("p1", "b1", Some(50.0)), point("p2", "b2", Some(60.0))];
    let notes = runtime
        .reload_expanded_points(refreshed.clone())
        .await
        .expect("expanded points reload should succeed");
    assert_eq!(
        notes,
        vec!["points reloaded online (template change)".to_string()],
        "模板点位刷新输出说明契约"
    );
    assert!(scheduler.is_bus_paused("b1"));
    assert_eq!(
        scheduler.points(),
        vec![refreshed[1].clone()],
        "模板刷新后仅非暂停总线点位进入调度"
    );

    scheduler.stop().await;
}

/// 按波特率决定成功 / 失败的串口打开器，并记录调用顺序。
struct FailingNewBaudOpener {
    fail_baud: u32,
    opens: Arc<StdMutex<Vec<u32>>>,
}

impl SerialOpener for FailingNewBaudOpener {
    fn open(&self, bus: &BusConfig) -> std::io::Result<SerialHandle> {
        self.opens.lock().expect("lock").push(bus.baud_rate);
        if bus.baud_rate == self.fail_baud {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "new port unavailable",
            ));
        }
        Ok(SerialHandle::from_stream(tokio::io::duplex(64).0))
    }
}
