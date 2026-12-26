//! 旧版上报配置（`deadband` / `on_change` / `aggregation` / `mqtt.report_mode`）
//! 到统一 `ReportPolicy` 的迁移（在 serde 反序列化前对 JSON Value 执行）。
//!
//! 迁移规则：
//! - 旧 `on_change=true` → 变化上报 `coalesced` + 旧 `deadband`；
//! - 旧 `aggregation` → 周期上报 `window_aggregate`（窗口/函数沿用，死区沿用）；
//! - 同时存在 `on_change=true` 与 `aggregation` → `window_aggregate` 胜出并告警；
//! - 旧 `mqtt.report_mode=snapshot`（或启用的 MQTT 北向目标 `send.reportMode=snapshot`）
//!   → 全局默认策略 `latest_snapshot`；未显式覆盖的点位继承它；
//! - 其余旧点位：`deadband > 0` 保留死区（full_detail + deadband；全局 snapshot 时为
//!   latest_snapshot + deadband），否则不写 `report_policy`（继承全局默认 full_detail）。
//!
//! 旧的 `deadband` / `on_change` / `aggregation` / `report_mode` 键在迁移后移除；
//! 北向目标 `send` 中已下线的 `ptChange/ptTrig/ptDead/ptFallback/reportMode`
//! 仅忽略并清理，不激活任何新行为。

use serde_json::{Map, Value};

use super::report_policy::{ReportPolicy, ReportStrategy, MAX_AGGREGATION_WINDOW_SECS};

fn take_f64(map: &mut Map<String, Value>, key: &str) -> Option<f64> {
    map.remove(key).and_then(|v| match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    })
}

fn take_bool(map: &mut Map<String, Value>, key: &str) -> Option<bool> {
    map.remove(key).and_then(|v| match v {
        Value::Bool(b) => Some(b),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => Some(true),
            "false" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    })
}

fn take_aggregation(map: &mut Map<String, Value>) -> Option<(u64, String)> {
    let agg = map.remove("aggregation")?;
    let obj = agg.as_object()?;
    let raw_window = obj.get("window").and_then(|v| match v {
        Value::Number(n) => n.as_u64().or_else(|| n.as_f64().map(|f| f.max(0.0) as u64)),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    });
    let window = raw_window.unwrap_or(60);
    let function = obj
        .get("function")
        .and_then(Value::as_str)
        .unwrap_or("last")
        .trim()
        .to_ascii_lowercase();
    Some((window, function))
}

fn sanitize_deadband(raw: f64, label: &str) -> f64 {
    if !raw.is_finite() || raw < 0.0 {
        tracing::warn!(
            "{} 旧 deadband={} 非法（必须为 >= 0 的有限数值），已按 0 迁移",
            label,
            raw
        );
        0.0
    } else {
        raw
    }
}

fn sanitize_window(window: u64, label: &str) -> u64 {
    if window == 0 {
        tracing::warn!(
            "{} 旧 aggregation.window=0（窗口永不闭合），已按 1s 迁移",
            label
        );
        1
    } else if window > MAX_AGGREGATION_WINDOW_SECS {
        tracing::warn!(
            "{} 旧 aggregation.window={} 超过上限 {}s，已按上限迁移",
            label,
            window,
            MAX_AGGREGATION_WINDOW_SECS
        );
        MAX_AGGREGATION_WINDOW_SECS
    } else {
        window
    }
}

fn build_policy(
    deadband: f64,
    on_change: bool,
    aggregation: Option<(u64, String)>,
    global_snapshot: bool,
    label: &str,
) -> Option<ReportPolicy> {
    if let Some((window, function)) = aggregation {
        if on_change {
            tracing::warn!(
                "{} 同时配置了 on_change 与 aggregation：按 window_aggregate 迁移（聚合优先）",
                label
            );
        }
        let window = sanitize_window(window, label);
        let function = match function.as_str() {
            "avg" => crate::engine::model::AggFn::Avg,
            "max" => crate::engine::model::AggFn::Max,
            "min" => crate::engine::model::AggFn::Min,
            "sum" => crate::engine::model::AggFn::Sum,
            _ => crate::engine::model::AggFn::Last,
        };
        return Some(ReportPolicy::window_aggregate(
            window, function, deadband, 0,
        ));
    }
    if on_change {
        return Some(ReportPolicy::coalesced(deadband, 0));
    }
    if deadband > 0.0 {
        return Some(if global_snapshot {
            ReportPolicy::latest_snapshot(deadband, 0)
        } else {
            ReportPolicy {
                strategy: ReportStrategy::FullDetail,
                deadband,
                ..ReportPolicy::default()
            }
        });
    }
    None
}

