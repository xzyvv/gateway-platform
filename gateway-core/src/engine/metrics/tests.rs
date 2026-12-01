use super::*;
use std::sync::atomic::Ordering;

#[test]
fn test_export_contains_alias_metrics() {
    let m = Metrics::new();
    let out = m.prometheus_export();
    assert!(out.contains("gateway_uplink_total"));
    assert!(out.contains("gateway_queue_length"));
    assert!(out.contains("gateway_devices_online"));
    assert!(out.contains("gateway_errors_total"));
    // DD-38：硬件看门狗写失败计数必须有导出行，否则现场无法判断「喂狗已失效」。
    assert!(
        out.contains("gateway_watchdog_hw_write_errors_total "),
        "{out}"
    );

    // DD-62：日志 WS 丢行要有独立计数。
    m.add_log_ws_dropped(3);
    let out = m.prometheus_export();
    assert!(out.contains("gateway_log_ws_dropped_total 3\n"), "{out}");
}

/// #5/#6：死信处置链路（重投 / 重投冲突 / 主动清理 / 自动裁剪）必须有指标。
///
/// 这几个数字此前只存在于 handler 的 200/409 响应里，Grafana 上完全不可见：
/// 「有人一直点重投但一直失败」和「后台正在悄悄裁剪数据」都无法被发现。
#[test]
fn test_export_contains_dead_letter_disposal_metrics() {
    let m = Metrics::new();
    m.inc_dead_letter_replay();
    m.inc_dead_letter_replay_conflict();
    m.add_dead_letter_purged(5);
    m.record_dead_letter_trim(9);
    let out = m.prometheus_export();
    assert!(out.contains("gateway_dead_letter_replay_total 1"), "{out}");
    assert!(
        out.contains("gateway_dead_letter_replay_conflict_total 1"),
        "{out}"
    );
    assert!(out.contains("gateway_dead_letter_purged_total 5"), "{out}");
    assert!(out.contains("gateway_dead_letter_trimmed_total 9"), "{out}");
    assert!(
        out.contains("gateway_dead_letter_last_trim_rows 9"),
        "{out}"
    );
    // 时间戳是 gauge，必须落在「当下附近」而不是 0（0 表示从未裁剪）
    let ts = m.dead_letter_trim_stats().1;
    assert!(
        ts > 1_600_000_000_000,
        "last_trim_ms 必须写入真实时间: {ts}"
    );
}

/// 回归：`queue_persist` 子结构的 render 此前从未被 `prometheus_export` 调用，
/// 导致队列持久化 / WAL / outbox 降级指标在 `/api/metrics` 上完全不可见。
#[test]
fn test_export_contains_queue_persist_and_wal_gauges() {
    let m = Metrics::new();
    m.queue_persist.persist_dropped.store(3, Ordering::Relaxed);
    m.queue_persist
        .wal_size_bytes
        .store(1234, Ordering::Relaxed);
    m.queue_persist.db_size_bytes.store(5678, Ordering::Relaxed);
    // DD-17：降级态与内存缓冲深度必须能导出，否则「数据只在内存」不可见
    m.queue_persist.fallback_depth.store(7, Ordering::Relaxed);
    m.queue_persist.degraded.store(1, Ordering::Relaxed);
    let out = m.prometheus_export();
    assert!(out.contains("gateway_queue_persist_dropped_total 3"));
    assert!(out.contains("gateway_wal_size_bytes 1234"));
    assert!(out.contains("gateway_sqlite_db_size_bytes 5678"));
    assert!(out.contains("gateway_queue_fallback_depth 7"));
    assert!(out.contains("gateway_queue_degraded 1"));
}

/// DD-23：模板缺变量 / 空串丢行必须能导出（静默丢数据不可接受）。
#[test]
fn test_export_contains_mqtt_template_loss_counters() {
    let m = Metrics::new();
    m.inc_mqtt_template_missing_vars();
    m.inc_mqtt_template_missing_vars();
    m.inc_mqtt_payload_empty_line_dropped();
    let out = m.prometheus_export();
    assert!(out.contains("gateway_mqtt_template_missing_vars_total 2"));
    assert!(out.contains("gateway_mqtt_payload_empty_lines_dropped_total 1"));
}

