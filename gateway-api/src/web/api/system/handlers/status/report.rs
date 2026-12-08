//! 健康聚合报告（GET /api/health/report）。
//!
//! 从 `status.rs` 拆出（C24 行数预算），行为不变。

use super::super::*;
use super::components::collect_components;
use crate::web::services::{
    capacity_pressure_rows, queue_health, QueueHealth, BACKLOG_WARN_ROWS, BACKPRESSURE_ROWS,
};
use gateway_core::engine::monitor::health::{
    DiskLevel, DISK_BLOCKING_THRESHOLD_PCT, DISK_CRITICAL_THRESHOLD_PCT, DISK_WARN_THRESHOLD_PCT,
};

/// 单总线健康汇总（problems 判定与响应体共用的中间结构）
pub(crate) struct BusHealth {
    pub bus: String,
    /// 总线标识（配置里的 `port_name`）：设备清单按 `fbus` 筛选用的就是这个值。
    ///
    /// 与 `bus`（展示名，填了 `tcp_addr` 时是对端地址）分开：problems 要给前端一个
    /// 能直接落到「该总线的设备清单」的标识，展示名在网络总线上对不上筛选键。
    pub port_name: String,
    pub protocol: String,
    /// 该总线上参与采集的设备数（= 有点位落在该总线上的设备）
    pub total_devices: usize,
    pub online_devices: usize,
    pub total_reads: u64,
    pub success: u64,
    pub success_rate: Option<f64>,
    pub avg_latency_ms: Option<f64>,
    /// 超时率（%）；窗口内无采集为 None
    pub timeout_rate: Option<f64>,
    /// 最近一次失败的错误码（窗口内无失败为 None）
    pub last_error_code: Option<String>,
    /// 重连次数（自进程启动以来累计）
    pub reconnect_count: u64,
}

/// `build_health_problems` 的输入（纯数据，便于单测）
pub(crate) struct HealthProblemInput<'a> {
    /// 是否注入了 MQTT 客户端（用于「MQTT 断开」判定）
    pub mqtt_configured: bool,
    pub mqtt_connected: bool,
    /// 是否存在会消费队列的北向消费者（用于队列等级判定）。
    ///
    /// 与 `mqtt_configured` 必须分开：内置模拟消费者没有 MQTT 客户端，
    /// 却同样会 dequeue → ack 队列，队列存量是「积压」而非「本地历史存量」。
    pub has_north_consumer: bool,
    pub queue_len: usize,
    /// 当前生效的队列表行数硬上限（配置项 `queue.max_rows`）。
    pub max_queue_rows: i64,
    pub ota_state: &'a str,
    pub buses: &'a [BusHealth],
    /// 磁盘水位档位（分级告警的唯一真源）。
    pub disk_level: DiskLevel,
    /// 最近一次检测到的磁盘剩余百分比（未检测过时为 None）。
    pub disk_free_pct: Option<f64>,
    /// 本进程生命周期内因容量上限被物理删除的行数（0 = 未发生）。
    ///
    /// 与 `queue_len` 是正交维度：队列长度回答「现在积压多少」，
    /// 本字段回答「已经删掉了多少」——后者不可恢复，必须单独报为问题。
    pub queue_evicted_rows: i64,
    /// 上述淘汰中未送达的行数。
    pub queue_evicted_undelivered_rows: i64,
    /// 死信表当前行数（已保留但未送达的批次）。
    pub dead_letter_rows: i64,
    /// 死信库是否可用（false = 无法确认是否存在未送达数据）。
    pub dead_letter_available: bool,
}

fn health_problem(level: &str, code: &str, message: String, hint: &str) -> serde_json::Value {
    serde_json::json!({
        "level": level,
        "code": code,
        "message": message,
        "hint": hint,
    })
}

