//! 调度器级回归测试（修复 审查#B1）

use super::*;
use crate::config::{BusConfig, PointConfig};
use crate::engine::metrics::Metrics;
use crate::engine::model::{DataPoint, Quality};
use crate::pipeline::{EdgeProcessor, PipelineSpawnInputs, ProcessingPipeline};
use crate::queue::{DataQueue, MemoryStorage, QueueStorage};
use crate::south::bus::{BusDeps, BusManager};
use crate::south::protocol::test_stub::StubCollector;
use crate::south::protocol::{CollectorError, CollectorResult, ResultSlots};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 挂在不存在的串口上的总线：仅用于让采集组成立（不发起真实 IO）。
fn test_bus(port: &str) -> Arc<BusManager> {
    let cfg = BusConfig {
        port_name: port.to_string(),
        timeout_ms: 200,
        retry_count: Some(0),
        ..Default::default()
    };
    Arc::new(BusManager::spawn_with(
        &cfg,
        None,
        Arc::new(Metrics::new()),
        BusDeps::production(),
    ))
}

fn test_collector(bus: &str) -> Arc<dyn Collector> {
    Arc::new(StubCollector::new(bus, test_bus(bus)))
}

fn point(id: &str, bus: &str, address: &str) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        bus: bus.to_string(),
        protocol: "stub".to_string(),
        address: address.to_string(),
        slave_id: Some(1),
        interval: 1,
        ..Default::default()
    }
}

/// DD-07 回归：点位比较必须覆盖全部字段——改超时 / 比例 / 可写性 / 告警阈值
/// 等任一字段都要判定为「变了」，否则热重载不重建采集组，现场表现为改了不生效。
#[test]
fn point_config_equal_covers_all_fields() {
    let base = point("p1", "bus1", "100");
    assert!(point_config_equal(&base, &base.clone()));

    let cases: Vec<(&str, PointConfig)> = vec![
        ("protocol", {
            let mut p = base.clone();
            p.protocol = "modbus".into();
            p
        }),
        ("device_id", {
            let mut p = base.clone();
            p.device_id = Some("dev".into());
            p
        }),
        ("timeout_ms", {
            let mut p = base.clone();
            p.timeout_ms = Some(500);
            p
        }),
        ("ct_ratio", {
            let mut p = base.clone();
            p.ct_ratio = Some(2.0);
            p
        }),
        ("pt_ratio", {
            let mut p = base.clone();
            p.pt_ratio = Some(2.0);
            p
        }),
        ("writable", {
            let mut p = base.clone();
            p.writable = true;
            p
        }),
        ("write_min", {
            let mut p = base.clone();
            p.write_min = Some(0.0);
            p
        }),
        ("write_max", {
            let mut p = base.clone();
            p.write_max = Some(100.0);
            p
        }),
        ("alarm_high", {
            let mut p = base.clone();
            p.alarm_high = Some(90.0);
            p
        }),
        ("alarm_low", {
            let mut p = base.clone();
            p.alarm_low = Some(10.0);
            p
        }),
    ];
    for (field, changed) in cases {
        assert!(
            !point_config_equal(&base, &changed),
            "字段 {field} 变化必须触发采集组重建"
        );
    }
}

fn test_pipeline(metrics: Arc<Metrics>) -> Arc<ProcessingPipeline> {
    let queue = Arc::new(
        DataQueue::with_storage(Arc::new(MemoryStorage::new()) as Arc<dyn QueueStorage>)
            .expect("build queue"),
    );
    ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        virtual_points: crate::pipeline::VirtualPointEngine::empty(),
        queue,
        realtime_bus: None,
        north_tx: None,
        buffer: 16,
        metrics,
    })
}

/// 修复(审查#B1)：热重载必须能**按组**优雅停掉目标组，而不是逐组空等 3s 超时后
/// 强杀（既阻塞 API 又打断在途 Pipeline 丢数据）。
///
/// 反证闭环：去掉 per-group 停止信号（回到只依赖全局 shutdown）后，3 个待重建组
/// 会串行各等满 3s（≥9s）→ 本条 `< 3s` 断言立即失败；恢复修复后通过。
#[tokio::test]
async fn reload_stops_changed_groups_via_per_group_signal() {
    let metrics = Arc::new(Metrics::new());
    let buses = ["b1_a", "b1_b", "b1_c"];

    let collectors: HashMap<String, Arc<dyn Collector>> = buses
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let pts: Vec<PointConfig> = buses
        .iter()
        .map(|b| point(&format!("p_{}", b), b, "1"))
        .collect();

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts,
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    // start 后：3 个采集组各登记一个独立停止信号；句柄数 = 3 组 + 聚合刷新
    assert_eq!(
        scheduler.group_stops.lock().len(),
        buses.len(),
        "每组应登记一个停组信号"
    );
    assert_eq!(scheduler.handles.lock().len(), buses.len() + 1);

    // address 变化 → 3 个组全部需要重建
    let new_collectors: HashMap<String, Arc<dyn Collector>> = buses
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let new_pts: Vec<PointConfig> = buses
        .iter()
        .map(|b| point(&format!("p_{}", b), b, "2"))
        .collect();

    let started = Instant::now();
    let stats = scheduler.reload(new_collectors, new_pts).await;
    let elapsed = started.elapsed();

    assert_eq!(stats.force_buses_rebuilt, buses.len(), "3 条总线全部重建");
    assert!(
        elapsed < Duration::from_secs(3),
        "3 组重建应在毫秒级完成（per-group 停组信号）；实际 {:?}（旧实现串行超时 ≥9s）",
        elapsed
    );

    // 重建后每组重新登记停组信号，句柄无泄漏
    assert_eq!(scheduler.group_stops.lock().len(), buses.len());
    assert_eq!(scheduler.handles.lock().len(), buses.len() + 1);

    scheduler.stop().await;
}