/// 回归：OPC UA 写回持锁等待指标必须出现在 `/api/metrics`，否则现场无法观测
/// 「写回锁竞争导致读/订阅变慢」。与 queue_persist 同类——新增子结构务必接入 render。
#[test]
fn test_export_contains_opcua_write_wait_metrics() {
    let m = Metrics::new();
    m.opcua_write.record(3_200_000, false, false);
    m.opcua_write.record(6_000_000, true, false);
    let out = m.prometheus_export();
    assert!(
        out.contains("# TYPE gateway_opcua_write_wait_us histogram"),
        "{out}"
    );
    assert!(out.contains("gateway_opcua_write_wait_us_count 2"), "{out}");
    assert!(
        out.contains("gateway_opcua_write_timeouts_total 1"),
        "{out}"
    );
}

#[test]
fn test_uplink_total_is_sum_of_successes() {
    let m = Metrics::new();
    m.mqtt.publish_success.store(42, Ordering::Relaxed);
    m.webhook.publish_success.store(8, Ordering::Relaxed);
    let out = m.prometheus_export();
    // uplink_total = 42 + 8 = 50
    assert!(out.contains("gateway_uplink_total 50"));
}

#[test]
fn test_queue_length_alias() {
    let m = Metrics::new();
    m.queue_depth.store(1234, Ordering::Relaxed);
    let out = m.prometheus_export();
    assert!(out.contains("gateway_queue_length 1234"));
}

#[test]
fn test_devices_online_alias() {
    let m = Metrics::new();
    m.points_online.store(56, Ordering::Relaxed);
    let out = m.prometheus_export();
    assert!(out.contains("gateway_devices_online 56"));
}

#[test]
fn test_point_write_counters() {
    let m = Metrics::new();
    assert_eq!(m.point_write_total.load(Ordering::Relaxed), 0);
    assert_eq!(m.point_write_failures.load(Ordering::Relaxed), 0);
    m.record_point_write(true);
    m.record_point_write(true);
    m.record_point_write(false);
    let out = m.prometheus_export();
    assert!(out.contains("gateway_point_write_total 3"));
    assert!(out.contains("gateway_point_write_error_total 1"));
}

#[test]
fn test_errors_total_is_sum() {
    let m = Metrics::new();
    m.collect.serial_errors.store(3, Ordering::Relaxed);
    m.collect.collect_failures.store(5, Ordering::Relaxed);
    m.lifecycle.task_panics.store(2, Ordering::Relaxed);
    let out = m.prometheus_export();
    // errors_total = 3 + 5 + 2 = 10
    assert!(out.contains("gateway_errors_total 10"));
}

#[test]
fn test_sink_send_total_increments() {
    let m = Metrics::new();
    m.inc_sink_send(SinkId::OpcUa);
    m.inc_sink_send(SinkId::OpcUa);
    m.inc_sink_send(SinkId::Modbus);
    assert_eq!(m.sink_send_total(SinkId::OpcUa), 2);
    assert_eq!(m.sink_send_total(SinkId::Modbus), 1);
    // 独立槽位：写 OpcUa 不得影响 Modbus 的 dropped
    assert_eq!(m.sink_dropped_total(SinkId::Modbus), 0);
}

#[test]
fn test_sink_dropped_total_increments() {
    let m = Metrics::new();
    m.inc_sink_dropped(SinkId::OpcUa);
    m.inc_sink_dropped(SinkId::OpcUa);
    m.inc_sink_dropped(SinkId::OpcUa);
    assert_eq!(m.sink_dropped_total(SinkId::OpcUa), 3);
}

#[test]
fn test_sink_channel_depth_set() {
    let m = Metrics::new();
    m.set_sink_channel_depth(SinkId::Modbus, 42);
    assert_eq!(m.sink_channel_depth(SinkId::Modbus), 42);
    // 负值被 clamp 到 0
    m.set_sink_channel_depth(SinkId::Modbus, -5);
    assert_eq!(m.sink_channel_depth(SinkId::Modbus), 0);
}

