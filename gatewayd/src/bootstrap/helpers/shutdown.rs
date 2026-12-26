//! 优雅停机辅助函数（从 assemble.rs 拆出）
//!
//! 提供 `graceful_shutdown`：按序停 scheduler -> pipeline -> 北向 fan-out
//! -> health monitors -> drain queue -> mqtt。
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tracing::info;

use gateway_core::engine::metrics::Metrics;
use gateway_core::north::mqtt::MqttClient;
use gateway_core::north::NorthDispatcher;
use gateway_core::queue::DataQueue;
use gateway_core::south::scheduler::Scheduler;

/// r64-SD1：北向 run 循环退出的等待上限。
///
/// webhook 的 `run` 循环在收到 `stop()` 后需等到下一次 `interval.tick()`
/// 才能检查 `stopping` 并 break（select 的丢失唤醒窗口），其间若 interval_ms
/// 较大（默认 1s）退出会稍有延迟，5s 覆盖默认间隔并留足余量；超时仅告警不
/// abort（abort 可能撕裂进行中的 SQLite 写），停机序继续推进。
const RUN_EXIT_TIMEOUT: Duration = Duration::from_secs(5);

/// ROI-16：Web/API 停机的等待上限（与北向 run 循环的 5s 分开）。
///
/// Web 走 `with_graceful_shutdown`，要等**在飞请求**自然结束：一次配置保存就可能
/// 包含 MQTT 重连（prepare 阶段最长 10s）+ 落盘，长窗口历史查询也远超 5s。
/// 沿用 `RUN_EXIT_TIMEOUT` 会在请求中途放弃，随后 `scheduler.stop()` /
/// `pipeline.shutdown()` / `queue.drain_and_wait()` 与仍在收尾的请求并发——
/// 正是 r74-SD1 把 Web 放到停机序第一步要避免的形态。
/// 30s 仍在 80s 总宽限内（systemd `TimeoutStopSec=90s` 留有余量）。
const WEB_EXIT_TIMEOUT: Duration = Duration::from_secs(30);

/// S04: 优雅停机总宽限（外层硬上限，留 10s 给 systemd TimeoutStopSec=90s）。
const TOTAL_DEADLINE: Duration = Duration::from_secs(80);

/// 内层自设截止时间：比外层总宽限早 1s，保证收尾阶段不会被外层 timeout 直接 drop。
const INNER_DEADLINE: Duration = Duration::from_secs(79);

/// 收尾阶段（fallback 刷盘 / queue drain / 北向通道 / MQTT）必须保住的预算：
/// drain 30s + 北向通道 5s + MQTT 5s = 40s。
const TAIL_RESERVE: Duration = Duration::from_secs(40);

/// 前置阶段里不可压缩的固定上限之和：scheduler 3s + pipeline 5s + dispatcher 5s = 13s。
const PRE_TAIL_FIXED: Duration = Duration::from_secs(13);

/// 弹性前置阶段（web / self-heal）共享的预算：79 - 40 - 13 = 26s。
/// 两个阶段共用同一条绝对截止时刻，避免任一阶段超支把收尾阶段挤出 80s 总预算。
const PRE_TAIL_SHARED: Duration = Duration::from_secs(26);

/// queue drain 单步上限。
const DRAIN_TIMEOUT: Duration = Duration::from_secs(30);

/// MQTT 停机等待上限。
const MQTT_EXIT_TIMEOUT: Duration = Duration::from_secs(5);

/// 编译期口径自检：共享预算 + 固定上限 + 收尾预留 = 79s 内层预算。
const _: () = assert!(
    PRE_TAIL_SHARED.as_secs() + PRE_TAIL_FIXED.as_secs() + TAIL_RESERVE.as_secs()
        == INNER_DEADLINE.as_secs()
);

/// 距指定截止时刻的剩余预算（已过期返回 0）。
fn remaining_until(deadline: tokio::time::Instant) -> Duration {
    deadline.saturating_duration_since(tokio::time::Instant::now())
}

