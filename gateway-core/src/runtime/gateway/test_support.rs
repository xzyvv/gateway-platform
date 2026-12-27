//! 测试专用装配：无总线 / 可注入 SerialManager / 假总线三种 `GatewayRuntime`。
//!
//! 从 `gateway.rs` 拆出（C24 行数预算）。仅 `cfg(test)` 编译。

use std::collections::HashMap;
use std::sync::Arc;

use crate::engine::metrics::Metrics;
use crate::pipeline::{EdgeProcessor, PipelineSpawnInputs, ProcessingPipeline, VirtualPointEngine};
use crate::queue::DataQueue;
use crate::queue::{MemoryStorage, QueueStorage};
use crate::south::bus::SerialManager;
use crate::south::scheduler::Scheduler;

use super::{GatewayComponents, GatewayRuntime};

/// 测试专用：构建一个「不含任何总线」的 `GatewayRuntime`。
///
/// 放在 runtime 层而非调用方是为了不违反架构守护 `north_must_not_depend_on_south`
/// （见 `gateway-core/tests/arch_deps.rs`）：装配整机必须具名 `Scheduler` /
/// `SerialManager` 等南向类型，而 `north` 禁止出现 `crate::south::` 引用。
/// 装配本就是 runtime 层职责（`GatewayComponents` 即定义于此），故跨层装配收敛到此处，
/// north 侧测试只调用本函数。
pub fn gateway_runtime_without_buses_for_test() -> Arc<GatewayRuntime> {
    gateway_runtime_with_serial_mgr_for_test(SerialManager::new())
}

/// 测试专用：同 [`gateway_runtime_without_buses_for_test`]，但允许注入自定义
/// [`SerialManager`]（U-5/U-6 需要假打开器验证串口交接顺序与失败自愈）。
pub fn gateway_runtime_with_serial_mgr_for_test(serial_mgr: SerialManager) -> Arc<GatewayRuntime> {
    gateway_runtime_with_serial_mgr_inner(serial_mgr, None)
}

/// 测试专用：自定义 [`SerialManager`] + 共享报警状态（验证热重载失败时报警主题不被部分应用）。
pub fn gateway_runtime_with_serial_mgr_and_alarm_for_test(
    serial_mgr: SerialManager,
    alarm_state: Arc<crate::engine::alarm::AlarmRuntimeState>,
) -> Arc<GatewayRuntime> {
    gateway_runtime_with_serial_mgr_inner(serial_mgr, Some(alarm_state))
}

fn gateway_runtime_with_serial_mgr_inner(
    serial_mgr: SerialManager,
    alarm_state: Option<Arc<crate::engine::alarm::AlarmRuntimeState>>,
) -> Arc<GatewayRuntime> {
    use crate::config::NtpConfig;
    use crate::engine::monitor::health::DiskStatus;
    use crate::platform::NtpManager;

    let metrics = Arc::new(Metrics::new());
    let queue = Arc::new(
        DataQueue::with_storage(Arc::new(MemoryStorage::new()) as Arc<dyn QueueStorage>)
            .expect("build queue"),
    );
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
        HashMap::new(),
        Vec::new(),
        pipeline,
        metrics.clone(),
    ));
    Arc::new(GatewayRuntime::new(GatewayComponents {
        bus_managers: HashMap::new(),
        mqtt: None,
        scheduler,
        queue,
        ntp: Arc::new(NtpManager::new(NtpConfig::default())),
        serial_mgr,
        metrics,
        disk_status: Arc::new(DiskStatus::new()),
        virtual_points: VirtualPointEngine::empty(),
        alarm_state,
        webhook_runtime: None,
    }))
}

/// 测试专用：构建一个挂有「写结果可控」假总线（`b1`）与可写点位 `p1` 的运行时。
///
/// 供北向写回集成测试使用：写命令立即返回 `write_ok` 决定的结果，不需要真实
/// 串口/网口。与 [`gateway_runtime_without_buses_for_test`] 同理，装配收敛在
/// runtime 层，避免 `north` 侧测试出现 `crate::south::` 引用（架构守护禁止）。
pub fn gateway_runtime_with_fake_bus_for_test(write_ok: bool) -> Arc<GatewayRuntime> {
    gateway_runtime_with_fake_bus_inner(write_ok, None, None)
}

