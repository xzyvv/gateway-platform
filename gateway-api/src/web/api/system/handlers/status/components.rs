//! 组件健康快照采集（`/health/ready` 与 `/api/health/report` 共用）。
//!
//! 从 `status.rs` 拆出（C24 行数预算），行为不变。

use super::super::*;
use crate::web::services::queue_health;
use gateway_core::engine::monitor::health::DiskLevel;

/// 组件健康快照（`/health/ready` 与 `/api/health/report` 共用）
///
/// 抽出来的理由：两个接口都要"process / mqtt / queue / ota / storage"这套口径，
/// 分开各写一份必然在后续改动中分叉（一个改了阈值另一个没改）。
pub(crate) struct ComponentSnapshot {
    pub components: std::collections::BTreeMap<&'static str, &'static str>,
    pub queue_len: usize,
    /// 当前生效的队列表行数硬上限（配置项 `queue.max_rows`，运行期现取）。
    pub max_queue_rows: i64,
    pub ota_state: String,
    /// 是否注入了 MQTT 客户端（= 配置里启用了 MQTT）
    pub mqtt_configured: bool,
    pub mqtt_connected: bool,
    /// 是否存在会消费队列的北向消费者（MQTT publish 循环 或 内置模拟消费者）。
    ///
    /// 与 `mqtt_configured` 是**两个语义**：后者只回答「MQTT 通了吗」，
    /// 前者回答「队列里的数据有没有人会取走」——模拟消费者运行期启停，
    /// 但它同样会 dequeue → ack，队列存量因此是「积压」而非「本地历史存量」。
    pub has_north_consumer: bool,
    /// 磁盘水位档位（分级告警的唯一真源，见 `engine::monitor::health::DiskStatus`）。
    pub disk_level: DiskLevel,
    /// 最近一次检测到的磁盘剩余百分比（未检测过时为 None）。
    pub disk_free_pct: Option<f64>,
    /// 累计因队列容量上限被物理删除的行数（进程内累计，重启归零）。
    ///
    /// 单机网关无异地副本，被淘汰的行不可恢复。此前只打 debug 日志，
    /// 现场表现为「数据一直在丢，界面一直安静」；现作为健康快照的一部分
    /// 对外暴露，供 `/health/ready`、`/api/health/report` 与前端红标使用。
    pub evicted_rows: i64,
    /// 上述淘汰中未送达（delivered=0）的行数 —— 彻底的数据丢失。
    pub evicted_undelivered_rows: i64,
    /// 死信表当前行数（Webhook 上报被永久拒绝 / 重试用尽、已保留但未送达的批次）。
    ///
    /// 与 `evicted_rows` 的区别：淘汰是**已销毁**，死信是**仍保留、可重投**，
    /// 因此这里只报 warning，不报 critical；但绝不能不报 —— 静默积压等于换个
    /// 名字的静默丢数据。
    pub dead_letter_rows: i64,
    /// 死信库是否可用（outbox 库打不开时为 false）。
    ///
    /// 必须与 `dead_letter_rows == 0` 区分：不可用时行数无意义，
    /// 报「0 条」会让现场误判成「没有未送达数据」。
    pub dead_letter_available: bool,
}

