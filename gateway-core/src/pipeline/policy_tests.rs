//! 上报策略引擎单元测试（替代旧 edge/nodes 测试）

use super::*;
use crate::config::{PointConfig, ReportPolicy, ReportStrategy};
use crate::engine::model::{AggFn, DataPoint, Quality};
use crate::queue::UplinkClass;

fn good(id: &str, value: f64, ts: i64) -> DataPoint {
    DataPoint {
        point_id: id.to_string(),
        device_id: "dev".to_string(),
        value,
        raw_value: value,
        raw_type: "u16".to_string(),
        quality: Quality::Good,
        quality_reason: String::new(),
        timestamp: ts,
        source_ts: ts,
        stale_count: 0,
        value_text: None,
    }
}

fn point_with(id: &str, policy: ReportPolicy) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        report_policy: Some(policy),
        ..PointConfig::default()
    }
}

#[test]
fn full_detail_reports_all_samples_and_history_only_none() {
    let ep = EdgeProcessor::new();
    let p = PointConfig {
        id: "p1".into(),
        ..PointConfig::default()
    };
    assert_eq!(
        ep.process(&p, good("p1", 1.0, 1_000)),
        Some(UplinkClass::Periodic)
    );
    assert_eq!(
        ep.process(&p, good("p1", 1.0, 2_000)),
        Some(UplinkClass::Periodic)
    );
}

#[test]
fn immediate_change_urgent_only_beyond_deadband() {
    let ep = EdgeProcessor::new();
    let p = point_with("p", ReportPolicy::immediate(1.0, 0));
    assert_eq!(
        ep.process(&p, good("p", 10.0, 1_000)),
        Some(UplinkClass::Urgent)
    );
    assert_eq!(ep.process(&p, good("p", 10.5, 2_000)), None);
    assert_eq!(
        ep.process(&p, good("p", 12.0, 3_000)),
        Some(UplinkClass::Urgent)
    );
}

#[test]
fn coalesced_emits_latest_per_point_on_cycle_tick() {
    let ep = EdgeProcessor::new();
    ep.configure(ReportPolicy::full_detail(), 5);
    let p = point_with("p", ReportPolicy::coalesced(0.0, 0));
    assert_eq!(ep.process(&p, good("p", 1.0, 1_000)), None);
    assert_eq!(ep.process(&p, good("p", 2.0, 2_000)), None);
    let now = DataPoint::now();
    let res = ep.tick(std::slice::from_ref(&p), now + 6_000);
    assert!(res.cycle_flushed);
    assert_eq!(res.emits.len(), 1);
    assert_eq!(res.emits[0].point.value, 2.0);
    assert!(res.emits[0].promote_history);
    // 无变化时下一个周期不产出空消息
    let res2 = ep.tick(std::slice::from_ref(&p), now + 12_000);
    assert!(res2.emits.is_empty());
}

#[test]
fn latest_snapshot_emits_latest_and_skips_when_no_new_sample() {
    let ep = EdgeProcessor::new();
    ep.configure(ReportPolicy::full_detail(), 5);
    let p = point_with("p", ReportPolicy::latest_snapshot(0.0, 0));
    assert_eq!(ep.process(&p, good("p", 5.0, 1_000)), None);
    let now = DataPoint::now();
    let res = ep.tick(std::slice::from_ref(&p), now + 6_000);
    assert_eq!(res.emits.len(), 1);
    assert_eq!(res.emits[0].point.value, 5.0);
    let res2 = ep.tick(std::slice::from_ref(&p), now + 12_000);
    assert!(res2.emits.is_empty());
}

#[test]
fn window_aggregate_closes_independent_window() {
    let ep = EdgeProcessor::new();
    let p = point_with("p", ReportPolicy::window_aggregate(10, AggFn::Avg, 0.0, 0));
    // 窗口 [0, 10000): 2 个样本
    assert_eq!(ep.process(&p, good("p", 2.0, 1_000)), None);
    assert_eq!(ep.process(&p, good("p", 4.0, 2_000)), None);
    // 跨窗样本触发旧窗闭合，新窗继续累积
    assert_eq!(ep.process(&p, good("p", 8.0, 11_000)), None);
    let res = ep.tick(std::slice::from_ref(&p), 12_000);
    assert_eq!(res.emits.len(), 1);
    assert_eq!(res.emits[0].point.value, 3.0);
    assert_eq!(res.emits[0].point.timestamp, 10_000);
    assert_eq!(res.emits[0].point.raw_type, "aggregated");
}