/// P2-2：`SinkId` 是编译期穷举表，槽位与名字必须一一对应、互不重复。
#[test]
fn test_sink_id_slots_are_unique_and_named() {
    assert_eq!(SinkId::ALL.len(), SinkId::COUNT);
    let mut names: Vec<&str> = SinkId::ALL.iter().map(|s| s.as_str()).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(
        names.len(),
        SinkId::COUNT,
        "SinkId::ALL 中不得有重复的标签值"
    );
    assert!(names.contains(&"opcua"));
    assert!(names.contains(&"modbus"));
}

#[test]
fn test_prometheus_export_includes_sink_metrics() {
    let m = Metrics::new();
    m.inc_sink_send(SinkId::OpcUa);
    m.inc_sink_send(SinkId::OpcUa);
    m.inc_sink_dropped(SinkId::OpcUa);
    m.set_sink_channel_depth(SinkId::OpcUa, 7);
    let out = m.prometheus_export();
    assert!(out.contains("gateway_sink_send_total"));
    assert!(out.contains("sink_dropped_total"));
    assert!(out.contains("sink_channel_depth"));
    assert!(out.contains("opcua"));
}

/// P2-2 验收：**零活动**下也必须输出全部内置 sink（预注册，面板无空洞）。
///
/// 旧实现按「已出现过的 HashMap key」输出，从未上报过的 sink 完全不出现在
/// 导出里，Prometheus 面板与告警规则会因缺序列而静默失效。
#[test]
fn test_prometheus_export_pre_registers_all_sinks_without_activity() {
    let m = Metrics::new();
    let out = m.prometheus_export();

    for sink in SinkId::ALL {
        for metric in [
            "gateway_sink_send_total",
            "gateway_sink_dropped_total",
            "gateway_sink_channel_depth",
        ] {
            assert!(
                out.contains(&format!("{}{{sink=\"{}\"}} 0", metric, sink.as_str())),
                "{} 段缺 {} 的零值序列：\n{}",
                metric,
                sink.as_str(),
                out
            );
        }
    }
}

/// P2-2 回归：导出值与直接读槽位一致，且三个 section 互相独立
/// （某 sink 只在 send 有值、在 dropped / depth 段仍须输出 0）。
#[test]
fn test_prometheus_export_sink_slots_match_direct_reads() {
    let m = Metrics::new();
    m.inc_sink_send(SinkId::Modbus);
    m.inc_sink_send(SinkId::Modbus);
    m.inc_sink_send(SinkId::OpcUa);
    m.inc_sink_dropped(SinkId::OpcUa);
    m.inc_sink_dropped(SinkId::OpcUa);
    m.inc_sink_dropped(SinkId::OpcUa);
    m.set_sink_channel_depth(SinkId::Modbus, 42);
    m.set_sink_channel_depth(SinkId::OpcUa, 7);

    let out = m.prometheus_export();

    assert_eq!(m.sink_send_total(SinkId::Modbus), 2);
    assert_eq!(m.sink_send_total(SinkId::OpcUa), 1);
    assert_eq!(m.sink_dropped_total(SinkId::Modbus), 0);
    assert_eq!(m.sink_dropped_total(SinkId::OpcUa), 3);
    assert_eq!(m.sink_channel_depth(SinkId::Modbus), 42);
    assert_eq!(m.sink_channel_depth(SinkId::OpcUa), 7);

    assert!(
        out.contains("gateway_sink_send_total{sink=\"modbus\"} 2"),
        "send modbus=2：\n{out}"
    );
    assert!(
        out.contains("gateway_sink_send_total{sink=\"opcua\"} 1"),
        "send opcua=1：\n{out}"
    );
    // dropped 段：modbus 未丢过 → 仍输出 0
    assert!(
        out.contains("gateway_sink_dropped_total{sink=\"modbus\"} 0"),
        "dropped modbus 应为 0：\n{out}"
    );
    assert!(
        out.contains("gateway_sink_dropped_total{sink=\"opcua\"} 3"),
        "dropped opcua=3：\n{out}"
    );
    assert!(
        out.contains("gateway_sink_channel_depth{sink=\"modbus\"} 42"),
        "depth modbus=42：\n{out}"
    );
    assert!(
        out.contains("gateway_sink_channel_depth{sink=\"opcua\"} 7"),
        "depth opcua=7：\n{out}"
    );
}

