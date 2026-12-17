//! 系统 API 处理函数（从 system.rs 拆分）
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：探活 / 就绪、运行总览状态、Prometheus 指标
//! - `components`：组件健康快照采集（`/health/ready` 与 `/api/health/report` 共用）
//! - `north`：北向统一状态 / 磁盘健康历史
//! - `report`：健康聚合报告与问题清单推导（`/api/health/report`）
use super::*;
use crate::web::services::{capacity_pressure_rows, BACKLOG_WARN_ROWS, BACKPRESSURE_ROWS};
use gateway_core::engine::monitor::host;
use std::sync::atomic::Ordering;

mod components;
mod north;
mod report;

pub(crate) use components::collect_components;
pub(crate) use north::{disk_health_history, north_status};
pub(crate) use report::get_health_report;

// 以下仅测试模块经 `use super::*` 消费，lib 构建中无直接使用方。
#[allow(unused_imports)]
pub(crate) use components::ComponentSnapshot;
#[allow(unused_imports)]
pub(crate) use gateway_core::engine::monitor::health::DiskLevel;
#[allow(unused_imports)]
pub(crate) use report::{build_health_problems, BusHealth, HealthProblemInput};

pub(crate) async fn health_live() -> impl IntoResponse {
    // 局域网自动发现场景：浏览器从任意 origin 访问 /health/live。
    // 不能受 web.cors_origins 配置限制。健康检查本身不携带凭据。
    // 显式放行 CORS，body 仍照常返回。
    (
        StatusCode::OK,
        [(axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")],
        Json(serde_json::json!({
            "status": "ok",
            "service": "gateway-platform",
            "discoverable": true,
        })),
    )
}

pub(crate) async fn health_ready(state: State<Arc<AppState>>) -> impl IntoResponse {
    let snap = collect_components(&state).await;

    // 综合状态：所有核心组件 ok 即 ready
    let all_ok = snap.components.values().all(|v| *v == "ok");
    let status = if all_ok { "ok" } else { "degraded" };
    let code = if all_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };

    let resp = serde_json::json!({
        "status": status,
        "components": snap.components,
        "queue_len": snap.queue_len,
    });
    (code, Json(resp))
}

/// CPU 使用率（%）：跨平台采集，首次无基线时短暂等待后复采。
///
/// P2-2：原实现在本文件里单读 `/proc/stat`，Windows 上文件不存在 → 恒返回 0，
/// 而 `/api/diagnostics/gateway` 走的是 `gateway_core::engine::monitor::host` 的
/// 跨平台实现（Windows 用 `GetSystemTimes`）。两套实现并存导致同机两个页面
/// 显示完全不同的 CPU 数字。现统一复用 host 模块，只保留此处对「首次采样无基线」
/// 的补偿（与 gateway_diag 同一策略）。
async fn cpu_usage_pct() -> f32 {
    let mut usage = host::cpu_usage_pct_now();
    for _ in 0..3 {
        if usage.is_some() {
            break;
        }
        // Windows 系统计数器约 15ms 才推进一次，无增量时短暂等待后复采
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        usage = host::cpu_usage_pct_now();
    }
    usage.unwrap_or(0.0) as f32
}

/// 内存使用率（%）：跨平台采集（Linux `/proc/meminfo`，Windows `GlobalMemoryStatusEx`）。
/// 读不到时返回 0（`RunStatus.mem_usage` 为非可空字段，前端按数字展示）。
fn mem_usage_pct() -> f32 {
    host::mem_usage_pct_now().unwrap_or(0.0) as f32
}

/// P0-7：点位运行态行 → 设备聚合键。
///
/// 模板展开点位带 `device_id`，按设备聚合；旧式纯 `cfg.points` 配置的
/// `device_id` 为空，按**总线**聚合成一台「未绑定设备 · `<bus>`」
/// (`unbound:{bus}`)——与前端工作台把同总线直配点位合并为一个
/// `__unbound__<bus>` 伪设备的口径一致（此前退化为一一点位 `point:{point_id}`，
/// 会把同总线 2 个直配点算成 2 台设备，导致概览 `0/2台` 与工作台 `0/1` 不一致）。
/// `/api/status` 与 `/api/health/report` 必须共用本函数，否则两者设备数会分叉。
pub(super) fn device_key(row: &DeviceStatus) -> String {
    if row.device_id.is_empty() {
        let bus = if row.bus.is_empty() {
            "unknown"
        } else {
            row.bus.as_str()
        };
        format!("unbound:{}", bus)
    } else {
        row.device_id.clone()
    }
}

/// 从点位运行态行汇总「设备总数 / 在线设备数」。
///
/// `device_status()` 每行是**一个点位**的运行态（模板展开点位也在此列），
/// 直接 `count()` 会把「1 台设备 4 个点位」算成「4 台在线设备」。
/// 在线设备 = 名下任一点位最近一次采集成功的设备数（与 /api/health/report 同口径）；
/// 未绑定设备的直配点位按总线聚合成一台（见 [`device_key`]）。
fn summarize_devices(rows: &[DeviceStatus]) -> (usize, usize) {
    use std::collections::HashSet;
    let mut all: HashSet<String> = HashSet::new();
    let mut online: HashSet<String> = HashSet::new();
    for row in rows {
        let key = device_key(row);
        all.insert(key.clone());
        if row.consecutive_failures == 0 {
            online.insert(key);
        }
    }
    (all.len(), online.len())
}

pub(crate) async fn get_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let queue_len = state.south.queue.len().await;
    // 点位运行态行：既用于设备在线汇总，也用于点位总数（见 summarize_devices 注释）
    let device_rows = state.south.scheduler.device_status();
    let (runtime_devices, online) = summarize_devices(&device_rows);

    // 汇总字段：避免前端 N+1 拉取（之前前端 listDevices+status+health+metrics 五次轮询）
    // 字段来源：cfg.buses / cfg.points / cfg.devices —— 启动期模板展开后的实际规模。
    // 注意：模板化配置下点位由设备模板展开生成，并不存在于 cfg.points，
    // 因此点位总数取「配置点位数」与「调度器实际展开点位数」的较大值。
    let cfg = state.config.load_full();
    let total_devices = cfg
        .devices
        .as_ref()
        .map(|d| d.len())
        .unwrap_or(0)
        .max(runtime_devices);
    let total_points = cfg.points.len().max(device_rows.len());
    let bus_count = cfg.buses.len();

    // 当日告警 / 当日采集：来自 Metrics 的当日滚动计数器（UTC 跨日自动清零）。
    // 展示「今日」而非累计值（网关可能已运行数周，累计值对用户无意义）。
    // 读前先滚动一次，避免跨日后首条采集告警尚未到达时读到昨日末值。
    let metrics = &state.platform.metrics;
    metrics.roll_day_if_needed();
    let today_alerts = metrics
        .daily_alerts
        .load(Ordering::Relaxed)
        .min(u32::MAX as u64) as u32;
    let collect_today = metrics
        .daily_collect
        .load(Ordering::Relaxed)
        .min(u32::MAX as u64) as u32;

    Json(RunStatus {
        online_devices: online,
        total_devices,
        total_points,
        bus_count,
        queue_length: queue_len,
        // BUG-L：阈值与 backend 判定（queue_health）同源下发，前端不再另写一套
        queue_thresholds: Some(crate::web::types::QueueThresholds {
            warning: BACKLOG_WARN_ROWS,
            error: BACKPRESSURE_ROWS,
            // DD-51：真实淘汰线 = max_rows 的 90%（与存储层删除口径同源），
            // 不是背压阈值 100000。
            evict: capacity_pressure_rows(state.config.config.load().max_queue_rows()),
        }),
        cpu_usage: cpu_usage_pct().await,
        mem_usage: mem_usage_pct(),
        today_alerts,
        collect_today,
        // 点位粒度（P3-3）：每行是一个点位而非一台设备，字段名如实表达粒度
        point_rows: device_rows,
    })
}

pub(crate) async fn get_metrics(
    axum::extract::State(state): axum::extract::State<MetricsApiState>,
) -> impl IntoResponse {
    let mut body = state.metrics.prometheus_export();
    // 北向第 5 层：积压批数/点数、背压与累计投递。抓取时读原子量，无采样任务。
    if let Some(tx) = state.north_feed.as_ref() {
        body.push_str(&tx.stats().prometheus_lines());
    }
    // 各 connector 的 publish_batch 耗时/错误/活跃阻塞，以及 Webhook outbox 细粒度指标。
    body.push_str(&state.north_dispatcher.prometheus_lines());
    // 广播 Lagged 丢批：按消费端打标签。此前该计数只存在于内部与节流日志里，
    // 指标端点看不到「哪个下游在掉队」（north-status 只是 JSON 且仅覆盖北向）。
    body.push_str(&state.realtime_bus.lagged_counts().prometheus_lines());
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        body,
    )
}

#[cfg(test)]
mod tests;