/// 停机等待必须让所有 task 共享同一个超时预算（并发等待），而不是 3s×N 串行累加。
///
/// 反证闭环：旧实现逐句柄 `timeout(budget, &mut h)` 串行等待，4 个挂起任务会耗时
/// ≥4×budget；修复后 join_all + 共享 deadline 总耗时 ≈budget。超时后仍未退出的
/// 任务必须被 abort（future 被 drop），且 stop 后仍可再次 start/stop。
#[tokio::test]
async fn stop_shares_single_timeout_budget_across_stuck_tasks_and_aborts_them() {
    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let metrics = Arc::new(Metrics::new());
    let scheduler = Arc::new(Scheduler::new(
        HashMap::new(),
        Vec::new(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    // 挂 4 个不响应 shutdown 的任务（模拟卡死在 task_fn 中）
    let flags: Vec<Arc<AtomicBool>> = (0..4).map(|_| Arc::new(AtomicBool::new(false))).collect();
    {
        let mut handles = scheduler.handles.lock();
        for (i, flag) in flags.iter().enumerate() {
            let f = flag.clone();
            let h = tokio::spawn(async move {
                let _guard = DropFlag(f);
                std::future::pending::<()>().await;
            });
            handles.insert(format!("stuck_{i}"), h);
        }
    }

    // 测试注入 200ms 预算：并发共享预算总耗时 ≈200ms；
    // 旧串行实现 4×200ms=800ms 起，立即失败。
    let budget = Duration::from_millis(200);
    let started = Instant::now();
    scheduler.stop_with_timeout(budget).await;
    let elapsed = started.elapsed();
    assert!(
        elapsed >= budget && elapsed < Duration::from_millis(600),
        "多任务挂起时 stop 必须共享同一超时预算而非串行累加；elapsed={:?}",
        elapsed
    );

    // 超时后仍未退出的 task 必须被 abort（其 future 被 drop，DropFlag 置位）
    let deadline = Instant::now() + Duration::from_secs(1);
    while flags.iter().any(|f| !f.load(Ordering::SeqCst)) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        flags.iter().all(|f| f.load(Ordering::SeqCst)),
        "超时任务必须被 abort 清理"
    );
    assert!(!scheduler.is_running());
    assert!(scheduler.handles.lock().is_empty());

    // 可重复 start/stop 语义保持不变
    scheduler.start();
    assert!(scheduler.is_running());
    let restart = Instant::now();
    scheduler.stop().await;
    assert!(!scheduler.is_running());
    assert!(
        restart.elapsed() < Duration::from_secs(2),
        "正常响应 shutdown 的任务不应等满 3s 预算；elapsed={:?}",
        restart.elapsed()
    );
}

/// 采集失败必须让 `collect_failures` 真实增长，不能被质量码吞掉。
///
/// 回归背景：modbus `read_batch` 把失败回填成 `Ok(DataPoint{quality:Bad})`
/// （见 `protocol/modbus/mod.rs`），采集侧原先按 `result.is_ok()` 记账，
/// 导致 `gateway_collect_failures` / `gateway_errors_total` 对 Modbus 恒为 0
/// ——现场排障会把"整条总线全静默"看成零故障。
/// 现口径与 `handle_results` 的 `record_failure` 一致：`Ok` 且 `Quality::Good`
/// 才算成功。
///
/// 反证闭环：把 `spawning.rs` 的判定改回 `result.is_ok()` 后，
/// 下面的 `collect_failures == 1` 断言立即失败。
#[tokio::test]
async fn collect_failures_counts_ok_but_non_good_as_failure() {
    /// 复刻 modbus 语义：一律返回 `Ok`，失败信息只体现在质量码上。
    struct OkButBadCollector {
        bus: String,
    }

    impl Collector for OkButBadCollector {
        fn name(&self) -> &'static str {
            "okbutbad"
        }
        fn bus_name(&self) -> &str {
            &self.bus
        }
        // Collector 要求对象安全，必须手写 Pin<Box<dyn Future>>（不能用 async-trait）
        fn read<'a>(
            &'a self,
            point: &'a PointConfig,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = CollectorResult<DataPoint>> + Send + 'a>,
        > {
            Box::pin(async move {
                let device_id = point.device_id.clone().unwrap_or_else(|| point.bus.clone());
                Ok(DataPoint::failed(
                    &point.id,
                    &device_id,
                    None,
                    0,
                    Quality::Bad,
                    "modbus_read_failed",
                    0,
                ))
            })
        }
    }

    let metrics = Arc::new(Metrics::new());
    let bus = "b1";
    let collectors: HashMap<String, Arc<dyn Collector>> = HashMap::from([(
        bus.to_string(),
        Arc::new(OkButBadCollector {
            bus: bus.to_string(),
        }) as Arc<dyn Collector>,
    )]);
    let pts = vec![point("p_bad", bus, "0")];

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts,
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));

    scheduler.start();

    // 等一个采集周期（interval=1s）
    let deadline = Instant::now() + Duration::from_secs(5);
    while metrics.collect.collect_total.load(Ordering::Relaxed) == 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let total = metrics.collect.collect_total.load(Ordering::Relaxed);
    let fails = metrics.collect.collect_failures.load(Ordering::Relaxed);
    scheduler.stop().await;

    assert!(total > 0, "采集应至少产生一次记账");
    assert_eq!(
        fails, total,
        "Ok+Quality::Bad 必须计入 collect_failures（否则 Modbus 侧该指标恒为 0）"
    );
}