#[test]
fn test_zero_values_when_no_activity() {
    let m = Metrics::new();
    let out = m.prometheus_export();
    assert!(out.contains("gateway_uplink_total 0"));
    assert!(out.contains("gateway_errors_total 0"));
}

/// record_collect 应正确跟踪采集总次数、失败次数、耗时累计
#[test]
fn test_record_collect_tracks_success_and_failure() {
    let m = Metrics::new();
    // 3 次成功 + 2 次失败
    m.record_collect(true, 100);
    m.record_collect(true, 200);
    m.record_collect(true, 300);
    m.record_collect(false, 50);
    m.record_collect(false, 150);
    assert_eq!(
        m.collect.collect_total.load(Ordering::Relaxed),
        5,
        "collect_total 应为 5"
    );
    assert_eq!(
        m.collect.collect_failures.load(Ordering::Relaxed),
        2,
        "collect_failures 应为 2"
    );
    // duration sum = 100+200+300+50+150 = 800
    assert_eq!(m.collect.duration.sum(), 800, "duration_sum 应为 800");
    assert_eq!(m.collect.duration.count(), 5, "duration_count 应为 5");
}

/// 采集失败按 `by_reason` 拆分导出：分桶总和恒等于失败总量。
#[test]
fn test_collect_failures_exported_by_reason() {
    let m = Metrics::new();
    m.record_collect_with_reason(false, 10, Some(CollectErrorCode::Timeout));
    m.record_collect_with_reason(false, 10, Some(CollectErrorCode::Timeout));
    m.record_collect_with_reason(false, 10, Some(CollectErrorCode::Io));
    // 无错误码的失败归入 other 桶
    m.record_collect_with_reason(false, 10, None);
    m.record_collect_with_reason(true, 10, None);

    assert_eq!(m.collect.collect_failures.load(Ordering::Relaxed), 4);
    assert_eq!(
        m.collect.failures_by_reason.load(CollectErrorCode::Timeout),
        2
    );
    assert_eq!(m.collect.failures_by_reason.load(CollectErrorCode::Io), 1);
    assert_eq!(
        m.collect.failures_by_reason.load(CollectErrorCode::Other),
        1
    );

    let out = m.prometheus_export();
    assert!(out.contains("gateway_collect_failures{by_reason=\"timeout\"} 2"));
    assert!(out.contains("gateway_collect_failures{by_reason=\"io\"} 1"));
    assert!(out.contains("gateway_collect_failures{by_reason=\"other\"} 1"));
    // 成功不计入任何失败桶
    assert!(out.contains("gateway_collect_failures{by_reason=\"crc\"} 0"));
}

/// R2: ConnAck 被拒计数应出现在 Prometheus 导出中
#[test]
fn test_prometheus_export_includes_connack_refused() {
    let m = Metrics::new();
    m.inc_mqtt_connack_refused();
    m.inc_mqtt_connack_refused();
    let out = m.prometheus_export();
    assert!(out.contains("gateway_mqtt_connack_refused_total 2"));
}