/// 总线级问题：比通用条目多一个 `bus`（= 配置里的 `port_name`）。
///
/// 目的只有一个：让前端处置入口能直接落到「该总线的设备清单」，不必让现场在设备页
/// 再自己挑一次总线。取 `port_name` 而不是展示名（`bus`，填了 `tcp_addr` 时是对端地址），
/// 因为设备清单的筛选键 `fbus` 比的就是 `port_name`。
fn bus_health_problem(
    level: &str,
    code: &str,
    message: String,
    hint: &str,
    bus: &str,
) -> serde_json::Value {
    let mut problem = health_problem(level, code, message, hint);
    problem["bus"] = serde_json::Value::String(bus.to_string());
    problem
}

/// 从运行态推导"现场能直接照做"的问题清单。
///
/// 只收高信号项：每一条都对应一个真实可执行的处置动作（去查 broker / 去看线缆 /
/// 去等队列消化）。宁可少报，也不要把"成功率 99.8%"这种正常波动写成问题。
pub(crate) fn build_health_problems(input: &HealthProblemInput<'_>) -> Vec<serde_json::Value> {
    let mut problems = Vec::new();

    if input.mqtt_configured && !input.mqtt_connected {
        problems.push(health_problem(
            "critical",
            "MQTT_DISCONNECTED",
            "MQTT 未连接：采集到的数据无法上传".to_string(),
            "检查 broker 地址 / 端口 / 网络与凭据（系统设置 → 北向通道）",
        ));
    }

    // 容量淘汰：已经删掉的数据不可恢复，严重度高于是「积压」。
    //
    // 放在 queue_health 判定之前：等级告警是**边沿触发**，进入 CapacityPressure
    // 只报一次；而淘汰会持续发生，且队列长度可能在淘汰后又回落（上行恢复），
    // 此时 queue_health 已回到 Ok，但数据确实丢过。单机网关无异地副本，
    // 这条必须独立于等级判定存在。
    if input.queue_evicted_rows > 0 {
        problems.push(health_problem(
            "critical",
            "QUEUE_DATA_EVICTED",
            format!(
                "队列容量上限已淘汰 {} 行数据（其中 {} 行从未上传），这些数据**不可恢复**",
                input.queue_evicted_rows, input.queue_evicted_undelivered_rows
            ),
            "立即确认上行通道（MQTT/Webhook）是否长期不通；如需降低本地留存，请降低采集频率，并尽快通过 GET /api/history/export 做外部归档（历史保留固定 30 天，与 license 无关）",
        ));
    }

    // 死信：数据没送达，但**仍保留可重投** → warning（区别于上面不可恢复的 critical）。
    //
    // `available == false` 单独一条问题：此时「0 条」毫无意义，直接说"查不到"，
    // 否则现场会把查询失败当成"没有未送达数据"。
    if !input.dead_letter_available {
        problems.push(health_problem(
            "warning",
            "DEAD_LETTER_UNAVAILABLE",
            "死信库不可用：无法确认是否存在未送达数据".to_string(),
            "检查 outbox 数据库路径与磁盘状态；北向上报本身不受影响，但异常批次无法查询/重投",
        ));
    } else if input.dead_letter_rows > 0 {
        problems.push(health_problem(
            "warning",
            "DEAD_LETTER_PENDING",
            format!(
                "有 {} 条数据在死信队列中：Webhook 上报被对端永久拒绝或重试用尽，数据已保留但尚未送达",
                input.dead_letter_rows
            ),
            "确认 webhook 接收端地址/鉴权/白名单是否变更；修好后在「系统总览 › 设备端死信」逐条重投，或调用 POST /api/north/dead-letters/{id}/replay",
        ));
    }

    // P0-1：与 /health/ready、/api/watchdog/services 共用 queue_health 的唯一口径。
    // 有消费者时超背压阈值 = 上行故障；无消费者时只是本地历史存量（warning），
    // 而「逼近硬上限」与消费者无关，始终是 critical。
    //
    // 判定用 `has_north_consumer`（MQTT publish 循环 或 内置模拟消费者），
    // 不是 `mqtt_configured`：只有 MQTT 时两者等价，但模拟消费者没有 MQTT
    // 客户端，用后者会把「有消费者在消费」误判成「本地历史存量」。
    match queue_health(
        input.queue_len as i64,
        input.max_queue_rows,
        input.has_north_consumer,
    ) {
        QueueHealth::CapacityPressure => {
            problems.push(health_problem(
                "critical",
                "QUEUE_CAPACITY_PRESSURE",
                format!(
                    "队列表 {} 条，已逼近硬上限 {} 条：存储层开始淘汰最旧数据",
                    input.queue_len,
                    capacity_pressure_rows(input.max_queue_rows)
                ),
                "确认上行通道是否长期停滞；如属正常本地历史存量，请延长采集周期或归档后降低采集频率",
            ));
        }
        QueueHealth::Backpressure => {
            problems.push(health_problem(
                "critical",
                "QUEUE_BACKPRESSURE",
                format!(
                    "待上传队列积压 {} 条，已达背压阈值 {} 条",
                    input.queue_len, BACKPRESSURE_ROWS
                ),
                "上游通道长时间不可用：先确认 MQTT / Webhook 连通性，再观察队列是否继续增长",
            ));
        }
        QueueHealth::Backlog if input.has_north_consumer => {
            problems.push(health_problem(
                "warning",
                "QUEUE_BACKLOG",
                format!(
                    "待上传队列积压 {} 条（≥ {} 预警阈值）",
                    input.queue_len, BACKLOG_WARN_ROWS
                ),
                "数据仍在本地暂存；若持续增长说明上行带宽或对端处理能力不足",
            ));
        }
        QueueHealth::Backlog => {
            problems.push(health_problem(
                "warning",
                "QUEUE_LOCAL_HISTORY",
                format!(
                    "队列存量 {} 条（≥ {} 预警阈值）：当前无运行中的北向消费者",
                    input.queue_len, BACKLOG_WARN_ROWS
                ),
                "队列作为本地历史库按 30 天保留（与 license 无关），无需处置；逼近硬上限后会自动淘汰最旧数据",
            ));
        }
        QueueHealth::Ok => {}
    }

    for b in input.buses {
        if b.total_devices > 0 && b.online_devices == 0 {
            problems.push(bus_health_problem(
                "critical",
                "BUS_ALL_OFFLINE",
                format!("总线 {}：{} 台设备全部离线", b.bus, b.total_devices),
                "先查物理层（接线 / 供电 / 终端电阻），再看从站地址与波特率是否与现场一致",
                &b.port_name,
            ));
        } else if b.online_devices < b.total_devices {
            problems.push(bus_health_problem(
                "warning",
                "BUS_PARTIAL_OFFLINE",
                format!(
                    "总线 {}：{}/{} 台设备在线",
                    b.bus, b.online_devices, b.total_devices
                ),
                "按设备健康列表定位掉线设备，确认是单台从站故障还是总线干扰",
                &b.port_name,
            ));
        }

        // 采样量太小时成功率没有统计意义，不报
        if b.total_reads >= 20 {
            if let Some(rate) = b.success_rate {
                if rate < 50.0 {
                    problems.push(bus_health_problem(
                        "warning",
                        "BUS_LOW_SUCCESS_RATE",
                        format!(
                            "总线 {}：近 24h 成功率仅 {:.1}%（{} 次采集）",
                            b.bus, rate, b.total_reads
                        ),
                        "常见原因：超时过短、校验位/停止位不匹配、从站响应慢，可用协议工具逐帧核对",
                        &b.port_name,
                    ));
                }
            }
        }
    }

    // 磁盘水位分级（25% / 15% / 10%）。此前磁盘只有"已阻断"一档信号，
    // 现场看不到"还剩多少余量"，只能等写满后从丢点反推。这里把档位带进
    // problems：`warn` 起就是可处置的预警，`critical` 逼近阻断线。
    //
    // `blocking` 档不再重复报一条独立 problem——此时 `storage` 组件已经是
    // degraded，且队列侧已有"数据被丢弃"的可见后果，此处再报一条只会稀释
    // 现场对高危项的注意力。
    match input.disk_level {
        DiskLevel::Ok => {}
        DiskLevel::Warn => problems.push(health_problem(
            "warning",
            "DISK_SPACE_LOW",
            format!(
                "磁盘剩余空间 {:.1}%：低于 {}% 预警线",
                input.disk_free_pct.unwrap_or(0.0),
                DISK_WARN_THRESHOLD_PCT
            ),
            "尽快归档或清理历史数据，避免继续下降到阻断线后开始丢点",
        )),
        DiskLevel::Critical => problems.push(health_problem(
            "critical",
            "DISK_SPACE_CRITICAL",
            format!(
                "磁盘剩余空间 {:.1}%：低于 {}% 严重线，低于 {}% 后网关将拒绝入队",
                input.disk_free_pct.unwrap_or(0.0),
                DISK_CRITICAL_THRESHOLD_PCT,
                DISK_BLOCKING_THRESHOLD_PCT
            ),
            "立即清理磁盘（历史数据归档 / 删除过期文件），否则即将开始丢弃低优先级采集点",
        )),
        DiskLevel::Blocking => {}
    }

    if input.ota_state != "Idle" {
        problems.push(health_problem(
            "info",
            "OTA_IN_PROGRESS",
            format!("OTA 状态为 {}", input.ota_state),
            "升级期间部分点位可能暂停采集，等状态回到 Idle 后再做验收",
        ));
    }

    problems
}