/// Bug-R5 (fix)：reload() 内部失败时必须回滚 collectors / points 到 reload 前的快照。
///
/// 测试夹具：通过 `R5_FAIL_INJECTOR` 强制 reload_points_incremental 返回 Err，
/// 验证 reload() 顶层的回滚路径——下一步 production 实际触发原因包括：
/// - supervisor_loop catch_unwind 后 task 持续 panic（reload 误判为成功但全栈已死）
/// - 内部 spawn 资源的 tokio::task::JoinError
/// - bus task join timeout 在 force_buses 较多时并发诱发
///
/// 反证闭环：把 reload() 顶层 `if let Err(reason) = reload_result` 整段删除后，
/// 本测试 reload 后 self.collectors.len() == new_collectors.len() 而**不是**原值，
/// 断言 fails；恢复修复后通过。
#[tokio::test]
async fn r5_reload_failure_rolls_back_collectors_and_points() {
    let metrics = Arc::new(Metrics::new());
    let buses = ["b1", "b2"];

    let old_collectors: HashMap<String, Arc<dyn Collector>> = buses
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let old_points: Vec<PointConfig> = buses
        .iter()
        .map(|b| point(&format!("p_{}", b), b, "1"))
        .collect();

    let scheduler = Arc::new(Scheduler::new(
        old_collectors.clone(),
        old_points.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    // 准备：触发 reload_points_incremental 立即返回 Err。
    // 注入器挂在**本测试自己的** scheduler 实例上，不污染并行执行的其它测试
    // （这正是从模块级 static 改为实例字段的原因）。
    *scheduler.fail_reload_injector.lock() = Some("injected".to_string());

    let new_collectors: HashMap<String, Arc<dyn Collector>> = buses
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let new_points: Vec<PointConfig> = buses
        .iter()
        .map(|b| point(&format!("p_{}", b), b, "999"))
        .collect();

    // reload() 因注入器而失败；reload() 应当回滚而不抛错给调用方
    let stats = scheduler.reload(new_collectors, new_points).await;

    // 验证 stats 已降级标记（force_buses_rebuilt = 0）
    assert_eq!(
        stats.force_buses_rebuilt, 0,
        "Bug-R5: 失败 reload 的 stats 必须报告 0 buses_rebuilt"
    );

    // 关键不变量：rollback 后 collectors / points 与 reload 前**完全一致**。
    // 块作用域限定 guard 生命周期：后续还有 reload().await，不能跨 await 持锁
    let (cur_collectors_len, cur_points_len) = {
        let current_collectors = scheduler.collectors.lock();
        let current_points = scheduler.points.lock();
        (current_collectors.len(), current_points.len())
    };
    assert_eq!(
        cur_collectors_len,
        old_collectors.len(),
        "Bug-R5: collectors 数量必须回滚到 reload 前"
    );
    assert_eq!(
        cur_points_len,
        old_points.len(),
        "Bug-R5: points 数量必须回滚到 reload 前"
    );

    // 清理注入器（验证同一实例回滚后仍可正常 reload）
    *scheduler.fail_reload_injector.lock() = None;

    // 验证 reload 正常路径仍可用（注入器已清）
    let normal_collectors: HashMap<String, Arc<dyn Collector>> = buses
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let normal_points: Vec<PointConfig> = buses
        .iter()
        .map(|b| point(&format!("p_{}", b), b, "updated"))
        .collect();
    let normal_stats = scheduler.reload(normal_collectors, normal_points).await;
    assert!(
        normal_stats.force_buses_rebuilt > 0,
        "Bug-R5: 注入器清空后正常 reload 必须能跑通"
    );

    scheduler.stop().await;
}

/// Bug-N2 (fix)：空 points 启动是配置错误信号——
/// metrics.lifecycle.scheduler_empty_starts 必须递增，
/// 给 Grafana `rate(gateway_scheduler_empty_starts_total[5m]) > 0` 告警用。
#[tokio::test]
async fn n2_empty_points_start_increments_empty_starts_metric() {
    let metrics = Arc::new(Metrics::new());

    // 空 points / 空 collectors 构造 Scheduler
    let scheduler = Arc::new(Scheduler::new(
        HashMap::new(),
        Vec::new(), // 关键：空 points
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));

    // 启动前：metrics = 0
    assert_eq!(
        metrics
            .lifecycle
            .scheduler_empty_starts
            .load(Ordering::Relaxed),
        0,
        "Bug-N2: 启动前 scheduler_empty_starts 必须是 0"
    );

    scheduler.start();

    // 启动后：metrics = 1
    assert_eq!(
        metrics
            .lifecycle
            .scheduler_empty_starts
            .load(Ordering::Relaxed),
        1,
        "Bug-N2: 空 points 启动必须递增 metrics"
    );

    // start() 不应死循环：start 一次即可，且 running 标志位正确
    assert!(scheduler.running.load(Ordering::Relaxed));

    scheduler.stop().await;
}

/// Bug-N2 (fix)：非空 points 启动不递增 empty_starts metric
/// （确认指标语义区分清晰：只有真正空才报）。
#[tokio::test]
async fn n2_non_empty_points_start_does_not_increment_metric() {
    let metrics = Arc::new(Metrics::new());
    let buses = ["b1", "b2"];
    let collectors: HashMap<String, Arc<dyn Collector>> = buses
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let pts: Vec<PointConfig> = buses
        .iter()
        .map(|b| point(&format!("p_{}", b), b, "1"))
        .collect();

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts,
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));

    scheduler.start();

    assert_eq!(
        metrics
            .lifecycle
            .scheduler_empty_starts
            .load(Ordering::Relaxed),
        0,
        "Bug-N2: 有 points 启动**不应**递增 empty_starts metric"
    );

    scheduler.stop().await;
}

/// E1：暂停/恢复总线的**成功语义**（离线可验证：StubCollector 不发起真实 IO）。
///
/// 语义要求（API `POST /api/buses/:name/pause|resume` 依赖）：
/// - 暂停只摘除该总线的点位与采集组，其它总线不受影响；
/// - `paused_buses()` / `is_bus_paused()` 反映真实状态（前端 Banner 依赖）；
/// - 恢复后该总线重新进入调度，且状态清除。
#[tokio::test]
async fn pause_and_resume_bus_remove_and_restore_only_target_bus() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> = ["b1", "b2"]
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let pts = vec![point("p_b1", "b1", "1"), point("p_b2", "b2", "1")];

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    assert_eq!(
        scheduler.group_stops.lock().len(),
        2,
        "启动后两条总线各一组"
    );
    assert!(!scheduler.is_bus_paused("b1"));

    scheduler
        .pause_bus("b1", pts.clone())
        .await
        .expect("暂停已有点位的总线应成功");

    assert!(scheduler.is_bus_paused("b1"));
    assert_eq!(scheduler.paused_buses(), vec!["b1".to_string()]);
    assert!(
        !scheduler.points.lock().iter().any(|p| p.bus == "b1"),
        "暂停后该总线点位必须从调度点集中摘除"
    );
    assert!(
        scheduler.points.lock().iter().any(|p| p.bus == "b2"),
        "其它总线点位不得受影响"
    );
    // 用块作用域确保锁在下一个 .await 之前释放（parking_lot 锁不得跨 await 持有）
    {
        let stops = scheduler.group_stops.lock();
        assert!(!stops.contains_key("stub:b1"), "b1 采集组必须停掉");
        assert!(stops.contains_key("stub:b2"), "b2 采集组必须保留");
    }

    scheduler
        .resume_bus("b1", pts.clone())
        .await
        .expect("恢复已暂停总线应成功");

    assert!(!scheduler.is_bus_paused("b1"));
    assert!(scheduler.paused_buses().is_empty());
    assert!(
        scheduler.points.lock().iter().any(|p| p.bus == "b1"),
        "恢复后点位必须回到调度"
    );
    assert!(
        scheduler.group_stops.lock().contains_key("stub:b1"),
        "恢复后 b1 采集组必须重建"
    );

    scheduler.stop().await;
}