/// X1 (反证闭环)：`pipeline` 子结构的 render 此前从未在 `prometheus_export`
/// 中被调用——`gateway_pipeline_submitted_total` / `gateway_pipeline_dropped_total`
/// 会被无声地吞掉，运维侧只能用 logs 找数据丢失。
///
/// 反证：删掉 [prometheus.rs](`crate::engine::metrics::prometheus`) 里
/// `self.pipeline.render(&mut out);` 这一行，下方 `gateway_pipeline_dropped_total 5`
/// 断言立刻失败。
#[test]
fn test_export_contains_pipeline_metrics() {
    let m = Metrics::new();
    // 直接走子结构字段——保证子结构 API 与 Prometheus 渲染契约一致
    m.pipeline.dropped.store(5, Ordering::Relaxed);
    m.pipeline.submitted.store(8, Ordering::Relaxed);
    let out = m.prometheus_export();
    assert!(
        out.contains("gateway_pipeline_dropped_total 5"),
        "X1: 导出口径必须能透出 dropped 子结构值；实际输出片段:\n{}",
        out
    );
    assert!(
        out.contains("gateway_pipeline_submitted_total 8"),
        "X1: 导出口径必须能透出 submitted 子结构值"
    );
    // 防止重命名 / 把两条合并写漏一个
    let help_lines: Vec<&str> = out
        .lines()
        .filter(|l| l.starts_with("# HELP gateway_pipeline_"))
        .collect();
    assert_eq!(
        help_lines.len(),
        2,
        "X1: 应恰好有 2 条 pipeline HELP 行，实际 {}",
        help_lines.len()
    );
}

/// X1 (反证闭环)：直接 inc 子结构字段，配合 export 验证渲染路径。
#[test]
fn test_pipeline_metrics_render_handles_large_values() {
    let m = Metrics::new();
    // 大值（Avoid rolling-over 60-year-uptime scenario 仿真）
    m.pipeline.dropped.store(u64::MAX / 2, Ordering::Relaxed);
    let out = m.prometheus_export();
    assert!(out.contains(&format!("gateway_pipeline_dropped_total {}", u64::MAX / 2)));
}

/// X2 (反证闭环)：facade `inc_mqtt_outbox_sync_fallback` 与 Prometheus
/// 导出契约——一旦改 facade 不再 inc，将导致 rate 告警永远为 0。
///
/// 反证：把 facade body 改成 `let _ = self.mqtt.outbox_sync_fallback;`
/// （保留读、移除写）→ 下方 2 个 inc 后导出仍是 0，断言失败。
#[test]
fn test_mqtt_outbox_sync_fallback_counter() {
    let m = Metrics::new();
    m.inc_mqtt_outbox_sync_fallback();
    m.inc_mqtt_outbox_sync_fallback();
    // 子结构字段也按同步 +1，便于直接白盒校验
    assert_eq!(m.mqtt.outbox_sync_fallback.load(Ordering::Relaxed), 2);
    let out = m.prometheus_export();
    assert!(
        out.contains("gateway_mqtt_outbox_sync_fallback_total 2"),
        "X2: 导出口径必须能透出 fallback 计数；实际输出:\n{}",
        out
    );
}

/// outbox 确认/删除失败必须可观测：旧实现 `let _ =` 吞掉错误，
/// 现场只能靠「数据重复」反推。facade 与 Prometheus 导出必须同时生效。
#[test]
fn test_mqtt_outbox_confirm_failed_counter() {
    let m = Metrics::new();
    m.inc_mqtt_outbox_confirm_failed();
    m.inc_mqtt_outbox_confirm_failed();
    m.inc_mqtt_outbox_confirm_failed();
    assert_eq!(m.mqtt.confirm_failed.load(Ordering::Relaxed), 3);
    let out = m.prometheus_export();
    assert!(
        out.contains("gateway_mqtt_outbox_confirm_failed_total 3"),
        "确认失败计数必须导出；实际输出:\n{}",
        out
    );
}

/// MQTT outbox 容量清理：失败与按上限删除的行数都必须可观测。
#[test]
fn test_mqtt_outbox_cleanup_counters() {
    let m = Metrics::new();
    m.inc_mqtt_outbox_dropped(5);
    m.inc_mqtt_outbox_cleanup_failed();
    assert_eq!(m.mqtt.outbox_dropped.load(Ordering::Relaxed), 5);
    assert_eq!(m.mqtt.outbox_cleanup_failed.load(Ordering::Relaxed), 1);
    let out = m.prometheus_export();
    assert!(
        out.contains("gateway_mqtt_outbox_dropped_total 5"),
        "容量背压删除行数必须导出；实际输出:\n{}",
        out
    );
    assert!(
        out.contains("gateway_mqtt_outbox_cleanup_failed_total 1"),
        "清理失败次数必须导出；实际输出:\n{}",
        out
    );
}

