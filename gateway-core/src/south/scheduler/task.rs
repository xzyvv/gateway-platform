//! 监督循环 + 内部动作枚举
//!
//! 从 scheduler/mod.rs 拆分：负责 task 的 panic 重启 + handle_results 的锁内决策枚举。

use std::panic;
use std::time::Duration;

use futures::FutureExt;
use tokio::sync::watch;

use crate::engine::model::DataPoint;
use crate::engine::model::Quality;

pub enum PointAction {
    Ok(DataPoint),
    Err {
        quality: Quality,
        last_good: Option<f64>,
        /// 上送用的质量原因：`<场景>:<稳定错误码>`（如 `collect_failed:TIMEOUT`）
        quality_reason: String,
        /// 原始错误文本，仅用于日志
        err_msg: String,
        point_id: String,
        consecutive_failures: u32,
        last_good_ts: i64,
        stale_count: u32,
    },
}

/// 单轮采集的协议预算上限，与 `Collector::batch_timeout_budget_for` 的钳制上界一致。
const MAX_ROUND_BUDGET: Duration = Duration::from_secs(60);
/// 心跳超时下限：短周期组保持原有灵敏度（30s 未心跳即视为卡死）。
const MIN_HEARTBEAT_TIMEOUT_MS: u64 = 30_000;

/// 计算调度心跳超时。
///
/// 两次 kick 之间的真实间隔 = 等待 `interval` + 执行本轮 `task_fn`
/// （协议层最多 `round_budget`）。原实现固定 30s：`interval >= 30s` 的组
/// （配置项无上限）或单轮预算达 60s 的慢协议组，必然在下一轮 kick 之前
/// 被误判 stale——污染 watchdog 指标，并在启用 self_heal 时反复触发
/// `RestartService`。
///
/// 超时取 `max(30s, 3×interval + round_budget)`：保留 3 个周期余量吸收
/// 调度抖动，同时把单轮协议预算计入；`interval_fn` 每轮重新求值，
/// 退避放大后超时也自动跟随。
pub(super) fn heartbeat_timeout(interval: Duration, round_budget: Duration) -> Duration {
    let budget_ms = round_budget.min(MAX_ROUND_BUDGET).as_millis() as u64;
    let ms = (interval.as_millis() as u64)
        .saturating_mul(3)
        .saturating_add(budget_ms)
        .max(MIN_HEARTBEAT_TIMEOUT_MS);
    Duration::from_millis(ms)
}

