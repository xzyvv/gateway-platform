//! 队列积压 / 容量淘汰告警联动后台任务。
//!
//! 从 `queue/mod.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;
use std::time::Duration;

use super::helpers::backlog_alarm_edge;
use super::{
    queue_health_with_total, DataQueue, NorthConsumerProbe, QueueHealth, BACKLOG_WARN_ROWS,
    BACKPRESSURE_ROWS,
};

/// P0-3：积压采样周期。
///
/// 30s 足够覆盖「网线被拔 → 运维收到告警」的时效要求，也避免秒级采样把
/// 采集抖动产生的瞬时峰值当成故障。
const BACKLOG_ALARM_INTERVAL: Duration = Duration::from_secs(30);

impl DataQueue {
    /// P0-3：启动「队列健康 → 告警」联动后台任务（**无论有没有北向消费者都启动**）。
    ///
    /// 旧实现有两个致命缺陷（对应测试报告 P0-3「14.9 万条积压零告警，告警链路
    /// 在直连场景整体失明」）：
    /// 1. `bootstrap` 只在 `mqtt.is_some()` 时才 spawn 本任务 → 网线直连调试
    ///    （未配 MQTT）时根本没有采样者，`today_alerts` 恒为 0；
    /// 2. 判定只看 `len >= 100_000`，把「有消费者时的上行故障」与「无消费者时
    ///    的正常本地历史存量」混为一谈（P0-1 的三套口径冲突）。
    ///
    /// 现改为调用 [`super::queue_health`]：等级从 Ok 升级即计数 + 发事件（Backlog 用
    /// warn，Backpressure / CapacityPressure 用 critical），回到 Ok 发 Info 恢复
    /// 事件；等级不变不重复告警，避免积压持续期间刷屏。
    ///
    /// `has_north_consumer`：运行期求值的「是否存在会 dequeue/ack 队列的北向
    /// 消费者」探针（见 [`NorthConsumerProbe`]）。每轮采样都重新求值，
    /// 因此运行期启停消费者（模拟消费者）后告警口径立即跟随变化。
    pub fn spawn_backlog_alarm_monitor(self: &Arc<Self>, has_north_consumer: NorthConsumerProbe) {
        // 与 enqueue 的投递模式判定共用同一探针：
        // 同一消费者状态在「是否待补传」与「积压告警」之间口径一致。
        self.set_north_consumer_probe(has_north_consumer.clone());
        let queue = self.clone();
        crate::engine::supervision::spawn_supervised("queue_backlog_alarm", move || {
            let queue = queue.clone();
            let has_north_consumer = has_north_consumer.clone();
            async move {
                let mut last = QueueHealth::Ok;
                // 淘汰累计值的观测基线。初始化为启动时的已淘汰行数：
                // 进程内计数重启归零，因此基线必然为 0，但仍用实际值而非硬编码，
                // 以便将来把计数持久化后本逻辑无需修改。
                let mut last_evicted = queue.evicted_stats().0.max(0);
                loop {
                    tokio::time::sleep(BACKLOG_ALARM_INTERVAL).await;
                    // ---- 优先判定「已发生的淘汰」 ----
                    //
                    // 健康等级告警是**边沿触发**（只在等级跃迁时发一次），而容量淘汰
                    // 是**持续发生**的：一旦进入 CapacityPressure，后续每一轮仍在删数据，
                    // 却因为这个 `backlog_alarm_edge` 不再产生任何新告警——现场表现为
                    // 「数据一直在丢，界面一直安静」。单机网关没有异地副本，这些行
                    // 删掉就永远没了，所以淘汰增量必须独立于等级判定单独观测。
                    let (evicted_total, evicted_undelivered) = queue.evicted_stats();
                    let evicted_total = evicted_total.max(0);
                    // 每轮现取：配置热更新后文案与判定要跟着走
                    let max_rows = queue.max_rows();
                    if evicted_total > last_evicted {
                        let delta = evicted_total - last_evicted;
                        last_evicted = evicted_total;
                        queue.metrics.lock().inc_queue_eviction_alarm_trigger();
                        tracing::error!(
                            "queue capacity eviction: {} rows deleted this round ({} undelivered total, {} evicted total), \
                             hard limit {} rows — data is permanently lost, check northbound connectivity or lower the collect interval",
                            delta,
                            evicted_undelivered.max(0),
                            evicted_total,
                            max_rows
                        );
                    }
                    let len = queue.len().await;
                    let total_rows = queue.total_len().await;
                    // 运行期求值：消费者可随时启停，判定必须每轮刷新
                    let has_consumer = has_north_consumer();
                    let now = queue_health_with_total(
                        len as i64,
                        total_rows as i64,
                        max_rows,
                        has_consumer,
                    );
                    let Some(now) = backlog_alarm_edge(last, now) else {
                        continue;
                    };
                    last = now;
                    if now == QueueHealth::Ok {
                        tracing::info!("queue health recovered: {} messages pending", len);
                        continue;
                    }
                    // 进入（或升级到）异常等级：计数 + 告警日志，无一例外。
                    queue.metrics.lock().inc_alarm_trigger();
                    // P3：原实现在此发布 Alert/QueueBackpressure 事件到 EventBus，
                    // 但该总线生产侧零订阅者，事件投递即被丢弃；实际生效的告警
                    // 渠道是 tracing::warn!（内容与原事件 message 完全一致），
                    // 外加 /health/ready 的 components.queue 与 watchdog 判定。
                    let message = match now {
                        QueueHealth::Backlog if has_consumer => format!(
                            "队列积压 {} 条（≥ {} 预警阈值），上行通道处理不足，请检查 MQTT 连接",
                            len, BACKLOG_WARN_ROWS
                        ),
                        QueueHealth::Backlog => format!(
                            "队列存量 {} 条（待投递 {} 条，≥ {} 预警阈值）：未配置北向消费者，队列作为本地历史库按配置的保留天数保存",
                            total_rows, len, BACKLOG_WARN_ROWS
                        ),
                        QueueHealth::Backpressure => format!(
                            "队列积压 {} 条，超过背压阈值 {} 条（北向通道不可达或处理不足）",
                            len, BACKPRESSURE_ROWS
                        ),
                        _ => format!(
                            "队列表 {} 条，已逼近硬上限 {} 条：存储层开始淘汰最旧数据，请检查上行或降低采集频率",
                            total_rows, max_rows
                        ),
                    };
                    tracing::warn!(
                        "queue health degraded: level={} len={} total={} has_consumer={} msg={}",
                        now.label(),
                        len,
                        total_rows,
                        has_consumer,
                        message
                    );
                }
            }
        });
    }
}