/// 决策表 #25：单事务往返延迟埋点应正确累计、分桶并导出
#[test]
fn test_record_transaction_latency_and_export() {
    let m = Metrics::new();
    m.record_transaction(true, 150); // 落入 <=200 桶
    m.record_transaction(true, 40_000); // 落入 <=50000 桶
    m.record_transaction(false, 6_000_000); // 超出 5s → +Inf 桶，且计入失败
    assert_eq!(m.transaction.duration.count(), 3);
    assert_eq!(m.transaction.duration.sum(), 150 + 40_000 + 6_000_000);
    assert_eq!(m.transaction.failures.load(Ordering::Relaxed), 1);
    // 分桶：<=200 有 1 笔
    assert_eq!(m.transaction.duration.bucket(0), 1);
    // 最后一个桶（+Inf）承接超 5s 的那笔
    assert_eq!(m.transaction.duration.bucket(9), 1);

    let out = m.prometheus_export();
    assert!(out.contains("# TYPE gateway_bus_transaction_duration_us histogram"));
    assert!(out.contains("gateway_bus_transaction_duration_us_count 3"));
    // 事务失败已按原因标签化：未带错误码的失败落 `other` 桶
    assert!(
        out.contains("gateway_bus_transaction_failures_total{by_reason=\"other\"} 1"),
        "事务失败应导出为带 by_reason 标签的序列；实际输出:\n{}",
        out
    );
    // 累积语义：+Inf 桶应等于总笔数
    assert!(out.contains("gateway_bus_transaction_duration_us_bucket{le=\"+Inf\"} 3"));
}

// ===== 每总线四指标：Metrics facade 写入路径 =====

/// `record_collect_scoped` 必须同时写到「全局采集计数」与「总线/点位维度」，
/// 且错误码、设备归属一并透传（否则四指标无从统计）。
#[test]
fn test_record_collect_scoped_fills_both_dimensions() {
    let m = Metrics::new();
    m.record_collect_scoped("bus-a", "p1", "dev1", true, 1_000, None);
    m.record_collect_scoped(
        "bus-a",
        "p2",
        "dev1",
        false,
        2_000,
        Some(CollectErrorCode::Timeout),
    );

    // 全局维度
    assert_eq!(m.collect.collect_total.load(Ordering::Relaxed), 2);
    assert_eq!(m.collect.collect_failures.load(Ordering::Relaxed), 1);

    // 总线维度
    let bus = &m.scoped.bus_snapshot(0)["bus-a"];
    assert_eq!(bus.total, 2);
    assert_eq!(bus.success, 1);
    assert_eq!(bus.failed, 1);
    assert_eq!(bus.timeouts, 1);
    assert_eq!(bus.timeout_rate(), Some(50.0));
    assert_eq!(bus.last_error_code, Some(CollectErrorCode::Timeout));
    assert_eq!(
        bus.online_devices, 1,
        "dev1 的 p1 最近一次成功 → 整台设备仍在线"
    );

    // 点位维度
    let point = &m.scoped.point_snapshot(0)["p1"];
    assert_eq!(point.total, 1);
    assert_eq!(point.online_devices, 0, "点位维度不统计设备");
    assert_eq!(point.reconnects, 0, "点位维度不统计重连");
}

/// `inc_bus_reconnect` 只累计到总线维度，且是累计值（多次调用递增）。
#[test]
fn test_inc_bus_reconnect_accumulates_on_bus_dimension() {
    let m = Metrics::new();
    m.inc_bus_reconnect("bus-a");
    m.inc_bus_reconnect("bus-a");

    assert_eq!(m.scoped.bus_snapshot(0)["bus-a"].reconnects, 2);
    assert!(
        m.scoped.point_snapshot(0).is_empty(),
        "重连不得污染点位维度"
    );
}