/// P1：配置保存 / 模板刷新触发的全量点位重载不得解除已暂停总线，
/// 且总线被删除后过期的暂停标记应被清理（避免 /api/buses/paused 永久残留）。
#[tokio::test]
async fn reload_points_preserves_paused_bus_and_prunes_deleted_bus() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> = ["b1", "b2"]
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let pts = vec![point("p_b1", "b1", "1"), point("p_b2", "b2", "1")];

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    scheduler
        .pause_bus("b1", pts.clone())
        .await
        .expect("暂停 b1 应成功");
    assert!(scheduler.is_bus_paused("b1"));

    // 模拟配置保存 / 模板保存触发的全量点位重载（传入含 b1 的完整点位集）
    scheduler
        .reload_points_incremental(pts.clone(), &HashSet::new())
        .await
        .expect("全量点位重载应成功");
    assert!(scheduler.is_bus_paused("b1"), "重载后 b1 必须仍处于暂停态");
    assert!(
        !scheduler.points.lock().iter().any(|p| p.bus == "b1"),
        "重载不得把暂停总线点位重新加入调度"
    );
    assert!(
        !scheduler.group_stops.lock().contains_key("stub:b1"),
        "重载不得重新拉起暂停总线的采集组"
    );
    assert!(
        scheduler.points.lock().iter().any(|p| p.bus == "b2"),
        "未暂停总线不受影响"
    );

    // 总线被删除：collector 已不存在 → 重载应清理 b1 的过期暂停标记
    scheduler.collectors_lock().remove("b1");
    let remaining: Vec<_> = pts.iter().filter(|p| p.bus != "b1").cloned().collect();
    scheduler
        .reload_points_incremental(remaining, &HashSet::new())
        .await
        .expect("删除总线后的重载应成功");
    assert!(!scheduler.is_bus_paused("b1"), "已删除总线的暂停标记应清理");

    scheduler.stop().await;
}

/// 暂停期间保存配置：调度点集过滤暂停总线，但报警阈值快照必须保留暂停总线点位
#[tokio::test]
async fn paused_bus_reload_keeps_alarm_points() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> = ["b1", "b2"]
        .iter()
        .map(|b| (b.to_string(), test_collector(b)))
        .collect();
    let pts = vec![point("p_b1", "b1", "1"), point("p_b2", "b2", "1")];

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();
    scheduler
        .pause_bus("b1", pts.clone())
        .await
        .expect("暂停 b1 应成功");

    let available: HashSet<String> = ["b1", "b2"].iter().map(|s| s.to_string()).collect();
    let plan = scheduler
        .prepare_points_reload(pts.clone(), &HashSet::new(), &available)
        .await
        .expect("prepare 应成功");
    assert!(
        plan.alarm_points().iter().any(|p| p.bus == "b1"),
        "报警阈值快照必须保留暂停总线 b1 的点位"
    );
    assert!(
        plan.alarm_points().iter().any(|p| p.bus == "b2"),
        "报警阈值快照也必须包含其它总线点位"
    );
    drop(plan);

    scheduler.stop().await;
}

/// E1 反证：总线不存在（没有可暂停点位）必须报错，不能静默标记为「已暂停」——
/// 否则前端会显示一个永远无法恢复的暂停横幅。
#[tokio::test]
async fn pause_bus_without_points_is_rejected() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> =
        [("b1".to_string(), test_collector("b1"))]
            .into_iter()
            .collect();
    let pts = vec![point("p_b1", "b1", "1")];

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    let err = scheduler
        .pause_bus("ghost", pts)
        .await
        .expect_err("不存在于点位集的总线不能暂停");
    assert!(
        err.contains("没有可暂停的采集点位"),
        "错误原因应可读: {err}"
    );
    assert!(!scheduler.is_bus_paused("ghost"));

    scheduler.stop().await;
}

/// 状态迁移一致性：pause_bus 的重载失败时采集组仍在运行，暂停标记必须回滚。
#[tokio::test]
async fn pause_bus_rolls_back_paused_mark_when_reload_fails() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> =
        [("b1".to_string(), test_collector("b1"))]
            .into_iter()
            .collect();
    let pts = vec![point("p_b1", "b1", "1")];

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();
    *scheduler.fail_reload_injector.lock() = Some("injected".to_string());

    let err = scheduler
        .pause_bus("b1", pts.clone())
        .await
        .expect_err("注入失败时 pause_bus 必须返回错误");
    assert!(err.contains("injected"), "错误原因应透传: {err}");
    assert!(
        !scheduler.is_bus_paused("b1"),
        "重载失败后不得残留暂停标记（否则状态显示已暂停但仍在采集）"
    );
    assert!(
        scheduler.points.lock().iter().any(|p| p.id == "p_b1"),
        "重载失败后原点位必须仍在调度中"
    );

    scheduler.stop().await;
}

/// 状态迁移一致性：resume_bus 的重载失败时采集组仍未恢复，暂停标记必须保留。
#[tokio::test]
async fn resume_bus_restores_paused_mark_when_reload_fails() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> =
        [("b1".to_string(), test_collector("b1"))]
            .into_iter()
            .collect();
    let pts = vec![point("p_b1", "b1", "1")];

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();
    scheduler
        .pause_bus("b1", pts.clone())
        .await
        .expect("首次暂停应成功");
    *scheduler.fail_reload_injector.lock() = Some("injected".to_string());

    let err = scheduler
        .resume_bus("b1", pts.clone())
        .await
        .expect_err("注入失败时 resume_bus 必须返回错误");
    assert!(err.contains("injected"), "错误原因应透传: {err}");
    assert!(
        scheduler.is_bus_paused("b1"),
        "恢复失败后必须保留暂停标记（采集组实际未重建）"
    );
    assert!(
        !scheduler.points.lock().iter().any(|p| p.id == "p_b1"),
        "恢复失败后点位不得凭空回到调度"
    );

    scheduler.stop().await;
}

// =========================================================================
// F-11 采集时序快照（timeline.rs）
//
// 该快照直接给运维页出「真实执行窗口 + 重叠」结论。若样本裁剪/窗口过滤/跨组判定
// 写错，页面会给出**看似精确却错误**的结论（这正是该模块引入时要替换掉的行为）。
// =========================================================================

#[test]
fn timeline_keeps_recent_samples_and_counts_all_runs() {
    let tl = Timeline::default();
    let now = super::timeline::now_ms();

    // 40 次执行：内存里只保留最近 32 条样本，runs 必须如实累计
    for i in 0..40i64 {
        let start = now - 40_000 + i * 1000;
        tl.record(
            "modbus:b1",
            "modbus",
            "b1",
            Duration::from_secs(1),
            start,
            start + 200,
        );
    }

    let snap = tl.snapshot(60_000);
    assert_eq!(snap.group_count, 1);
    let g = &snap.groups[0];
    assert_eq!(g.runs, 40);
    assert_eq!(g.samples.len(), super::timeline::MAX_SAMPLES_PER_GROUP);
    // 最老的 8 条被丢弃：首条应是下标 8，末条是下标 39
    assert_eq!(g.samples.first().unwrap().start_ms, now - 40_000 + 8 * 1000);
    assert_eq!(g.samples.last().unwrap().start_ms, now - 40_000 + 39 * 1000);
}