/// 迁移顶层配置 JSON 中的旧上报字段。
pub(crate) fn migrate_gateway_value(root: &mut Value) {
    let Some(root_obj) = root.as_object_mut() else {
        return;
    };

    // 1) 判定旧全局 snapshot 模式（mqtt.report_mode 或启用 MQTT 目标的 send.reportMode）
    let mqtt_snapshot = root_obj
        .get_mut("mqtt")
        .and_then(Value::as_object_mut)
        .map(|mqtt| {
            let snapshot = matches!(
                mqtt.get("report_mode").and_then(Value::as_str),
                Some("snapshot")
            );
            mqtt.remove("report_mode");
            snapshot
        })
        .unwrap_or(false);

    let mut target_snapshot = false;
    for key in ["north_targets", "north_presets"] {
        if let Some(list) = root_obj.get_mut(key).and_then(Value::as_array_mut) {
            for target in list.iter_mut() {
                let Some(obj) = target.as_object_mut() else {
                    continue;
                };
                let enabled = obj.get("on").and_then(Value::as_bool).unwrap_or(true);
                let proto = obj
                    .get("proto")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if let Some(send) = obj.get_mut("send").and_then(Value::as_object_mut) {
                    if key == "north_targets"
                        && enabled
                        && proto == "MQTT"
                        && matches!(
                            send.get("reportMode").and_then(Value::as_str),
                            Some("snapshot")
                        )
                    {
                        target_snapshot = true;
                    }
                    // 已下线字段：忽略并清理，不激活
                    for legacy in ["reportMode", "ptChange", "ptTrig", "ptDead", "ptFallback"] {
                        send.remove(legacy);
                    }
                }
            }
        }
    }
    let global_snapshot = mqtt_snapshot || target_snapshot;

    // 2) 全局默认策略：仅当配置尚未显式给出 reporting.default_policy 时写入
    let has_explicit_default = root_obj
        .get("reporting")
        .and_then(|r| r.get("default_policy"))
        .and_then(|p| p.get("strategy"))
        .is_some();
    if global_snapshot && !has_explicit_default {
        let reporting = root_obj
            .entry("reporting".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(obj) = reporting.as_object_mut() {
            obj.insert(
                "default_policy".to_string(),
                serde_json::json!({
                    "strategy": "latest_snapshot",
                    "deadband": 0.0,
                    "heartbeat_secs": 0
                }),
            );
        }
    }

    // 3) 逐点迁移
    if let Some(points) = root_obj.get_mut("points").and_then(Value::as_array_mut) {
        for (idx, point) in points.iter_mut().enumerate() {
            let Some(obj) = point.as_object_mut() else {
                continue;
            };
            let label = obj
                .get("id")
                .and_then(Value::as_str)
                .map(|s| format!("point '{s}'"))
                .unwrap_or_else(|| format!("points[{idx}]"));
            let raw_deadband = take_f64(obj, "deadband").unwrap_or(0.0);
            let on_change = take_bool(obj, "on_change").unwrap_or(false);
            let aggregation = take_aggregation(obj);
            // 已显式配置新策略（新版本配置）则跳过
            let already_new = obj
                .get("report_policy")
                .map(|v| !v.is_null())
                .unwrap_or(false);
            if already_new {
                continue;
            }
            let deadband = sanitize_deadband(raw_deadband, &label);
            if let Some(policy) =
                build_policy(deadband, on_change, aggregation, global_snapshot, &label)
            {
                if let Ok(v) = serde_json::to_value(policy) {
                    obj.insert("report_policy".to_string(), v);
                }
            }
        }
    }
}

/// 迁移模板 JSON 中的旧上报字段（`deadband` / `aggregation`）。
pub(crate) fn migrate_template_value(root: &mut Value) {
    let Some(points) = root
        .as_object_mut()
        .and_then(|o| o.get_mut("points"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for (idx, point) in points.iter_mut().enumerate() {
        let Some(obj) = point.as_object_mut() else {
            continue;
        };
        let label = obj
            .get("name")
            .and_then(Value::as_str)
            .map(|s| format!("template point '{s}'"))
            .unwrap_or_else(|| format!("template points[{idx}]"));
        let raw_deadband = take_f64(obj, "deadband");
        let on_change = take_bool(obj, "on_change").unwrap_or(false);
        let aggregation = take_aggregation(obj);
        let already_new = obj
            .get("report_policy")
            .map(|v| !v.is_null())
            .unwrap_or(false);
        if already_new {
            continue;
        }
        let deadband = sanitize_deadband(raw_deadband.unwrap_or(0.0), &label);
        if let Some(policy) = build_policy(deadband, on_change, aggregation, false, &label) {
            if let Ok(v) = serde_json::to_value(policy) {
                obj.insert("report_policy".to_string(), v);
            }
        }
    }
}