/// r68-SD1：统一"await 后台任务 JoinHandle + 三态日志"模板。
///
/// r64/r66 累计在 graceful_shutdown 中写了 4 处相同的 `match tokio::time::timeout(...).await`
/// （webhook_run / north_dispatcher_run / self_heal.handle 等），分支结构与日志
/// 措辞高度雷同。抽到一处便于：
/// 1. 未来新增北向通道或后台 task 时直接复用，不必再抄一份 9 行 match。
/// 2. 三态日志（正常 / panic / 超时）口径统一——之前 webhook 写「run loop exited」、
///    north dispatcher 写「manager exited」、self_heal
///    写「stopped」，运维查日志要按 component 名字匹配，行为一致后归一为
///    「`<component> exited cleanly / join error / still running」。
///
/// 调用方负责先发「信号」（如 `wh.stop()` / `north_dispatcher.shutdown_token().shutdown()`），
/// ——本 helper 只等 JoinHandle，不发信号。两步分离更明确：哪些任务需要先停，
/// 哪些只需等（spawn_supervised 内部已注入 panic 处理），调用处一目了然。
///
/// 超时不 abort（统一约定，参考 RUN_EXIT_TIMEOUT 注释）——abort 可能造成
/// in-flight SQLite 写或 mpsc channel 收发中途撕裂，导致数据丢失。
pub(crate) async fn await_join_with_log(
    component: &str,
    handle: tokio::task::JoinHandle<()>,
    timeout: Duration,
) {
    match tokio::time::timeout(timeout, handle).await {
        Ok(Ok(())) => tracing::info!("graceful_shutdown: {} exited cleanly", component),
        Ok(Err(e)) => tracing::warn!(
            "graceful_shutdown: {} join error (panicked?): {}",
            component,
            e
        ),
        Err(_) => tracing::warn!(
            "graceful_shutdown: {} still running after {:?}, continuing",
            component,
            timeout
        ),
    }
}