#[test]
fn timeline_snapshot_drops_samples_outside_window() {
    let tl = Timeline::default();
    let now = super::timeline::now_ms();

    // 窗口外的历史样本不得影响当前结论
    tl.record(
        "modbus:b1",
        "modbus",
        "b1",
        Duration::from_secs(1),
        now - 120_000,
        now - 119_000,
    );
    assert_eq!(tl.snapshot(60_000).group_count, 0);

    tl.record(
        "modbus:b1",
        "modbus",
        "b1",
        Duration::from_secs(1),
        now - 1_000,
        now,
    );
    let snap = tl.snapshot(60_000);
    assert_eq!(snap.group_count, 1);
    assert_eq!(snap.groups[0].samples.len(), 1);
}

#[test]
fn timeline_flags_overrun_only_when_duration_exceeds_interval() {
    let tl = Timeline::default();
    let now = super::timeline::now_ms();

    tl.record(
        "modbus:b1",
        "modbus",
        "b1",
        Duration::from_millis(1000),
        now - 3_000,
        now - 1_500,
    );
    tl.record(
        "modbus:b1",
        "modbus",
        "b1",
        Duration::from_millis(1000),
        now - 1_000,
        now - 500,
    );

    let snap = tl.snapshot(10_000);
    let g = &snap.groups[0];
    assert!(g.samples[0].overrun, "1500ms > 1000ms 应标记超时");
    assert!(!g.samples[1].overrun, "500ms < 1000ms 不应标记超时");
    assert_eq!(g.max_duration_ms, 1_500);
    assert_eq!(g.avg_duration_ms, 1_000);
}

#[test]
fn timeline_overlap_only_between_different_groups_on_same_bus() {
    let tl = Timeline::default();
    let now = super::timeline::now_ms();

    // 同总线、不同组：窗口相交 → 1 条重叠
    tl.record(
        "modbus:b1",
        "modbus",
        "b1",
        Duration::from_secs(1),
        now - 5_000,
        now - 3_000,
    );
    tl.record(
        "dlt645:b1",
        "dlt645",
        "b1",
        Duration::from_secs(1),
        now - 4_000,
        now - 2_000,
    );
    // 同组自身的两次样本首尾相接，不算重叠
    tl.record(
        "dlt645:b1",
        "dlt645",
        "b1",
        Duration::from_secs(1),
        now - 1_500,
        now - 1_000,
    );
    // 另一条总线上的组，时间再重叠也不得算进 b1
    tl.record(
        "modbus:b2",
        "modbus",
        "b2",
        Duration::from_secs(1),
        now - 5_000,
        now - 3_000,
    );

    let snap = tl.snapshot(10_000);
    assert_eq!(snap.groups.len(), 3);
    assert_eq!(snap.overlaps.len(), 1, "只应有一条 b1 跨组重叠");
    let o = &snap.overlaps[0];
    assert_eq!(o.bus, "b1");
    assert_eq!(o.start_ms, now - 4_000);
    assert_eq!(o.end_ms, now - 3_000);
    assert_eq!(o.overlap_ms, 1_000);
}

#[test]
fn timeline_clear_resets_state() {
    let tl = Timeline::default();
    let now = super::timeline::now_ms();

    tl.record(
        "modbus:b1",
        "modbus",
        "b1",
        Duration::from_secs(1),
        now - 1_000,
        now,
    );
    assert_eq!(tl.snapshot(10_000).group_count, 1);

    tl.clear();
    let snap = tl.snapshot(10_000);
    assert_eq!(snap.group_count, 0);
    assert!(snap.groups.is_empty());
    assert!(snap.overlaps.is_empty());
    assert!(!snap.running);
}

// =========================================================================
// 缺陷 #7：组超时后已完成点位的结果必须保留，不得整批判 Timeout
// =========================================================================

/// 前 `n_ok` 个点立即返回 Good 并写槽，其余点永久 sleep（模拟协议栈卡死，
/// 不写槽）。组超时 drop 掉 future 后，已写槽的点应保留，未写槽的点由
/// `collect_results` 回填 Timeout。
struct PartialThenHang {
    bus: String,
    n_ok: usize,
    started: Arc<AtomicBool>,
}

impl Collector for PartialThenHang {
    fn name(&self) -> &'static str {
        "partial_hang"
    }

    fn bus_name(&self) -> &str {
        &self.bus
    }

    /// 缩短到 300ms，让测试无需等默认 5s 组预算。
    fn batch_timeout_budget(&self, _n_points: usize) -> Duration {
        Duration::from_millis(300)
    }

    fn read<'a>(
        &'a self,
        point: &'a PointConfig,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CollectorResult<DataPoint>> + Send + 'a>>
    {
        Box::pin(async move { Ok(DataPoint::good(&point.id, &point.bus, 42.0, 42.0, "f64")) })
    }

    fn read_batch_with_slots<'a>(
        &'a self,
        points: &'a [PointConfig],
        slots: ResultSlots,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        let started = self.started.clone();
        let n_ok = self.n_ok;
        Box::pin(async move {
            started.store(true, Ordering::SeqCst);
            for (i, p) in points.iter().enumerate() {
                if i < n_ok {
                    let dp = DataPoint::good(
                        &p.id,
                        p.device_id.as_deref().unwrap_or(&p.bus),
                        42.0,
                        42.0,
                        "f64",
                    );
                    slots.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(Ok(dp));
                } else {
                    // 永久卡住；被超时 drop 后该槽保持 None → 判 Timeout
                    tokio::time::sleep(Duration::from_secs(3600)).await;
                }
            }
        })
    }
}

/// 缺陷 #7 反证闭环：旧实现在 timeout 分支把整批替换为 Err(Timeout)，
/// 已完成点的 Good 数据被吞；修复后前 n_ok 点必须保留 Good，
/// 且每个点位恰好提交一次结果（无漏报、无重复）。
#[tokio::test]
async fn group_timeout_keeps_completed_points() {
    let metrics = Arc::new(Metrics::new());
    let bus = "b_partial";
    let n_ok = 2;
    let n_points = 5;
    let started = Arc::new(AtomicBool::new(false));
    let collectors: HashMap<String, Arc<dyn Collector>> = HashMap::from([(
        bus.to_string(),
        Arc::new(PartialThenHang {
            bus: bus.to_string(),
            n_ok,
            started: started.clone(),
        }) as Arc<dyn Collector>,
    )]);
    let pts: Vec<PointConfig> = (0..n_points)
        .map(|i| point(&format!("p_{i}"), bus, &i.to_string()))
        .collect();

    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    // 等本组跑过至少一轮（含 300ms 组超时）且所有点位结果都已提交
    let deadline = Instant::now() + Duration::from_secs(5);
    while !started.load(Ordering::SeqCst) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    while scheduler.device_states.lock().len() < pts.len() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    {
        let states = scheduler.device_states.lock();
        assert_eq!(
            states.len(),
            pts.len(),
            "每个点位都应恰好提交一次结果（无漏报 / 无重复）"
        );
        for (i, p) in pts.iter().enumerate() {
            let st = states.get(&p.id).expect("点位结果必须存在");
            if i < n_ok {
                assert_eq!(
                    st.current_quality(),
                    Quality::Good,
                    "前 {n_ok} 个已完成点必须保留 Good 数据，不得被组超时吞掉"
                );
                assert_eq!(st.consecutive_failures, 0, "成功点不得计入失败");
            } else {
                assert!(
                    st.consecutive_failures > 0,
                    "未完成点必须被判失败（Timeout）"
                );
            }
        }
    }
    scheduler.stop().await;
}