/// 测试专用：假总线运行时 + 注入共享报警状态（验证热重载会刷新 alarm_state）。
pub fn gateway_runtime_with_fake_bus_and_alarm_state_for_test(
    alarm_state: Arc<crate::engine::alarm::AlarmRuntimeState>,
) -> Arc<GatewayRuntime> {
    gateway_runtime_with_fake_bus_inner(true, Some(alarm_state), None)
}

/// 测试专用：假总线运行时 + 共享报警状态 + Webhook 运行通道管理器（验证 N14 热重载）。
pub fn gateway_runtime_with_webhook_for_test(
    alarm_state: Arc<crate::engine::alarm::AlarmRuntimeState>,
    webhook_runtime: Arc<crate::north::webhook::WebhookRuntime>,
) -> Arc<GatewayRuntime> {
    gateway_runtime_with_fake_bus_inner(true, Some(alarm_state), Some(webhook_runtime))
}

fn gateway_runtime_with_fake_bus_inner(
    write_ok: bool,
    alarm_state: Option<Arc<crate::engine::alarm::AlarmRuntimeState>>,
    webhook_runtime: Option<Arc<crate::north::webhook::WebhookRuntime>>,
) -> Arc<GatewayRuntime> {
    use crate::config::NtpConfig;
    use crate::engine::model::DataPoint;
    use crate::engine::monitor::health::DiskStatus;
    use crate::platform::NtpManager;
    use crate::south::protocol::{Collector, CollectorError, CollectorResult};
    use std::future::Future;
    use std::pin::Pin;

    struct FakeCollector {
        bus: String,
        write_ok: bool,
    }

    impl Collector for FakeCollector {
        fn name(&self) -> &'static str {
            "fake"
        }

        fn bus_name(&self) -> &str {
            &self.bus
        }

        fn read<'a>(
            &'a self,
            _point: &'a crate::config::PointConfig,
        ) -> Pin<Box<dyn Future<Output = CollectorResult<DataPoint>> + Send + 'a>> {
            Box::pin(async { Err(CollectorError::Unsupported("fake bus has no data".into())) })
        }

        fn write<'a>(
            &'a self,
            _point: &'a crate::config::PointConfig,
            _value: f64,
        ) -> Pin<Box<dyn Future<Output = CollectorResult<()>> + Send + 'a>> {
            let write_ok = self.write_ok;
            Box::pin(async move {
                if write_ok {
                    Ok(())
                } else {
                    Err(CollectorError::Timeout(std::time::Duration::from_millis(1)))
                }
            })
        }
    }

    let metrics = Arc::new(Metrics::new());
    let queue = Arc::new(
        DataQueue::with_storage(Arc::new(MemoryStorage::new()) as Arc<dyn QueueStorage>)
            .expect("build queue"),
    );
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        virtual_points: VirtualPointEngine::empty(),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: None,
        buffer: 16,
        metrics: metrics.clone(),
    });

    let bus = "b1".to_string();
    let mut collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
    collectors.insert(
        bus.clone(),
        Arc::new(FakeCollector {
            bus: bus.clone(),
            write_ok,
        }),
    );
    let point = crate::config::PointConfig {
        id: "p1".to_string(),
        bus,
        writable: true,
        ..Default::default()
    };
    let scheduler = Arc::new(Scheduler::new(
        collectors,
        vec![point],
        pipeline,
        metrics.clone(),
    ));
    Arc::new(GatewayRuntime::new(GatewayComponents {
        bus_managers: HashMap::new(),
        mqtt: None,
        scheduler,
        queue,
        ntp: Arc::new(NtpManager::new(NtpConfig::default())),
        serial_mgr: SerialManager::new(),
        metrics,
        disk_status: Arc::new(DiskStatus::new()),
        virtual_points: VirtualPointEngine::empty(),
        alarm_state,
        webhook_runtime,
    }))
}