pub(crate) async fn collect_components(state: &Arc<AppState>) -> ComponentSnapshot {
    use std::collections::BTreeMap;
    let mut components: BTreeMap<&'static str, &'static str> = BTreeMap::new();
    components.insert("process", "ok");

    // MQTT 状态：未注入 client 视为未配置 → ok（与历史 health_ready 口径一致）
    let mqtt = state.north.gateway.mqtt();
    let mqtt_configured = mqtt.is_some();
    let mqtt_connected = mqtt.map(|m| m.is_connected()).unwrap_or(false);
    components.insert(
        "mqtt",
        if mqtt_configured && !mqtt_connected {
            "down"
        } else {
            "ok"
        },
    );

    // 队列积压状态（P0-1：唯一口径 = gateway_core::queue::queue_health，经 services 门面）
    //
    // 队列同时充当本地历史库：只有北向消费者（MQTT publish 循环 / 内置模拟消费者）
    // 会在处理成功后 ack 标记 delivered，历史行再由 retention / 容量回收删除。
    // 没有任何消费者时长度只受历史保留天数（固定 30 天，与 license 无关）约束，
    // 增长属于历史的正常存量而非积压；但「逼近硬上限」与消费者无关，
    // 必须降级。
    // 旧实现在本文件里硬编码 `queue_len < 100_000`，与 watchdog.rs / 告警任务各写
    // 一套阈值，同一队列长度会同时得到 ok / critical / Restarting 三种互斥结论。
    //
    // `has_north_consumer` 取 `NorthRefs::has_north_consumer()`（唯一口径），
    // 不能用 `mqtt_configured` 代替：内置模拟消费者没有 MQTT 客户端，
    // 但它照样消费队列。
    let queue_len = state.south.queue.len().await;
    let has_north_consumer = state.north.has_north_consumer();
    // 行数上限是配置项，运行期现取：改配置后水位判定立即跟着走
    let max_queue_rows = state.config.config.load().max_queue_rows();
    let queue_health = queue_health(queue_len as i64, max_queue_rows, has_north_consumer);
    components.insert("queue", queue_health.label());

    // OTA 状态：PendingReboot 视为 degraded（切流会丢点）
    let ota_info = state.north.ota.status();
    let ota_state = format!("{:?}", ota_info.state);
    let ota_ok = ota_info.state == crate::web::traits::OtaStateView::Idle;
    components.insert("ota", if ota_ok { "ok" } else { "degraded" });

    // P9：存储组件（磁盘压力）。磁盘剩余空间低于阈值时网关会**阻断入队**、
    // 丢弃低优先级点——这是真实的生产影响，此前没有任何对外信号，现场只能
    // 从"点没上来"反推。前端健康横幅已有 `storage` 组件的期望（见
    // `gateway-web/src/composables/layout/useLayoutClock.spec.ts`），后端补齐。
    //
    // 语义：磁盘压力 → "degraded"（可服务但不健康）；正常 → "ok"。
    //
    // **分级只在 `blocking` 档才把 storage 标为 degraded**：`warn` / `critical`
    // 两档磁盘仍能正常写入，若此时让 `/health/ready` 返回 503，会让 k8s /
    // 进程守护在"磁盘还没满"时重启网关——重启不会腾出空间，反而丢数据。
    // 分级信息通过 `disk_level` / `problems` 传达，不劫持就绪语义。
    let disk_status = state.north.gateway.disk_status();
    let disk_level = disk_status.level();
    let disk_free_pct = disk_status.free_pct();
    components.insert(
        "storage",
        if disk_status.is_pressure() || disk_level == DiskLevel::Blocking {
            "degraded"
        } else {
            "ok"
        },
    );

    // 容量淘汰：真的删了数据就必须让用户看见。
    //
    // 注意**不能**把它塞进 `components`：`all_ok` 由 components 全 ok 判定，
    // 而淘汰是「本进程生命周期内曾经发生」的事实，一旦发生过就永远为真，
    // 会让 `/health/ready` 永久停在 degraded —— systemd / 探针会把一个
    // 历史事件误判为当前不健康，进而反复重启。因此只作为独立字段暴露，
    // 由前端红标与告警规则消费，不参与就绪判定。
    let (evicted_rows, evicted_undelivered_rows) = state.south.queue.evicted_stats();

    // 死信：查询失败不代表 0 条，用 available 区分「没有」与「查不到」。
    let dead_letter = &state.north.dead_letter;
    let dead_letter_available = dead_letter.available();
    let dead_letter_rows = if dead_letter_available {
        dead_letter.count(None).await.unwrap_or(0).max(0)
    } else {
        0
    };

    ComponentSnapshot {
        components,
        queue_len,
        max_queue_rows,
        ota_state,
        mqtt_configured,
        mqtt_connected,
        has_north_consumer,
        disk_level,
        disk_free_pct,
        evicted_rows: evicted_rows.max(0),
        evicted_undelivered_rows: evicted_undelivered_rows.max(0),
        dead_letter_rows,
        dead_letter_available,
    }
}