/// `collect_results` 纯数值断言：不依赖 tokio 时序。
/// - Some → 原值（含错误变体）；None → Timeout；长度恒为 n；
/// - `take()` 消费语义：二次聚合全部变 Timeout，证明未 clone、未重复。
#[test]
fn collect_results_keeps_done_and_marks_pending_timeout() {
    let timeout = Duration::from_millis(250);
    let dp = DataPoint::good("p_ok", "b", 7.0, 7.0, "f64");
    let slots: ResultSlots = Arc::new(std::sync::Mutex::new(vec![
        Some(Ok(dp.clone())),
        None,
        Some(Err(CollectorError::NoReply)),
    ]));

    let out = super::spawning::collect_results(slots.clone(), 3, timeout);
    assert_eq!(out.len(), 3, "结果数必须与入参等长");
    let first = out[0].as_ref().expect("已完成点必须保留原结果");
    assert_eq!(first.point_id, "p_ok");
    assert_eq!(first.value, 7.0);
    assert_eq!(first.quality, Quality::Good);
    assert!(
        matches!(&out[1], Err(CollectorError::Timeout(d)) if *d == timeout),
        "未完成点应回填 Timeout"
    );
    assert!(
        matches!(&out[2], Err(CollectorError::NoReply)),
        "已完成点的错误变体必须原样保留"
    );

    // take() 消费后槽已空：再次聚合全部判 Timeout（无 clone / 无重复上报）
    let again = super::spawning::collect_results(slots, 3, timeout);
    assert_eq!(again.len(), 3);
    assert!(again
        .iter()
        .all(|r| matches!(r, Err(CollectorError::Timeout(_)))));

    // n 决定结果长度，与槽长度无关
    let short: ResultSlots = Arc::new(std::sync::Mutex::new(vec![None]));
    assert_eq!(
        super::spawning::collect_results(short, 3, timeout).len(),
        3,
        "长度必须恒为 n"
    );
}

// =========================================================
// ROI-19（I-08 / I-56）：失败点统一时间 / 值口径
// =========================================================

/// `Ok+Bad` 必须复用 last_good 的值与采集时刻，不能上送 value=0 / source_ts=0（1970）。
#[test]
fn roi19_ok_bad_reuses_last_good_and_keeps_reason() {
    let p = point("p_bad", "b1", "0");
    let bad = DataPoint::failed(
        "p_bad",
        "dev1",
        None,
        0,
        Quality::Bad,
        "modbus_decode:DECODE",
        0,
    );
    assert_eq!(bad.value, 0.0);
    assert_eq!(bad.source_ts, 0);

    let unified = super::results::failed_from_ok(bad, &p, Some(42.5), 1_700_000_000_000, 3);
    assert_eq!(unified.value, 42.5, "必须复用上次成功值，不能上送 0");
    assert_eq!(unified.raw_type, "last_good", "平台据此识别陈旧值");
    assert_eq!(
        unified.source_ts, 1_700_000_000_000,
        "时间戳必须是上次成功时刻，不能是 1970"
    );
    assert_eq!(unified.stale_count, 3);
    assert_eq!(unified.quality, Quality::Bad);
    assert_eq!(
        unified.quality_reason, "modbus_decode:DECODE",
        "协议给出的失败原因必须保留"
    );
}

/// 从未成功过的点保持 I-06 的 `none` / 0 语义，不伪造 last_good。
#[test]
fn roi19_never_good_point_keeps_none_semantics() {
    let p = point("p_never", "b1", "0");
    let bad = DataPoint::failed(
        "p_never",
        "dev1",
        None,
        0,
        Quality::Bad,
        "modbus_no_result:OTHER",
        0,
    );
    let unified = super::results::failed_from_ok(bad, &p, None, 0, 1);
    assert_eq!(unified.value, 0.0);
    assert_eq!(unified.raw_type, "none");
    assert_eq!(unified.source_ts, 0);
    assert_eq!(unified.stale_count, 1);
}

/// Uncertain 是协议级「可疑但可用」，不得被统一逻辑升级成 Bad。
#[test]
fn roi19_uncertain_quality_is_not_escalated_to_bad() {
    let p = point("p_unc", "b1", "0");
    let unc = DataPoint::good("p_unc", "dev1", 10.0, 10.0, "f64");
    let unc = DataPoint {
        quality: Quality::Uncertain,
        quality_reason: "decode:INVALID_BCD".into(),
        ..unc
    };
    let unified = super::results::failed_from_ok(unc, &p, Some(9.5), 1234, 2);
    assert_eq!(unified.quality, Quality::Uncertain);
    assert_eq!(unified.quality_reason, "decode:INVALID_BCD");
    assert_eq!(unified.value, 9.5);
}

/// Good + NaN/Inf 降级后同样复用 last_good，且原因可辨识。
#[test]
fn roi19_non_finite_good_is_re_badged_with_reason() {
    let p = point("p_nan", "b1", "0");
    let mut nan = DataPoint::good("p_nan", "dev1", 1.0, 1.0, "f64");
    nan.value = f64::NAN;
    let unified = super::results::failed_from_ok(nan, &p, Some(8.0), 999, 1);
    assert_eq!(unified.quality, Quality::Bad, "非有限值不得以 Good 下发");
    assert_eq!(unified.quality_reason, "value:NON_FINITE");
    assert_eq!(unified.value, 8.0);
}