/// GET /api/health/report：一屏看全网关健康
///
/// 与探针 `/health/live`、`/health/ready`（只回 ok / degraded）不同，本接口面向
/// 现场工程师：组件状态 + 设备/总线汇总 + 逐总线在线数与成功率 + 可直接照做的
/// `problems` 处置提示。前端不必再并发拉 5 个接口自己拼。
///
/// 数据全部来自既有运行时快照（scheduler / queue / scoped metrics / north），
/// 不额外采样、不落盘，开销与 `/api/status` 同量级。
pub(crate) async fn get_health_report(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    use std::collections::{HashMap, HashSet};

    let snap = collect_components(&state).await;
    let cfg = state.config.load_full();

    // 点位级运行态 → 设备级在线情况（模板展开点位也带 device_id）
    let point_rows = state.south.scheduler.device_status();
    let mut device_bus: HashMap<String, String> = HashMap::new();
    let mut device_online: HashSet<String> = HashSet::new();
    for row in &point_rows {
        let bus = row.bus.as_str();
        let dev = row.device_id.as_str();
        if bus.is_empty() || dev.is_empty() {
            continue;
        }
        device_bus
            .entry(dev.to_string())
            .or_insert_with(|| bus.to_string());
        if row.consecutive_failures == 0 {
            device_online.insert(dev.to_string());
        }
    }
    let mut per_bus: HashMap<String, (usize, usize)> = HashMap::new();
    for (dev, bus) in &device_bus {
        let counter = per_bus.entry(bus.clone()).or_insert((0, 0));
        counter.0 += 1;
        if device_online.contains(dev) {
            counter.1 += 1;
        }
    }

    // 近 24h 窗口：与 `/api/diagnostics/stats?period=day` 同口径
    let now = chrono::Utc::now().timestamp_millis();
    let bus_snapshot = state.platform.metrics.scoped.bus_snapshot(now - 86_400_000);

    let buses: Vec<BusHealth> = cfg
        .buses
        .iter()
        .map(|b| {
            let display = b
                .tcp_addr
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or(b.port_name.as_str())
                .to_string();
            let s = bus_snapshot.get(&b.port_name).copied().unwrap_or_default();
            let (total_devices, online_devices) =
                per_bus.get(&b.port_name).copied().unwrap_or((0, 0));
            BusHealth {
                bus: display,
                port_name: b.port_name.clone(),
                protocol: b.protocol.clone(),
                total_devices,
                online_devices,
                total_reads: s.total,
                success: s.success,
                success_rate: s.success_rate(),
                avg_latency_ms: s.avg_latency_ms(),
                timeout_rate: s.timeout_rate(),
                last_error_code: s.last_error_code.map(|c| c.code()),
                reconnect_count: s.reconnects,
            }
        })
        .collect();

    let problems = build_health_problems(&HealthProblemInput {
        mqtt_configured: snap.mqtt_configured,
        mqtt_connected: snap.mqtt_connected,
        has_north_consumer: snap.has_north_consumer,
        queue_len: snap.queue_len,
        max_queue_rows: snap.max_queue_rows,
        ota_state: &snap.ota_state,
        buses: &buses,
        disk_level: snap.disk_level,
        disk_free_pct: snap.disk_free_pct,
        queue_evicted_rows: snap.evicted_rows,
        queue_evicted_undelivered_rows: snap.evicted_undelivered_rows,
        dead_letter_rows: snap.dead_letter_rows,
        dead_letter_available: snap.dead_letter_available,
    });

    // 综合状态：critical > degraded > ok。组件非 ok 也算 degraded，
    // 保证和 /health/ready 的判定不会出现"探针说 degraded、报告说 ok"的分叉。
    let components_ok = snap.components.values().all(|v| *v == "ok");
    let has_critical = problems
        .iter()
        .any(|p| p["level"].as_str() == Some("critical"));
    let has_warning = problems
        .iter()
        .any(|p| p["level"].as_str() == Some("warning"));
    let status = if has_critical {
        "critical"
    } else if has_warning || !components_ok {
        "degraded"
    } else {
        "ok"
    };

    let total_reads: u64 = buses.iter().map(|b| b.total_reads).sum();
    let total_success: u64 = buses.iter().map(|b| b.success).sum();
    let success_rate = if total_reads == 0 {
        None
    } else {
        Some((total_success as f64 / total_reads as f64 * 1000.0).round() / 10.0)
    };

    let buses_json: Vec<serde_json::Value> = buses
        .iter()
        .map(|b| {
            serde_json::json!({
                "bus": b.bus,
                "protocol": b.protocol,
                "total_devices": b.total_devices,
                "online_devices": b.online_devices,
                "total_reads": b.total_reads,
                "success_rate": b.success_rate,
                "avg_latency_ms": b.avg_latency_ms,
                "timeout_rate": b.timeout_rate,
                "last_error_code": b.last_error_code,
                "reconnect_count": b.reconnect_count,
            })
        })
        .collect();

    Json(serde_json::json!({
        "generated_at_ms": now,
        "status": status,
        "components": snap.components,
        "summary": {
            // 配置里的设备总数 vs 真正参与采集的设备数分开给：
            // 设备配了点位却没上线时，前者会让人误以为"都离线了"
            "total_devices": cfg.devices.as_ref().map(|d| d.len()).unwrap_or(0),
            "collecting_devices": device_bus.len(),
            "online_devices": device_online.len(),
            "bus_count": cfg.buses.len(),
            "queue_len": snap.queue_len,
            // 容量淘汰：本进程生命周期内被物理删除的行数（不可恢复）。
            // 与 queue_len 是两个维度——queue_len 说「现在积压多少」，
            // 这两个说「已经丢了多少」，后者才是真正需要客户处置的信号。
            "queue_evicted_rows": snap.evicted_rows,
            "queue_evicted_undelivered_rows": snap.evicted_undelivered_rows,
            "queue_data_loss": snap.evicted_rows > 0,
            // 死信：数据已保留但未送达（可重投）。与上面不可恢复的淘汰分开给，
            // 前端据此区分「红了但能救」与「红了救不回来」。
            "dead_letter_rows": snap.dead_letter_rows,
            "dead_letter_available": snap.dead_letter_available,
            "total_reads": total_reads,
            "success_rate": success_rate,
            // 磁盘水位分级（ok / warn / critical / blocking）+ 实际余量。
            // 给出阈值让前端能自己渲染"还剩多少就告警"，不必在前端硬编码一份。
            "disk_level": snap.disk_level.as_str(),
            "disk_free_pct": snap.disk_free_pct,
            "disk_thresholds": {
                "warn": DISK_WARN_THRESHOLD_PCT,
                "critical": DISK_CRITICAL_THRESHOLD_PCT,
                "blocking": DISK_BLOCKING_THRESHOLD_PCT,
            },
        },
        "buses": buses_json,
        "problems": problems,
    }))
}