#[cfg_attr(feature = "tracing", tracing::instrument(skip(interval_fn, task_fn), fields(name = %name), level = "debug"))]
pub(super) async fn supervision_loop<Fut, G, IF>(
    name: String,
    mut shutdown: watch::Receiver<bool>,
    // 修复(审查#B1)：本组独立的停止信号。热重载需精确停掉「某一组」，
    // 全局 shutdown 无法区分，故此处额外监听本组信号；两者任一置 true（或
    // 发送端被 drop → changed() 返回 Err）即优雅退出。
    mut group_stop: watch::Receiver<bool>,
    // W2：单轮 `task_fn` 的协议预算（组级读超时），用于心跳超时计算。
    round_budget: Duration,
    mut interval_fn: IF,
    mut task_fn: G,
) where
    Fut: std::future::Future<Output = ()> + Send,
    // F-11：把本轮 interval 传给任务闭包，便于按真实周期判定「耗时超周期」，
    // 时序快照无需再重复推算间隔；闭包忽略入参即可保持旧行为。
    G: FnMut(Duration) -> Fut + Send + 'static,
    IF: FnMut() -> Duration + Send + 'static,
{
    // W2: 注册看门狗心跳。超时随「采集间隔 + 单轮协议预算」动态调整，
    // 不再固定 30s——长周期组与慢协议大组会在下一轮 kick 前被判 stale。
    let initial_interval =
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(&mut interval_fn)) {
            Ok(d) => d,
            Err(_) => Duration::from_secs(1),
        };
    let hb_name = format!("scheduler:{}", name);
    let heartbeat = crate::engine::monitor::heartbeat::get()
        .register(
            &hb_name,
            heartbeat_timeout(initial_interval, round_budget).as_millis() as u64,
        )
        .await;

    // 固定速率调度：next_tick 按 interval 递增，与任务耗时无关，避免长期漂移
    let mut next_tick = tokio::time::Instant::now();
    // Bug 74: panic 退避计数器——任务 panic 后指数退避重启，避免 bug 反复触发刷屏
    // Bug 110: 退避基数 5s，指数翻倍后实际由 match 分支钳制（避免长时间死循环）；
    // 计数器仅跟踪同次调度循环的 panic，进程重启时归零（普通 u64 局部变量）。
    let mut panic_backoff_secs: u64 = 5;
    let mut panic_count: u32 = 0;
    loop {
        // W2: 心跳，表示循环正常运行
        heartbeat.kick();
        // 读取当前间隔（可能因退避而放大）—— 包裹 catch_unwind 防止 interval_fn panic
        let interval =
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(&mut interval_fn)) {
                Ok(d) => d,
                Err(_) => {
                    tracing::error!("task {} interval_fn panicked, using default 1s", name);
                    Duration::from_secs(1)
                }
            };
        // W2: 间隔可能随退避/配置变化，每轮同步心跳超时，避免慢周期组误报 stale。
        heartbeat.set_timeout_ms(heartbeat_timeout(interval, round_budget).as_millis() as u64);
        // 推进到下一个 tick（固定速率：不随任务耗时漂移）
        next_tick += interval;
        let now = tokio::time::Instant::now();
        let sleep_dur = match next_tick.checked_duration_since(now) {
            Some(d) => d,
            None => {
                // 修复(审查#A3)：任务耗时超过 interval 时 next_tick 会被越抛越远，
                // 原 `unwrap_or(Duration::ZERO)` 让 sleep_dur 恒为 0 → 该组背靠背
                // 连续占用总线，同一总线上的其他组被饿死（现场表现为整条总线只有
                // 一个组在上报）。落后时丢弃已错过的 tick、把基准拉回当前时刻：
                // 固定速率 + 不追补，宁可少采一次也不突发补采。
                next_tick = now;
                Duration::ZERO
            }
        };
        tokio::select! {
            res = shutdown.changed() => {
                // Sender drop 或 set(true) → 退出
                if res.is_err() || *shutdown.borrow() {
                    tracing::info!("task {} shutting down", name);
                    return;
                }
                continue;
            }
            // 修复(审查#B1)：本组独立停止信号（热重载精确停组）
            res = group_stop.changed() => {
                if res.is_err() || *group_stop.borrow() {
                    tracing::info!("task {} stopping (group reload)", name);
                    return;
                }
                continue;
            }
            _ = tokio::time::sleep(sleep_dur) => {}
        }

        // 执行业务逻辑，捕获 panic
        let result = std::panic::AssertUnwindSafe(task_fn(interval))
            .catch_unwind()
            .await;

        match result {
            Ok(_) => {
                // Bug 74: 成功一次即重置 panic 计数器与退避，恢复正常调度节奏
                if panic_backoff_secs != 5 || panic_count != 0 {
                    panic_backoff_secs = 5;
                    panic_count = 0;
                }
            }
            Err(panic_info) => {
                let msg = if let Some(s) = panic_info.downcast_ref::<&str>() {
                    s.to_string()
                } else if let Some(s) = panic_info.downcast_ref::<String>() {
                    s.clone()
                } else {
                    "unknown panic".to_string()
                };
                // Bug D3: 原实现 panic 分支恒 sleep 5s，panic_backoff_secs/panic_count
                // 从未参与退避计算（panic_count 甚至从不自增），注释声称的指数退避
                // 实为死代码 → 任务反复 panic 时只会每 5s 重启并刷日志。
                // 现按 5s 起、每次 panic 翻倍（上限 300s），成功一次即复位。
                panic_count = panic_count.saturating_add(1);
                let backoff = panic_backoff_secs.min(300);
                tracing::error!(
                    "task {} panicked (#{}): {}, restarting in {}s",
                    name,
                    panic_count,
                    msg,
                    backoff
                );
                tokio::select! {
                    res = shutdown.changed() => {
                        if res.is_err() || *shutdown.borrow() { return; }
                    }
                    // 修复(审查#B1)：panic 退避等待期间同样响应本组停止信号
                    res = group_stop.changed() => {
                        if res.is_err() || *group_stop.borrow() { return; }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
                }
                panic_backoff_secs = panic_backoff_secs.saturating_mul(2).min(300);
            }
        }
    }
}