#[test]
fn bad_quality_bypasses_policy_and_does_not_overwrite_baseline() {
    let ep = EdgeProcessor::new();
    let p = point_with("p", ReportPolicy::immediate(1.0, 0));
    assert_eq!(
        ep.process(&p, good("p", 10.0, 1_000)),
        Some(UplinkClass::Urgent)
    );
    let bad = DataPoint::failed("p", "dev", Some(10.0), 2_000, Quality::Bad, "timeout", 1);
    assert_eq!(ep.process(&p, bad), Some(UplinkClass::Urgent));
    // 恢复样本强制上行（即使值落在死区内）
    assert_eq!(
        ep.process(&p, good("p", 10.2, 3_000)),
        Some(UplinkClass::Urgent)
    );
}

#[test]
fn nan_bypasses_without_updating_baseline() {
    let ep = EdgeProcessor::new();
    let p = point_with("p", ReportPolicy::immediate(1.0, 0));
    assert_eq!(
        ep.process(&p, good("p", 10.0, 1_000)),
        Some(UplinkClass::Urgent)
    );
    assert_eq!(
        ep.process(&p, good("p", f64::NAN, 2_000)),
        Some(UplinkClass::Urgent)
    );
    // 基线仍为 10.0：10.5 在死区内应被抑制
    assert_eq!(ep.process(&p, good("p", 10.5, 3_000)), None);
}

#[test]
fn heartbeat_resends_unchanged_point_on_cycle_tick() {
    let ep = EdgeProcessor::new();
    ep.configure(ReportPolicy::full_detail(), 5);
    let p = point_with("p", ReportPolicy::immediate(1.0, 10));
    assert_eq!(
        ep.process(&p, good("p", 10.0, 1_000)),
        Some(UplinkClass::Urgent)
    );
    let now = DataPoint::now();
    let res = ep.tick(std::slice::from_ref(&p), now + 11_000);
    assert!(res.cycle_flushed);
    assert_eq!(res.emits.len(), 1);
    assert_eq!(res.emits[0].point.value, 10.0);
    assert!(!res.emits[0].promote_history);
}

#[test]
fn policy_change_resets_point_state_and_prune_removes_state() {
    let ep = EdgeProcessor::new();
    let p1 = point_with("p", ReportPolicy::immediate(5.0, 0));
    assert_eq!(
        ep.process(&p1, good("p", 10.0, 1_000)),
        Some(UplinkClass::Urgent)
    );
    // 策略变更：即使值未变化也按首样本上报
    let p2 = point_with("p", ReportPolicy::immediate(5.0, 0));
    let mut p3 = p2.clone();
    p3.report_policy = Some(ReportPolicy::immediate(0.0, 0));
    assert_eq!(
        ep.process(&p3, good("p", 10.0, 2_000)),
        Some(UplinkClass::Urgent)
    );
    assert_eq!(ep.tracked_points(), 1);
    ep.prune(&HashSet::new());
    assert_eq!(ep.tracked_points(), 0);
}

#[test]
fn flush_all_outputs_pending_window_and_snapshot() {
    let ep = EdgeProcessor::new();
    let p = point_with("p", ReportPolicy::window_aggregate(60, AggFn::Sum, 0.0, 0));
    assert_eq!(ep.process(&p, good("p", 1.0, 1_000)), None);
    assert_eq!(ep.process(&p, good("p", 2.0, 2_000)), None);
    let emits = ep.flush_all(std::slice::from_ref(&p), 5_000);
    assert_eq!(emits.len(), 1);
    assert_eq!(emits[0].point.value, 3.0);

    let p2 = point_with("q", ReportPolicy::coalesced(0.0, 0));
    assert_eq!(ep.process(&p2, good("q", 7.0, 1_000)), None);
    let emits = ep.flush_all(std::slice::from_ref(&p2), 5_000);
    assert_eq!(emits.len(), 1);
    assert!(emits[0].promote_history);
}

#[test]
fn strategy_helpers_are_exhaustive() {
    assert!(ReportStrategy::FullDetail.is_periodic());
    assert!(ReportStrategy::LatestSnapshot.is_periodic());
    assert!(ReportStrategy::WindowAggregate.is_periodic());
    assert!(ReportStrategy::Immediate.is_on_change());
    assert!(ReportStrategy::Coalesced.is_on_change());
}