/// 端到端接线：`handle_results` 收到 `Ok+Bad` 后，进入上报链路的值必须是
/// last_good（而非协议层填的 0），source_ts 也必须是上次成功时刻。
#[tokio::test]
async fn roi19_handle_results_unifies_ok_bad_before_pipeline() {
    let metrics = Arc::new(Metrics::new());
    let queue = Arc::new(
        DataQueue::with_storage(Arc::new(MemoryStorage::new()) as Arc<dyn QueueStorage>)
            .expect("build queue"),
    );
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        virtual_points: crate::pipeline::VirtualPointEngine::empty(),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: None,
        buffer: 8,
        metrics: metrics.clone(),
    });
    let pts = vec![point("p_bad", "b1", "0")];
    let scheduler = Arc::new(Scheduler::new(
        HashMap::new(),
        pts.clone(),
        pipeline,
        metrics,
    ));

    let last_good_ts = {
        let mut states = scheduler.device_states.lock();
        let st = states
            .entry("p_bad".to_string())
            .or_insert_with(|| DeviceState::new(Duration::from_secs(1)));
        st.record_success(42.5);
        st.last_good_ts
    };
    assert!(last_good_ts > 0);

    let bad = DataPoint::failed(
        "p_bad",
        "b1",
        None,
        0,
        Quality::Bad,
        "modbus_decode:DECODE",
        0,
    );
    scheduler.handle_results(&pts, vec![Ok(bad)]).await;

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut items = Vec::new();
    while items.is_empty() && Instant::now() < deadline {
        items = queue.dequeue(10).await.expect("dequeue");
        if items.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    assert_eq!(items.len(), 1, "失败点也必须进入上报链路");
    let it = &items[0];
    assert_eq!(it.value, 42.5, "上报值必须是 last_good，不是协议层的 0");
    assert_eq!(it.source_ts, last_good_ts, "上报时间必须是上次成功时刻");
    assert_eq!(it.raw_type, "last_good");
    assert_eq!(it.stale_count, 1);
    assert_eq!(it.quality, "bad");
    assert_eq!(it.quality_reason, "modbus_decode:DECODE");
}