/// 空总线名 / 空点位名的写入不应污染任何维度。
#[test]
fn test_record_collect_scoped_skips_empty_scope() {
    let m = Metrics::new();
    m.record_collect_scoped("", "", "", true, 1_000, None);
    assert!(m.scoped.bus_snapshot(0).is_empty());
    assert!(m.scoped.point_snapshot(0).is_empty());
    // 全局采集计数仍应累计（这是全局事实，与维度无关）
    assert_eq!(m.collect.collect_total.load(Ordering::Relaxed), 1);
}

/// r15-WH4：outbox 背压丢弃必须独立可告警，不能混进 data_lost（根因不同）。
#[test]
fn test_webhook_outbox_dropped_metric() {
    let m = Metrics::new();
    assert_eq!(m.webhook.outbox_dropped.load(Ordering::Relaxed), 0);
    m.inc_webhook_outbox_dropped(7);
    m.inc_webhook_outbox_dropped(3);
    assert_eq!(m.webhook.outbox_dropped.load(Ordering::Relaxed), 10);
    let out = m.prometheus_export();
    assert!(
        out.contains("gateway_webhook_outbox_dropped_total 10"),
        "{out}"
    );
}

/// ROI-08：采集总量与失败数按 `bus` 拆分导出。
#[test]
fn roi08_collect_metrics_labeled_by_bus() {
    let m = Metrics::new();
    m.record_collect_scoped("bus-a", "p1", "dev1", true, 10, None);
    m.record_collect_scoped(
        "bus-a",
        "p1",
        "dev1",
        false,
        10,
        Some(CollectErrorCode::Timeout),
    );
    m.record_collect_scoped("bus-b", "p2", "", true, 10, None);

    let out = m.prometheus_export();
    assert!(
        out.contains("gateway_collect_total{bus=\"bus-a\"} 2"),
        "{out}"
    );
    assert!(
        out.contains("gateway_collect_total{bus=\"bus-b\"} 1"),
        "{out}"
    );
    assert!(
        out.contains("gateway_collect_failures{bus=\"bus-a\",by_reason=\"timeout\"} 1"),
        "{out}"
    );
    // 未发生失败的总线仍输出 0，避免序列集合抖动
    assert!(
        out.contains("gateway_collect_failures{bus=\"bus-b\",by_reason=\"timeout\"} 0"),
        "{out}"
    );
}

/// ROI-08：点位失败序列带 `bus` / `device` 标签，并导出设备在线 gauge。
#[test]
fn roi08_scoped_export_has_bus_device_and_online_gauge() {
    let m = Metrics::new();
    m.record_collect_scoped(
        "bus-a",
        "p1",
        "dev1",
        false,
        10,
        Some(CollectErrorCode::Timeout),
    );
    // 失败后成功：在线状态取「最近一次采集」
    m.record_collect_scoped("bus-a", "p1", "dev1", true, 10, None);
    m.record_collect_scoped("bus-b", "p2", "dev2", false, 10, Some(CollectErrorCode::Io));

    let out = m.prometheus_export();
    assert!(
        out.contains(
            "gateway_collect_failures_scoped{bus=\"bus-a\",device=\"dev1\",point=\"p1\"} 1"
        ),
        "{out}"
    );
    assert!(
        out.contains(
            "gateway_collect_failures_scoped{bus=\"bus-b\",device=\"dev2\",point=\"p2\"} 1"
        ),
        "{out}"
    );
    assert!(
        out.contains("gateway_device_online{device=\"dev1\"} 1"),
        "{out}"
    );
    assert!(
        out.contains("gateway_device_online{device=\"dev2\"} 0"),
        "{out}"
    );
}

/// ROI-08：热重载裁剪已移除设备，避免在线状态序列残留。
#[test]
fn roi08_retain_devices_prunes_removed_device() {
    let m = Metrics::new();
    m.record_collect_scoped("bus-a", "p1", "dev1", true, 10, None);
    m.record_collect_scoped("bus-a", "p2", "dev2", true, 10, None);

    let keep = std::iter::once("dev1".to_string()).collect();
    m.scoped.retain_devices(&keep);

    let out = m.prometheus_export();
    assert!(
        out.contains("gateway_device_online{device=\"dev1\"} 1"),
        "{out}"
    );
    assert!(!out.contains("device=\"dev2\""), "{out}");
}