/// 北向通道统一的停机信号抽象（P3）。
///
/// 各北向客户端都提供 `async fn stop(&self)`，但类型互不相同（webhook /
/// HA / 报警）。用本 trait 擦除类型后，停机序不再为每个通道手写一段
/// 「stop + await + 三态日志」。新增北向通道时只需：
/// 1. 启动处构造一个 [`NorthChannel`] 并 push 进通道表；
/// 2. 若该客户端尚无 `stop()`，在下方补一个 3 行 impl。
pub(crate) trait ChannelStopSignal: Send + Sync {
    fn signal_stop(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

impl ChannelStopSignal for gateway_core::north::webhook::WebhookClient {
    fn signal_stop(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(self.stop())
    }
}

impl ChannelStopSignal for gateway_core::engine::alarm::AlarmEngine {
    fn signal_stop(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(self.stop())
    }
}

/// 北向通道的统一停机描述符（P3）：停机信号 + run 句柄 + 等待上限。
///
/// stop 与 await 分离的语义与旧实现一致：先让 run 循环看到 stopping 标志
/// （下一轮迭代 break），再 await 其真正退出；超时仅告警、不 abort。
pub(crate) struct NorthChannel {
    /// 日志/诊断用通道名（如 "webhook" / "HA" / "alarm engine"）。
    name: &'static str,
    /// 停机信号；None 表示该通道无需信号（当前无此场景，保留扩展位）。
    signal: Option<Arc<dyn ChannelStopSignal>>,
    /// run 循环 JoinHandle；信号发出后 await 其真正退出。
    run: Option<tokio::task::JoinHandle<()>>,
    /// await run 的等待上限（统一 RUN_EXIT_TIMEOUT）。
    timeout: Duration,
}

impl NorthChannel {
    /// 由「客户端 + run 句柄」构造通道；客户端为 None（该通道未启用）时返回 None。
    ///
    /// 返回 `Option<Self>` 以便调用处直接用 `extend()` 收集：未启用的通道
    /// 自然不进入停机序，无需再写 `if let Some`。
    pub(crate) fn new<T>(
        name: &'static str,
        client: Option<Arc<T>>,
        run: Option<tokio::task::JoinHandle<()>>,
    ) -> Option<Self>
    where
        T: ChannelStopSignal + 'static,
    {
        client.map(|c| Self {
            name,
            signal: Some(c as Arc<dyn ChannelStopSignal>),
            run,
            timeout: RUN_EXIT_TIMEOUT,
        })
    }

    /// 停机：先发信号，再 await run 退出。
    pub(crate) async fn shutdown(self) {
        if let Some(sig) = self.signal {
            sig.signal_stop().await;
            tracing::info!("graceful_shutdown: {} stop signalled", self.name);
        }
        if let Some(h) = self.run {
            await_join_with_log(&format!("{} run loop", self.name), h, self.timeout).await;
        }
    }
}

/// 自愈执行器的停机信号与句柄（仅 `[self_heal]` opt-in 启用时 Some）。
///
/// 停机时先 `cancel` 再 `await` 句柄：确保在飞的自愈动作（如配置重载 / 串口重建）
/// 完成后才继续拆解运行时，避免动作被打断造成半写，也避免停机途中被自愈动作抢跑。
pub(crate) struct SelfHealShutdown {
    pub(crate) cancel: tokio_util::sync::CancellationToken,
    pub(crate) handle: tokio::task::JoinHandle<()>,
}

/// `graceful_shutdown` 的输入集合：bootstrap 装配点唯一。
/// 用结构体承载以避免超长参数列表（clippy::too_many_arguments）。
pub(crate) struct ShutdownInputs {
    pub(crate) scheduler: Arc<Scheduler>,
    pub(crate) pipeline: Arc<gateway_core::pipeline::ProcessingPipeline>,
    pub(crate) north_dispatcher: Arc<NorthDispatcher>,
    pub(crate) mqtt: Option<Arc<MqttClient>>,
    pub(crate) queue: Arc<DataQueue>,
    /// NTP 同步管理器：停机时先停止其后台校时任务，避免在 SQLite drain / 资源
    /// 拆解窗口内调整系统时钟。
    pub(crate) ntp: Arc<gateway_core::platform::NtpManager>,
    pub(crate) health_handles: Vec<tokio::task::JoinHandle<()>>,
    /// 自愈执行器停机句柄（默认关闭时为 None）。
    pub(crate) self_heal: Option<SelfHealShutdown>,
    /// r66-SD1：NorthDispatcher run 循环 JoinHandle。
    /// `shutdown_token().shutdown()` 之后 await 其真正退出。
    pub(crate) north_dispatcher_run: Option<tokio::task::JoinHandle<()>>,
    /// P3：北向 run 循环通道表（HA / 报警）。
    ///
    /// 每项自带「停机信号 + run 句柄 + 等待上限」，停机序按表顺序统一执行；
    /// 新增北向通道只需在启动处 push 一项，无需再改本结构体与停机分支。
    pub(crate) north_channels: Vec<NorthChannel>,
    /// N14：Webhook 运行通道管理器（热重载会替换客户端/run，停机时取其当前句柄）。
    pub(crate) webhook_runtime: Option<Arc<gateway_core::north::webhook::WebhookRuntime>>,
    /// r74-SD1：Web 优雅停机信号（step 13a 为 Some），停机序最前触发。
    pub(crate) web_shutdown: Option<gateway_api::web::ShutdownSignal>,
    /// r74-SD1：Web run 循环 JoinHandle，触发停机信号后 await。
    pub(crate) web_run: Option<tokio::task::JoinHandle<()>>,
    /// S04: 注入 metrics 用于上报 `shutdown_forced_total`（总宽限超时计数）
    pub(crate) metrics: Arc<Metrics>,
}

/// 看门狗解除守卫：Drop 时解除硬件看门狗的 armed 状态。
///
/// r15-SD3 (fix): 原实现在 `graceful_shutdown_inner` **最后一行**调用
/// `stop_platform_watchdog()` 解除 `/dev/watchdog` 的 armed 状态。该函数被
/// 外层 `tokio::time::timeout(80s)` 包裹——一旦总宽限命中（某子阶段卡死），
/// inner future 被 drop，**最后一行永不执行** → `/dev/watchdog` 保持 armed。
/// 现场表现：设备优雅停机后被 systemd 拉起，硬件看门狗仍在计时，无人喂狗
/// → 整机被误复位，表现为「重启后莫名其妙又重启一次」，且日志里没有任何线索。
///
/// 守卫放在**外层** `graceful_shutdown`，其 Drop 在以下三种情况都会执行：
/// - inner 正常返回
/// - 外层 timeout 命中（inner future 被 drop）
/// - inner panic（栈展开）
///
/// `stop_platform_watchdog()` 本身幂等（fd 被 take 后二次调用是 no-op）。
struct WatchdogDisarmGuard;

impl Drop for WatchdogDisarmGuard {
    fn drop(&mut self) {
        gateway_core::platform::hardware_watchdog::stop_platform_watchdog();
    }
}

/// 优雅停机：先停采集 -> drain queue -> 停 MQTT -> 释放资源。
///
/// #10: 完整停机序列——stop scheduler -> drain pipeline -> stop 北向 fan-out
///        -> stop ntp/health -> drain queue -> stop mqtt -> 关闭资源
/// S04: 优雅停机总宽限（默认 80s，留 10s 给 systemd TimeoutStopSec=90s 余量）。
///
/// 整体 wrap `tokio::time::timeout`——任一子阶段（self-heal / scheduler / pipeline /
/// fan-out / health / queue drain / mqtt）累计超过 80s，
/// 立即放弃剩余步骤，+1 `shutdown_forced_total`，避免 systemd SIGKILL 造成 SQLite 写不
/// 完整 / MQTT 通道残留未发布消息。各子阶段的 inner timeout（3s/5s/30s/35s）保留——
/// 它们是单步硬上限，总宽限是"所有步骤累计软上限"，互不冲突。
async fn graceful_shutdown_inner(inputs: ShutdownInputs) {
    let ShutdownInputs {
        scheduler,
        pipeline,
        north_dispatcher,
        mqtt,
        queue,
        ntp,
        health_handles,
        self_heal,
        // r66-SD1：NorthDispatcher run 循环 JoinHandle，shutdown_token() 之后 await。
        north_dispatcher_run,
        // P3：北向 run 循环通道表，queue drain 之后按表顺序统一 stop + await。
        north_channels,
        webhook_runtime,
        // r74-SD1：Web 停机信号 + run 句柄，停机序最前触发。
        web_shutdown,
        web_run,
        // S04: metrics 由外层 graceful_shutdown 包装函数的 timeout 命中时累加；
        // inner 不使用，仅保留字段引用计数。
        metrics: _,
    } = inputs;

    // 停机预算统一由内层绝对截止时刻约束：前置弹性阶段（web / self-heal）共享
    // PRE_TAIL_SHARED，保证后续 fallback 刷盘 / queue drain / 北向通道 / MQTT
    // 始终留有 TAIL_RESERVE 预算，不会被前置阶段耗尽后被外层 80s timeout drop。
    let shutdown_started = tokio::time::Instant::now();
    let inner_deadline = shutdown_started + INNER_DEADLINE;
    let pre_tail_deadline = shutdown_started + PRE_TAIL_SHARED;

    // r74-SD1：Web/API 优雅停机——**停机序第一步**。
    //
    // 为什么最前：旧实现 web_server 的 `spawn_supervised` 句柄被丢弃且无关闭原语，
    // 整个停机窗口（最多 80s）内 HTTP 仍接受写请求，与后续的 scheduler.stop、
    // `queue.drain_and_wait()`、mqtt 退出并发——可能出现
    // 「drain 期间下发新配置 / 控制指令打到正在退出的子系统」。
    // 先触发 with_graceful_shutdown（停止接受新连接，等待在飞请求结束），
    // 再 await run 句柄，确保控制面在采集/北向拆解之前已静默。
    if let Some(sig) = web_shutdown {
        sig.shutdown().await;
        tracing::info!("graceful_shutdown: web server graceful shutdown signalled");
    }
    if let Some(h) = web_run {
        let budget = WEB_EXIT_TIMEOUT.min(remaining_until(pre_tail_deadline));
        await_join_with_log("web server", h, budget).await;
    }

    // 自愈执行器优先停机：先 cancel 再 await，确保在飞动作完成后再拆解运行时。
    // r68-SD1：统一 await_join_with_log，35s 仍保留——自愈动作如配置重载可能
    // 涉及大量 IO，比北向 run 循环长）。
    if let Some(sh) = self_heal {
        sh.cancel.cancel();
        let budget = Duration::from_secs(35).min(remaining_until(pre_tail_deadline));
        await_join_with_log("self-heal executor", sh.handle, budget).await;
    }

    scheduler.stop().await;
    tracing::info!("graceful_shutdown: scheduler stopped");

    pipeline.shutdown();
    // 等待 run 真正退出，而不是固定 sleep 猜测。若仍有 NorthFeed pending send，
    // dispatcher 此时尚未收到 shutdown，会继续消费并释放背压；随后再进入 drain。
    match tokio::time::timeout(RUN_EXIT_TIMEOUT, pipeline.wait_done()).await {
        Ok(_) => tracing::info!("graceful_shutdown: pipeline run exited"),
        Err(_) => tracing::warn!(
            "graceful_shutdown: pipeline did not exit within {:?}; continuing bounded shutdown",
            RUN_EXIT_TIMEOUT
        ),
    }

    // 第 5 层：先关闭北向专用队列发送端——NorthDispatcher 先把积压批次
    // 消费完，再因 `recv()` 返回 None 自然退出（停机信号分支也会 drain 残余）。
    // 必须在 drain queue 之前完成，确保 pipeline 最后一批已 fan-out 到下游。
    pipeline.close_north_feed();
    tracing::info!("graceful_shutdown: north feed sender closed");

    // 停北向 fan-out（NorthDispatcher 与所有 sink/connector 共享同一关闭信号）。
    // 必须在 drain queue 之前触发：确保 pipeline 最后一批数据已 fan-out 到
    // MQTT connector（入队）等下游，避免 drain 完成后还有迟到数据入队。
    // 触发后各 sink task 会自行把通道内积压数据写完再退出，后续 queue drain /
    // mqtt stop 的时间即为它们收尾的天然宽限期。
    north_dispatcher.shutdown_token().shutdown();
    tracing::info!(
        "graceful_shutdown: north fan-out signalled ({} connector(s))",
        north_dispatcher.connector_count()
    );
    // r66-SD1：await NorthDispatcher run 循环真正退出（旧实现只发信号）。
    //
    // `NorthDispatcher::run` 是 RealtimeBus 唯一订阅者，shutdown 信号在
    // select 中以 biased 优先级立即触发，下次 loop 检查 `shutdown.wait()` 即 break。
    // 5s 超时与 webhook 一致；超时不 abort（spawn_supervised 的 task 若被
    // 中途 abort 可能撕裂 RealtimeBus sender 计数），仅告警继续。
    // r68-SD1：复用 await_join_with_log——component 为 "north dispatcher"。
    if let Some(h) = north_dispatcher_run {
        await_join_with_log("north dispatcher", h, RUN_EXIT_TIMEOUT).await;
    }

    ntp.stop();
    tracing::info!("graceful_shutdown: ntp stopped");

    for h in health_handles {
        h.abort();
    }
    tracing::info!("graceful_shutdown: health monitors stopped");

    // r58-SD1 修复：用 `DataQueue::drain_and_wait` 替换手写 len() 轮询。
    //
    // 旧实现手工 `queue.len().await` 做 200ms 轮询，最多等 30s。
    //   1) 轮询频率比 `drain_and_wait` 内部 100ms 慢一倍，shutdown 关键路径
    //      多浪费最多 ~10s（30s 内多次 200ms 间隔叠加）；
    //   2) 30s 硬上限与外层 `TOTAL_DEADLINE=80s` 失配——若 30s 不到队列空但
    //      80s 仍有余量，drain 会假超时退出，约 50s 完全浪费。
    //   3) 30s 到时仅 warn 但不强行推进——后续 mqtt 等北向通道继续跑，
    //      实际并未"放弃 drain"，造成日志"queue 30s timeout"与真实 drain
    //      完成时间不一致，误导运维定位。
    //
    // 修复策略：用 drain_and_wait（queue 自带语义化接口）取代 len() 轮询。
    // 并用 `tokio::time::timeout` 统一节流为 30s（保留与原实现的预算一致）。
    // 后续 mqtt/mqtt 仍按原序执行，timeout 命中时仅 warn，不强行
    // 推进 shutdown——未排空的数据落 SQLite 下次启动自动 replay。
    //
    // r15-SD2 (fix)：drain_and_wait 只看 SQLite/actor 队列，**看不见 fallback
    // 缓冲**（纯内存 VecDeque，上限 FALLBACK_CAPACITY=5000 点）→ 原实现关机
    // 时最多静默丢 5000 点。此处先同步冲刷（不经 actor 通道：此刻 actor 可能
    // 已随停机序列退出，异步 flush_fallback 的 tx.send 会失败）；写进 SQLite
    // 的点若来不及被北向消费，仍由下次启动 replay 兜底。
    let fallback_before = queue.fallback_len();
    if fallback_before > 0 {
        match queue.flush_fallback_sync() {
            Ok(n) => tracing::info!(
                "graceful_shutdown: flushed {}/{} fallback point(s) to SQLite",
                n,
                fallback_before
            ),
            Err(e) => tracing::warn!(
                "graceful_shutdown: fallback flush failed, {} point(s) retained in memory: {}",
                queue.fallback_len(),
                e
            ),
        }
    }

    // drain 上限不超过剩余总预算，且为后续北向通道 + MQTT 预留固定预算。
    let drain_deadline = DRAIN_TIMEOUT
        .min(remaining_until(inner_deadline).saturating_sub(RUN_EXIT_TIMEOUT + MQTT_EXIT_TIMEOUT));
    let drain_start = std::time::Instant::now();
    let drain_result = tokio::time::timeout(drain_deadline, queue.drain_and_wait()).await;
    let drain_elapsed = drain_start.elapsed();
    match drain_result {
        Ok(()) => {
            tracing::info!("graceful_shutdown: queue drained in {:?}", drain_elapsed);
        }
        Err(_elapsed) => {
            // 超时：drain_and_wait 未在 30s 内完成，记录剩余条数供运维定位
            // （`len()` 在 mpsc 关闭 / storage 损坏时返 0，兼容容错）。
            let remaining = queue.len().await;
            tracing::warn!(
                "graceful_shutdown: queue drain timeout ({:?}/{:?}), {} item(s) remaining (persisted in SQLite, will replay on next start)",
                drain_elapsed,
                drain_deadline,
                remaining
            );
        }
    }

    // P3：北向 run 循环统一停机——按通道表顺序逐个「发信号 -> await 退出」。
    //
    // 时机保持不变：queue.drain_and_wait 之后、mqtt.stop 之前。
    // 表内顺序即停机序（webhook -> HA -> 报警），其中报警
    // 必须在末尾 `mqtt.stop()` 之前停干净——否则停机窗口内仍会评估报警 / 处理
    // 在停机期仍需向已停的 MQTT 上报，pending 只能等下次启动 replay。
    // 多通道共享同一条截止时刻（保留 MQTT 预算）：即使通道数增多也不会串行
    // 累加出 N×5s 把 MQTT 停机挤出总预算。
    let channels_deadline = tokio::time::Instant::now()
        + RUN_EXIT_TIMEOUT.min(remaining_until(inner_deadline).saturating_sub(MQTT_EXIT_TIMEOUT));
    // N14：webhook 由 WebhookRuntime 统一管理（热重载后句柄会替换），停机序保持原位置：
    // 先停 webhook，再停报警引擎，避免停机窗口内报警继续写入已停的 webhook。
    if let Some(rt) = webhook_runtime {
        let budget = remaining_until(channels_deadline);
        if tokio::time::timeout(budget, rt.shutdown()).await.is_err() {
            tracing::warn!(
                "graceful_shutdown: webhook still running after shared channel budget {:?}, continuing",
                budget
            );
        }
    }
    for ch in north_channels {
        let name = ch.name;
        let budget = remaining_until(channels_deadline);
        if tokio::time::timeout(budget, ch.shutdown()).await.is_err() {
            tracing::warn!(
                "graceful_shutdown: {} still running after shared channel budget {:?}, continuing",
                name,
                budget
            );
        }
    }

    if let Some(mqtt_client) = mqtt {
        let budget = MQTT_EXIT_TIMEOUT.min(remaining_until(inner_deadline));
        let _ = tokio::time::timeout(budget, mqtt_client.stop()).await;
    }

    // r15-WD2: 最后解除硬件看门狗 armed 状态。
    //
    // 放在停机序**末尾**：停机期间硬件看门狗仍在保护进程（写卡死 → 整机
    // 复位），全部资源释放完成后再写 magic char 'V' 解除 armed。
    //
    // 历史问题：等价逻辑（`Watchdog::stop`）**全仓零调用**——Linux 优雅
    // 停机从不写 'V'，`/dev/watchdog` 保持 armed；下次上电后若无人喂狗，
    // 整机被 watchdog 误复位，表现为"设备重启后莫名其妙又重启一次"。
    gateway_core::platform::hardware_watchdog::stop_platform_watchdog();

    info!("graceful shutdown complete");
}

/// S04: 外层 `graceful_shutdown` 包装——`tokio::time::timeout` 命中总宽限时
/// `+1` `shutdown_forced_total` 并 warn。正常完成路径（inner 在 80s 内返回）
/// 不增加指标。
pub(crate) async fn graceful_shutdown(inputs: ShutdownInputs) {
    // r15-SD3 (fix): 守卫必须在**外层**——只有它能覆盖「外层 timeout 命中」
    // 与「inner panic 栈展开」两种 inner 最后一行不可达的路径。
    let _watchdog_disarm = WatchdogDisarmGuard;
    let inputs_for_outer = inputs;
    let timed_out = tokio::time::timeout(
        TOTAL_DEADLINE,
        graceful_shutdown_inner(ShutdownInputs {
            metrics: inputs_for_outer.metrics.clone(),
            ..inputs_for_outer
        }),
    )
    .await;
    if timed_out.is_err() {
        // 走 metrics facade（`inc_shutdown_forced`），不直写子结构字段——
        // 直写会让「facade 是唯一写入入口」的约定失效（其它写入点已全部走 facade）。
        inputs_for_outer.metrics.inc_shutdown_forced();
        tracing::warn!(
            "graceful_shutdown: total deadline (80s) exceeded, forcing exit (drained not complete, possible data loss in unsent queue/in-flight publishes)"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::await_join_with_log;
    use super::{ChannelStopSignal, NorthChannel};
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    /// r68-SD1 契约：正常完成路径——`handle` 立即 resolve 时不应阻塞到 timeout。
    /// 这是 4 个调用点（self-heal / north_dispatcher / webhook）的共同基础。
    #[tokio::test]
    async fn r68_await_join_with_log_normal_completion() {
        let h = tokio::spawn(async {});
        // 1s 宽限远超实际需要（future 立即完成），用以检测「不必要的等待」
        let start = std::time::Instant::now();
        await_join_with_log("test-normal", h, Duration::from_secs(1)).await;
        assert!(
            start.elapsed() < Duration::from_millis(200),
            "r68: 正常完成路径必须立即返回，不应等待 timeout"
        );
    }

    /// r68-SD1 契约：超时路径——`handle` 长时间不 resolve 时必须在 timeout 后
    /// 退出，**不 abort**（abort 可能撕裂 in-flight IO）。本测试验证总耗时
    /// 接近 timeout 而非持续挂起。
    #[tokio::test]
    async fn r68_await_join_with_log_timeout_returns_without_abort() {
        // spawn 一个 30s 阻塞 task；helper 在 100ms timeout 后必须返回
        let h = tokio::spawn(async {
            tokio::time::sleep(Duration::from_secs(30)).await;
        });
        let start = std::time::Instant::now();
        await_join_with_log("test-timeout", h, Duration::from_millis(100)).await;
        let elapsed = start.elapsed();
        // 100ms ± 合理 jitter；不应远大于 timeout（否则说明在等真的完成）。
        // 关键约束：helper 不 abort——spawn 的 30s sleep task 仍在运行。
        // 离开测试函数时由 tokio runtime drop 自动清理（detached task
        // 在 runtime shutdown 时被取消）。
        assert!(
            elapsed >= Duration::from_millis(100) && elapsed < Duration::from_millis(500),
            "r68: 超时路径必须在 ~timeout 后返回，elapsed={:?}",
            elapsed
        );
    }

    /// r68-SD1 契约：panic 路径——`handle` 内的 future panic 时仍必须 resolve。
    /// 4 个调用点都依赖此保证（self-heal / north_dispatcher / webhook
    /// 都用 `spawn_catch_unwind` 或 `spawn_supervised` 包裹 panic，handle
    /// 会 resolve 为 Ok(())——但 spawn_blocking 路径的 panic 不会被
    /// catch_unwind 吸收，会变成 JoinError。本测试覆盖「未受保护的 panic」场景。
    /// ——helper 必须不能因为 JoinError 而 panic 自身。
    #[tokio::test]
    async fn r68_await_join_with_log_panic_does_not_propagate() {
        let h = tokio::spawn(async {
            panic!("r68: injected panic");
        });
        // 必须不 panic，不挂起；用 timeout 兜底以防 helper 实现错误
        let res = tokio::time::timeout(
            Duration::from_secs(1),
            await_join_with_log("test-panic", h, Duration::from_secs(2)),
        )
        .await;
        assert!(
            res.is_ok(),
            "r68: panic 路径必须在 timeout 内返回（helper 不能因 JoinError 而 panic 自身）"
        );
    }

    /// 永久卡死的 connector：publish_batch 开始后永不返回。
    struct StuckConnector {
        started: AtomicBool,
    }

    #[async_trait::async_trait]
    impl gateway_core::north::NorthConnector for StuckConnector {
        fn name(&self) -> &str {
            "stuck"
        }

        async fn publish_batch(
            &self,
            _batch: &[gateway_core::engine::model::DataPoint],
        ) -> gateway_core::engine::error::GatewayResult<()> {
            self.started.store(true, Ordering::Relaxed);
            std::future::pending::<()>().await;
            Ok(())
        }

        fn health(&self) -> gateway_core::north::ConnectorHealth {
            gateway_core::north::ConnectorHealth::default()
        }

        fn is_enabled(&self) -> bool {
            true
        }
    }

    /// connector 永久卡死时，dispatcher 本身无法结束，但 bootstrap 的 await_join
    /// 必须有界返回且不得 abort；指标同时保留 active 与当前阻塞时长供现场定位。
    #[tokio::test]
    async fn stuck_connector_shutdown_is_bounded_and_observable() {
        use gateway_core::engine::model::DataPoint;
        use gateway_core::north::{NorthDispatcher, NorthFeed};

        let (tx, rx) = NorthFeed::channel(1);
        let dispatcher = NorthDispatcher::new(rx);
        let connector = Arc::new(StuckConnector {
            started: AtomicBool::new(false),
        });
        dispatcher.register_connector(connector.clone());
        let runner = dispatcher.clone();
        let handle = tokio::spawn(async move { runner.run().await });
        tx.send(Arc::new(vec![DataPoint::good("p1", "d1", 1.0, 1.0, "u16")]))
            .await
            .expect("北向入队失败");
        for _ in 0..100 {
            if connector.started.load(Ordering::Relaxed) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(connector.started.load(Ordering::Relaxed));

        dispatcher.shutdown_token().shutdown();
        let started = std::time::Instant::now();
        await_join_with_log("stuck north dispatcher", handle, Duration::from_millis(100)).await;
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(100) && elapsed < Duration::from_millis(500),
            "停机等待必须有界，elapsed={elapsed:?}"
        );

        // helper 没有 abort 卡死任务：active 保持 1，调用完成数保持 0。
        let metrics = dispatcher.prometheus_lines();
        assert!(metrics.contains("gateway_north_connector_publish_active{connector=\"stuck\"} 1"));
        assert!(
            metrics.contains("gateway_north_connector_publish_calls_total{connector=\"stuck\"} 0")
        );
        assert!(!metrics.contains(
            "gateway_north_connector_publish_current_duration_seconds{connector=\"stuck\"} 0.000000"
        ));
    }

    /// 停机必须显式停止 NTP 后台任务，且早于 queue drain/资源拆解。
    #[test]
    fn shutdown_stops_ntp_before_queue_drain() {
        let src = include_str!("shutdown.rs");
        let stop = src
            .find("ntp.stop();")
            .expect("graceful_shutdown 必须调用 ntp.stop()");
        let drain = src
            .find("queue.drain_and_wait()).await")
            .expect("关机必须 drain 队列");
        assert!(stop < drain, "ntp.stop() 必须早于 queue drain");
    }

    /// r15-SD2 契约：同步冲刷 fallback 必须在 queue drain **之前**——
    /// 反之后者看不到纯内存缓冲，SQLite 里也不会有这些点可供下次 replay。
    #[test]
    fn r15_sd2_fallback_flush_precedes_queue_drain() {
        let src = include_str!("shutdown.rs");
        let flush = src
            .find("queue.flush_fallback_sync()")
            .expect("关机必须冲刷 fallback 缓冲");
        let drain = src
            .find("queue.drain_and_wait()).await")
            .expect("关机必须 drain 队列");
        assert!(
            flush < drain,
            "fallback 冲刷必须在 drain 之前，否则写入 SQLite 的点赶不上下次 replay 兜底"
        );
    }

    /// 假北向通道：只记录「收到停机信号」这一事实（run 是否退出由测试侧句柄观察）。
    struct FakeChannelStop {
        signalled: Arc<AtomicBool>,
    }

    impl ChannelStopSignal for FakeChannelStop {
        fn signal_stop(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
            self.signalled.store(true, Ordering::SeqCst);
            Box::pin(async {})
        }
    }

    /// 停机序契约（P3）：必须先发 stop 信号，再 await run 循环真正退出。
    ///
    /// 顺序反了会出现「run 还在跑、资源已被拆」的半停机；这里用「run 只有看到
    /// 信号才退出」的假通道证明调用顺序，并确保不等满 5s 超时。
    #[tokio::test]
    async fn north_channel_signals_before_awaiting_run_exit() {
        let signalled = Arc::new(AtomicBool::new(false));
        let run_exited = Arc::new(AtomicBool::new(false));
        let check_signalled = signalled.clone();
        let sig_flag = signalled.clone();
        let exit_flag = run_exited.clone();

        let run = tokio::spawn(async move {
            while !sig_flag.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            exit_flag.store(true, Ordering::SeqCst);
        });

        let channel = NorthChannel::new(
            "fake",
            Some(Arc::new(FakeChannelStop { signalled })),
            Some(run),
        )
        .expect("启用的通道必须构造成功");

        let start = std::time::Instant::now();
        channel.shutdown().await;

        assert!(
            check_signalled.load(Ordering::SeqCst),
            "停机必须先发 stop 信号"
        );
        assert!(
            run_exited.load(Ordering::SeqCst),
            "停机必须等 run 循环真正退出，而不是发完信号就走"
        );
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "正常退出不应等到 RUN_EXIT_TIMEOUT(5s)，elapsed={:?}",
            start.elapsed()
        );
    }

    /// 未启用的通道不应进入停机序（`NorthChannel::new` 返回 None），
    /// 否则停机日志会出现一个永远在跑的假通道。
    #[test]
    fn disabled_north_channel_is_not_in_shutdown_order() {
        let disabled = NorthChannel::new("disabled", None::<Arc<FakeChannelStop>>, None);
        assert!(disabled.is_none(), "未启用的通道不应构造出 NorthChannel");
    }
}