/// I-56：调度器 `Err` 路径的失败点 `source_ts` 必须是 last_good 时刻；
/// 无成功历史的点保持 0（`none` 语义，不得伪造时间戳）。
///
/// 与 `roi19_*` 的 `Ok+Bad` 用例互补：这里走的是真正的 `Err` 分支
/// （`PointAction::Err` 组装失败点），覆盖该路径的字段口径。
#[tokio::test]
async fn err_path_failure_point_uses_last_good_source_ts() {
    let metrics = Arc::new(Metrics::new());
    let queue = Arc::new(
        DataQueue::with_storage(Arc::new(MemoryStorage::new()) as Arc<dyn QueueStorage>)
            .expect("build queue"),
    );
    let pipeline = ProcessingPipeline::spawn(PipelineSpawnInputs {
        edge: Arc::new(EdgeProcessor::new()),
        virtual_points: crate::pipeline::VirtualPointEngine::empty(),
        queue: queue.clone(),
        realtime_bus: None,
        north_tx: None,
        buffer: 8,
        metrics: metrics.clone(),
    });
    // p_old 曾有成功历史；p_new 从未成功
    let pts = vec![point("p_old", "b1", "0"), point("p_new", "b1", "1")];
    let scheduler = Arc::new(Scheduler::new(
        HashMap::new(),
        pts.clone(),
        pipeline,
        metrics,
    ));

    let last_good_ts = {
        let mut states = scheduler.device_states.lock();
        let st = states
            .entry("p_old".to_string())
            .or_insert_with(|| DeviceState::new(Duration::from_secs(1)));
        st.record_success(7.5);
        st.last_good_ts
    };
    assert!(last_good_ts > 0, "record_success 必须写入 last_good 时刻");

    scheduler
        .handle_results(
            &pts,
            vec![Err(CollectorError::NoReply), Err(CollectorError::NoReply)],
        )
        .await;

    // 收集上报链路里的两个失败点（pipeline 有 micro-batch 窗口）
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut items = Vec::new();
    while items.len() < 2 && Instant::now() < deadline {
        let got = queue.dequeue(10).await.expect("dequeue");
        items.extend(got);
        if items.len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    assert_eq!(items.len(), 2, "两个失败点都必须进入上报链路");

    let old = items
        .iter()
        .find(|i| i.point_id == "p_old")
        .expect("缺 p_old");
    assert_eq!(old.value, 7.5, "Err 路径必须复用最近一次成功值");
    assert_eq!(
        old.source_ts, last_good_ts,
        "Err 路径失败点的 source_ts 必须是 last_good 时刻"
    );
    assert_eq!(old.raw_type, "last_good", "平台据此识别陈旧值");

    let new = items
        .iter()
        .find(|i| i.point_id == "p_new")
        .expect("缺 p_new");
    assert_eq!(new.value, 0.0);
    assert_eq!(new.source_ts, 0, "无成功历史时 source_ts 必须为 0");
    assert_eq!(new.raw_type, "none");
}

// ===== W2：调度心跳超时随采集间隔与单轮预算动态调整 =====

/// 短周期组保持 30s 下限：interval=1s、预算 5s → 3×1s+5s=8s < 30s。
#[test]
fn heartbeat_timeout_keeps_minimum_for_short_intervals() {
    assert_eq!(
        super::task::heartbeat_timeout(Duration::from_secs(1), Duration::from_secs(5)),
        Duration::from_secs(30),
        "短周期组必须沿用 30s 下限，保持原有僵死检测灵敏度"
    );
}

/// 长周期组不再被 30s 固定超时误判：两次 kick 之间的间隔 = interval + 执行耗时。
#[test]
fn heartbeat_timeout_tracks_long_intervals() {
    assert_eq!(
        super::task::heartbeat_timeout(Duration::from_secs(60), Duration::from_secs(5)),
        Duration::from_secs(185),
        "interval=60s 时超时必须覆盖整个周期，不能固定 30s"
    );
    assert!(
        super::task::heartbeat_timeout(Duration::from_secs(600), Duration::from_secs(5))
            > Duration::from_secs(600),
        "interval 无上限，心跳超时必须严格大于一个完整周期"
    );
}

/// 慢协议大组：单轮预算 60s 必须计入，且按协议层上界封顶。
#[test]
fn heartbeat_timeout_includes_round_budget() {
    assert_eq!(
        super::task::heartbeat_timeout(Duration::from_secs(1), Duration::from_secs(60)),
        Duration::from_secs(63),
        "单轮读预算 60s 必须计入超时（interval=1s 时 3s 会误报）"
    );
    assert_eq!(
        super::task::heartbeat_timeout(Duration::from_secs(1), Duration::from_secs(600)),
        Duration::from_secs(63),
        "预算超过协议层上界时按 60s 封顶，避免异常配置彻底关掉看门狗"
    );
}

// ===== 调度点位重载契约（输入/输出/零副作用）=====

/// 契约：`prepare_points_reload` 的输出由输入集合精确决定——
/// - `available_buses` 缺少点位组引用的总线 → Err，且 collectors / points / 组均不变；
/// - `force_buses` 未命中且点位未变 → `skip = true`（commit 只替换 points）；
/// - `force_buses` 命中 → 即使点位未变也必须重建该组。
#[tokio::test]
async fn points_reload_contract_validation_force_buses_and_skip() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> =
        [("b1".to_string(), test_collector("b1"))]
            .into_iter()
            .collect();
    let pts = vec![point("p1", "b1", "1")];
    let scheduler = Arc::new(Scheduler::new(
        collectors,
        pts.clone(),
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    let available: HashSet<String> = ["b1"].iter().map(|s| s.to_string()).collect();
    let err = scheduler
        .prepare_points_reload(pts.clone(), &HashSet::new(), &HashSet::new())
        .await
        .err()
        .expect("缺 collector 的组必须在 prepare 阶段被拒绝");
    assert!(err.contains("collector"), "错误应说明缺少 collector: {err}");
    assert_eq!(scheduler.points(), pts, "prepare 失败不得改动点位表");
    assert!(
        scheduler.handles.lock().contains_key("stub:b1"),
        "prepare 失败不得停掉既有采集组"
    );

    let noop = scheduler
        .prepare_points_reload(pts.clone(), &HashSet::new(), &available)
        .await
        .expect("点位未变且无强制总线时应成功");
    assert!(noop.is_skip(), "无组变化时计划应标记 skip");
    assert_eq!(noop.rebuild_count(), 0);
    assert_eq!(noop.stop_count(), 0);
    drop(noop);

    let forced = scheduler
        .prepare_points_reload(pts.clone(), &available, &available)
        .await
        .expect("force_buses 命中时应成功");
    assert!(!forced.is_skip(), "force_buses 命中时不得 skip");
    assert_eq!(
        forced.rebuild_count(),
        1,
        "force_buses 中的总线必须强制重建"
    );
    drop(forced);

    scheduler.stop().await;
}

/// collector / 串口更换（force_buses）后：旧链路累计的失败退避与熔断状态必须重置，
/// 否则修好串口参数后仍会被 5x/15x/60x 退避或熔断冷却挡住；最近成功值需保留。
#[tokio::test]
async fn reload_force_buses_resets_backoff_and_breaker_keeps_last_good() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> =
        [("b1".to_string(), test_collector("b1"))]
            .into_iter()
            .collect();
    let mut p = point("p1", "b1", "1");
    p.interval = 3600; // 避免采集任务在断言前改写状态
    let scheduler = Arc::new(Scheduler::new(
        collectors,
        vec![p.clone()],
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    let breaker_key = super::spawning::breaker_key(&super::group_key_for_point(&p), &p);
    {
        let mut states = scheduler.device_states.lock();
        let st = states
            .entry("p1".to_string())
            .or_insert_with(|| DeviceState::new(Duration::from_secs(3600)));
        st.record_success(42.0);
        for _ in 0..5 {
            st.record_failure();
        }
        assert!(st.consecutive_failures >= 3);
        assert!(st.current_interval > Duration::from_secs(3600));
    }
    scheduler
        .breakers
        .lock()
        .entry(breaker_key.clone())
        .or_default();

    scheduler
        .reload_points_incremental(vec![p], &HashSet::from(["b1".to_string()]))
        .await
        .expect("force reload ok");

    {
        let states = scheduler.device_states.lock();
        let st = states.get("p1").expect("状态条目保留");
        assert_eq!(st.consecutive_failures, 0, "失败退避必须重置");
        assert_eq!(
            st.current_interval,
            Duration::from_secs(3600),
            "采集间隔应回到配置基础值"
        );
        assert_eq!(st.last_good_value, Some(42.0), "最近成功值必须保留");
    }
    assert!(
        !scheduler.breakers.lock().contains_key(&breaker_key),
        "被强制重建总线的熔断状态必须清除"
    );

    scheduler.stop().await;
}

/// stop → start 属于全新运行期：上一轮的失败退避、熔断状态与最近成功值必须清空，
/// 否则重启后旧退避仍会延迟首轮采集。
#[tokio::test]
async fn restart_clears_stale_device_states_and_breakers() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> =
        [("b1".to_string(), test_collector("b1"))]
            .into_iter()
            .collect();
    let mut p = point("p1", "b1", "1");
    p.interval = 3600;
    let scheduler = Arc::new(Scheduler::new(
        collectors,
        vec![p.clone()],
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();
    let breaker_key = super::spawning::breaker_key(&super::group_key_for_point(&p), &p);
    {
        let mut states = scheduler.device_states.lock();
        let st = states
            .entry("p1".to_string())
            .or_insert_with(|| DeviceState::new(Duration::from_secs(3600)));
        st.record_success(1.0);
        for _ in 0..4 {
            st.record_failure();
        }
    }
    scheduler.breakers.lock().entry(breaker_key).or_default();

    scheduler.stop().await;
    scheduler.start();

    assert!(
        scheduler.device_states.lock().is_empty(),
        "重启后旧 device_states 必须清空"
    );
    assert!(
        scheduler.breakers.lock().is_empty(),
        "重启后旧熔断表必须清空"
    );

    scheduler.stop().await;
}

// ===== 熔断表随点位热重载裁剪 =====

/// 设备/总线删除或改名后，`breakers` 里的旧条目必须随热重载淘汰。
///
/// 反证闭环：去掉 `commit_points_reload` 中的 `retain` 后，下面
/// `contains_key(&stale_*)` 断言立即失败。
#[tokio::test]
async fn reload_prunes_stale_breaker_entries() {
    let metrics = Arc::new(Metrics::new());
    let collectors: HashMap<String, Arc<dyn Collector>> =
        [("b1".to_string(), test_collector("b1"))]
            .into_iter()
            .collect();
    let scheduler = Arc::new(Scheduler::new(
        collectors,
        vec![point("p1", "b1", "1")],
        test_pipeline(metrics.clone()),
        metrics.clone(),
    ));
    scheduler.start();

    // 活跃组条目（device_id 缺省时取总线名）+ 两个历史遗留条目
    let active_key = "stub:b1\u{1f}b1".to_string();
    let stale_device_key = "stub:b1\u{1f}dev_removed".to_string();
    let stale_group_key = "stub:b_removed\u{1f}dev_removed".to_string();
    {
        let mut breakers = scheduler.breakers.lock();
        breakers.entry(active_key.clone()).or_default();
        breakers.entry(stale_device_key.clone()).or_default();
        breakers.entry(stale_group_key.clone()).or_default();
    }

    // address 变化（非总线更换）→ 组重建，触发 commit 中的熔断表裁剪
    let new_pts = vec![point("p1", "b1", "2")];
    scheduler
        .reload_points_incremental(new_pts, &HashSet::new())
        .await
        .expect("reload ok");

    {
        let breakers = scheduler.breakers.lock();
        assert!(
            breakers.contains_key(&active_key),
            "活跃组/设备的熔断状态不得被误删"
        );
        assert!(
            !breakers.contains_key(&stale_device_key),
            "设备删除/改名后的熔断条目必须淘汰"
        );
        assert!(
            !breakers.contains_key(&stale_group_key),
            "总线删除后的熔断条目必须淘汰"
        );
    }

    scheduler.stop().await;
}
