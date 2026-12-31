//! 串口总线任务循环
//!
//! 包含串口模式下的总线请求处理循环、重连逻辑和帧提取。
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：主循环、写事务取消收尾、端口自检帧与物理层参数推算
//! - `io`：单笔事务写帧 / 按协议分帧读取 / 调试直发

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::sync::mpsc;

use crate::config::BusConfig;
use crate::engine::metrics::Metrics;
use crate::south::protocol::CollectorError;

use super::transport::BusDeps;
use super::{BusTransaction, SerialHandle, DEFAULT_RETRY_COUNT, DEFAULT_RETRY_DELAY_MS};

// 后台自愈重连（热拔插）独立成模块：主循环只管「取事务 → 执行 → 回结果」，
// 端口掉了怎么自愈是另一组关注点。见子模块内注释。
mod reconnect;
use reconnect::{ensure_background_reconnect, lock_slot, AliveGuard, ReconnectCtx};

mod io;
use io::{do_raw_transaction, do_transaction, TransactionParams};

/// NoReply/ChecksumError 连续达到该次数后发一帧自检帧，区分设备级与端口级故障。
const PROBE_AFTER_SILENT: u32 = 10;

/// 由自检帧驱动的端口重开最小间隔。
///
/// 防止「总线上的从站全都掉线」时每次自检都关端口重开——重开本身会让同总线
/// 所有设备短暂拿到 BusClosed，需要节流。
const MIN_REOPEN_INTERVAL: Duration = Duration::from_secs(60);

/// Modbus ASCII 接收缓冲硬上限（字节）。
///
/// Modbus RTU ADU 最大 256 字节，ASCII 编码后每字节变 2 个 hex 字符，
/// 再加起始 `:`、2 字节 LRC 与 CRLF，合法帧最长约 517 字节。取 1024
/// 留出约一倍余量（容忍少量前导噪声 / 粘连帧），同时对异常设备持续发
/// 无换行数据做硬约束——原实现用裸 `Vec<u8>` 无上限累积，可撑爆内存。
///
/// 同一进程内的 RTU 分帧缓冲已有 `FrameBuffer::MAX_FRAME_BYTES`(2048) 保护，
/// 但 ASCII 分支的 `ascii_buf` 是独立缓冲，此前没有任何上限（原 #112）。
const ASCII_BUF_LIMIT: usize = 1024;

/// ASCII 缓冲超限后的收缩：保留最后一个 `:` 及其后的字节，返回丢弃的字节数。
///
/// 溢出点通常落在「垃圾前缀 + 一个刚开始接收的半帧」上。整段 `clear()` 会把这段
/// 半帧一并丢掉，随后到达的续帧缺头，LRC 永远对不上，表现为「设备明明在回，却
/// 一直 CRC 错」。保留最后一个起始符即可让续帧接上。
///
/// 约束：保留段若仍超 `ASCII_BUF_LIMIT`，说明这个「帧」本身长到不可能合法
/// （合法 ASCII 帧最多约 515 字节），此时按垃圾处理，整段丢弃。
fn shrink_ascii_buf(buf: &mut Vec<u8>) -> usize {
    let keep_from = buf
        .iter()
        .rposition(|&b| b == b':')
        .filter(|&pos| buf.len() - pos <= ASCII_BUF_LIMIT);
    let dropped = keep_from.unwrap_or(buf.len());
    match keep_from {
        Some(pos) => {
            buf.drain(..pos);
        }
        None => buf.clear(),
    }
    dropped
}

/// 构造端口自检帧：Modbus RTU FC03 最小读（addr=0, count=1）。
///
/// 帧格式与协议实现共用同一份定义（`protocol::modbus::build_read_request`），
/// 避免总线层再抄一份帧构造导致与协议层漂移。
///
/// 返回 `None` 表示「本构建无法构造自检帧」——modbus 协议被 feature gate
/// 剥离时协议模块不存在。此时不存在 modbus 从站，自检分支不可达，
/// 按「无已知良好从站」保守处理（不动端口）。
#[cfg(feature = "modbus")]
fn build_probe_frame(slave: u8) -> Option<Vec<u8>> {
    Some(crate::south::protocol::modbus::build_read_request(
        slave, 0x03, 0, 1,
    ))
}

/// modbus 协议被 feature gate 剥离时的占位实现（见 modbus 版文档）。
#[cfg(not(feature = "modbus"))]
fn build_probe_frame(_slave: u8) -> Option<Vec<u8>> {
    None
}

/// 写事务被总线任务取消时的收尾器（ROI-20）。
///
/// `reload` 重建总线会 `abort` 旧任务。若写帧已下发、任务却在收到应答前被取消，
/// 调用方必须看到「结果未知」，而不是 `BusClosed`——写路径把后者等价于
/// 「明确失败、可安全重试」，会造成重复写（累加 / 脉冲类点位直接出错）。
///
/// 正常路径通过 [`Self::respond`] 回送并置空 sender；`Drop` 只在异常取消时兜底。
pub(super) struct TxnResponder {
    pub(super) response_tx: Option<tokio::sync::oneshot::Sender<Result<Vec<u8>, CollectorError>>>,
    pub(super) frame_sent: Arc<AtomicBool>,
    pub(super) is_write: bool,
    /// U-7：取消写计数（与总体 `write_uncertain_total` 分开，回答
    /// 「这次 reload 打断了多少写」）。
    pub(super) metrics: Arc<Metrics>,
}

impl TxnResponder {
    pub(super) fn respond(&mut self, result: Result<Vec<u8>, CollectorError>) {
        if let Some(tx) = self.response_tx.take() {
            let _ = tx.send(result);
        }
    }
}

impl Drop for TxnResponder {
    fn drop(&mut self) {
        let Some(tx) = self.response_tx.take() else {
            return;
        };
        if self.is_write && self.frame_sent.load(Ordering::SeqCst) {
            self.metrics.inc_reload_cancelled_writes();
            let _ = tx.send(Err(CollectorError::WriteUncertain(
                "bus task cancelled after write frame sent".into(),
            )));
        }
        // 未下发（或读事务）：sender 直接 drop，调用方按 BusClosed 明确失败处理。
    }
}

/// 串口总线请求处理循环
///
/// 重连政策（C1 修复：快速失败 + 后台自愈）：
/// - `serial=None`（启动打开失败 / 热拔插 / 掉线）时**立即返回 `BusClosed`**，
///   不在业务事务路径中 sleep，避免调用方阻塞与 channel 拥堵（保留 Bug 2.2 的快速失败语义）
/// - 同时确保**后台重连任务**在跑：成功后把新句柄回填共享状态桥 `serial_state`，
///   下一笔事务即可直接使用，实现 S-3 热拔插自愈且无需重启进程
/// - 连续 8 次 IO 错误把句柄移出状态桥，交由上述自愈路径重开
/// - 修复(C-2)：`NoReply` / `ChecksumError` **不直接触发端口重开**。这两类是「设备级」
///   故障（从站掉线、地址配错、该点不存在、干扰导致 CRC 错），不是串口句柄损坏；
///   原实现连续 10 次即关闭整条 RS485 端口重开，会让同总线上的**所有**正常设备在断口
///   期间拿到 `BusClosed`。
/// - 自检帧（C-2 补充）：设备级失败累计 10 次后，向「最近一次成功通信的从站」发一帧
///   最小读（FC03 addr=0 count=1）。收到任何合法帧（含异常响应）说明端口收发链路正常，
///   静默归因于设备、不动端口；自检帧也收不到才判定端口级故障并重开，且两次
///   "自检驱动的重开"之间至少间隔 [`MIN_REOPEN_INTERVAL`]，避免反复关端口。
///   无历史成功从站时无法区分，保守不动端口。
pub(crate) async fn run_serial_bus_task(
    bus_config: BusConfig,
    serial: Option<SerialHandle>,
    rx: mpsc::Receiver<BusTransaction>,
    ctrl_rx: mpsc::Receiver<BusTransaction>,
    debug_rx: mpsc::Receiver<BusTransaction>,
    metrics: Arc<Metrics>,
    deps: BusDeps,
) {
    // 缺陷 72：事务通道包一层 Drop 守卫——task 退出 / 被 abort / panic 时，
    // 把通道里剩余事务的排队深度逐条扣回（唯一 -1 在 prepare_dequeued，
    // 未取出的事务不会再经过它，否则全局 gauge 单调虚高）。
    let mut rx = super::QueueDepthDrain::new(rx, Arc::clone(&metrics));
    let mut ctrl_rx = super::QueueDepthDrain::new(ctrl_rx, Arc::clone(&metrics));
    let mut debug_rx = super::QueueDepthDrain::new(debug_rx, Arc::clone(&metrics));
    let name = bus_config.port_name.clone();
    let protocol = bus_config.protocol.clone();
    let timeout = Duration::from_millis(bus_config.timeout_ms);
    // 重试参数与 `BusManager` 的应答预算同源（DEFAULT_RETRY_* 定义在 bus/mod.rs），
    // 保证「重试循环最坏耗时」不会超出上层「等应答」预算（原 #107）。
    let retry_delay =
        Duration::from_millis(bus_config.retry_delay_ms.unwrap_or(DEFAULT_RETRY_DELAY_MS));
    let retry_count = bus_config.retry_count.unwrap_or(DEFAULT_RETRY_COUNT);
    let de_pin = bus_config.de_pin;
    // 决策表 #24：统一变体作为唯一解析点（显式 variant 优先，回退遗留 modbus_mode）。
    let modbus_mode = bus_config
        .effective_variant()
        .unwrap_or_else(|| "rtu".to_string());
    // 触发"移除句柄、交给后台自愈重开"的阈值（避免偶发 IO 振荡触发频繁重连）
    // 修复(C-2)：只有 IOError 参与该阈值判定；NoReply/ChecksumError 属设备级故障，
    // 不重开端口（原 10 次 NoReply 阈值已移除）。
    let reconnect_threshold: u32 = 8;

    // C1: 串口句柄共享状态桥。主循环在每笔事务前 `take()` 取走句柄、事务结束后放回；
    // 后台重连任务成功后仅在槽位为空时回填（避免覆盖主循环正在使用的句柄）。
    // 锁只在同步块内短暂持有，绝不跨 await，因此主循环与后台任务不会互相阻塞。
    let serial_state: Arc<StdMutex<Option<SerialHandle>>> = Arc::new(StdMutex::new(serial));
    // 单飞标志：保证同一时刻只有一个后台重连任务
    let reconnect_in_flight = Arc::new(AtomicBool::new(false));
    // 总线存活标志：主循环退出后让后台重连任务收尾，避免任务泄漏
    let bus_alive = Arc::new(AtomicBool::new(true));
    // 修复(审查#B3)：用 Drop guard 保证**任意**退出路径都置 alive=false。
    // 原实现只在主循环正常退出（rx 关闭）后执行 `bus_alive.store(false)`，而
    // `BusManager::drop` 走的是 `handle.abort()`——abort 会直接 drop 本 future，
    // 跳过循环后的语句，导致 alive 恒为 true：后台重连任务永不收尾，持续按退避
    // 反复打开串口并占用（旧总线释放后仍占着 /dev/ttyUSBx，新总线永远打不开）。
    // guard 在 future drop（含 abort）时执行 Drop，语义与「task 结束即收尾」一致。
    let _alive_guard = AliveGuard(Arc::clone(&bus_alive));
    let reconnect_ctx = ReconnectCtx {
        bus_config: bus_config.clone(),
        name: name.clone(),
        deps: deps.clone(),
        state: Arc::clone(&serial_state),
        in_flight: Arc::clone(&reconnect_in_flight),
        alive: Arc::clone(&bus_alive),
        metrics: Arc::clone(&metrics),
    };

    let mut consecutive_io_errors: u32 = 0;
    let mut consecutive_no_replies: u32 = 0;
    // 最近一次成功通信的 Modbus 从站地址：自检帧的探测目标
    let mut last_good_slave: Option<u8> = None;
    // 上次"自检判定端口损坏并重开"的时间，用于重开冷却
    let mut last_reopen_at: Option<tokio::time::Instant> = None;

    /* 防饿死：按连续非调试事务数 + 等待时长双条件触发，避免慢串口/控制写持续压住调试读 */
    let mut normal_streak: u32 = 0;
    let mut non_debug_since: Option<std::time::Instant> = None;
    loop {
        let debug_waiting = !debug_rx.is_empty();
        if !debug_waiting {
            non_debug_since = None;
        }
        let starved_by_wait = debug_waiting
            && non_debug_since.is_some_and(|t| t.elapsed() >= super::DEBUG_STARVE_WAIT);
        // 正常顺序：控制（写）→ 采集 → 调试读；达到防饿死条件时调试读临时提到最前，
        // 只放行一笔，服务后立即恢复控制/采集优先。
        let debug_starved = normal_streak >= super::DEBUG_STARVE_AFTER || starved_by_wait;
        let tx = if debug_starved {
            tokio::select! {
                biased;
                Some(t) = debug_rx.recv() => t,
                Some(t) = ctrl_rx.recv() => t,
                t = rx.recv() => match t {
                    Some(v) => v,
                    None => break,
                },
            }
        } else {
            tokio::select! {
                biased;
                Some(t) = ctrl_rx.recv() => t,
                t = rx.recv() => match t {
                    Some(v) => v,
                    None => break,
                },
                Some(t) = debug_rx.recv() => t,
            }
        };
        if !super::prepare_dequeued(&tx, metrics.as_ref()) {
            tracing::debug!(
                "bus {}: drop stale transaction (caller canceled while queued)",
                name
            );
            continue;
        }
        match tx.priority {
            super::BusPriority::Normal | super::BusPriority::Control => {
                normal_streak = normal_streak.saturating_add(1);
                if non_debug_since.is_none() {
                    non_debug_since = Some(std::time::Instant::now());
                }
            }
            super::BusPriority::Debug => {
                normal_streak = 0;
                non_debug_since = None;
            }
        }
        // 取出手柄（锁仅在此同步块内持有，不跨 await）
        let mut handle = match lock_slot(&serial_state).take() {
            Some(h) => h,
            None => {
                // serial=None：快速失败 BusClosed（不阻塞业务路径），并确保后台重连任务在跑
                if tx.response_tx.send(Err(CollectorError::BusClosed)).is_err() {
                    tracing::warn!("bus {}: response channel closed (caller canceled)", name);
                }
                ensure_background_reconnect(&reconnect_ctx);
                continue;
            }
        };

        let mut result: Result<Vec<u8>, CollectorError>;
        let mut attempt: u32 = 0;
        // P0-1 调试直发：单次尝试、原样收字节（不分帧 / 不校验 / 不重试）。
        // 提前 `continue`，避免调试流量进入下方的生产侧故障分级（那会累计
        // 无应答/IO 计数并可能触发整条总线重开，把一次调试操作放大成采集中断）。
        if tx.raw {
            let mut frame_timeout = tx.timeout_ms.map(Duration::from_millis).unwrap_or(timeout);
            // B8：调试直发同样受调试预算约束；排队等待消耗的预算要在发送前重新扣除。
            if let Some(deadline) = tx.debug_deadline {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() || tx.response_tx.is_closed() {
                    let _ = tx
                        .response_tx
                        .send(Err(CollectorError::Timeout(Duration::ZERO)));
                    *lock_slot(&serial_state) = Some(handle);
                    continue;
                }
                frame_timeout = frame_timeout.min(remaining);
            }
            let raw_result = do_raw_transaction(
                &mut handle,
                &tx.request,
                frame_timeout,
                de_pin,
                deps.gpio.as_ref(),
                bus_config.baud_rate,
            )
            .await;
            if tx.response_tx.send(raw_result).is_err() {
                tracing::debug!(
                    "bus {}: raw response channel closed (caller canceled)",
                    name
                );
            }
            // 无论成功失败都把句柄放回——调试失败多为设备级（不回/CRC 错），
            // 端口本身由采集路径按原有阈值判定，这里不越权处置。
            *lock_slot(&serial_state) = Some(handle);
            continue;
        }
        // ROI-20：拆分事务字段。写路径通过 `TxnResponder` 回送结果，任务被
        // abort 且写帧已下发时由 Drop 兜底回送 WriteUncertain。
        let BusTransaction {
            request,
            response_tx,
            expected_count,
            timeout_ms,
            priority,
            retry_allowed,
            debug_deadline,
            frame_sent,
            ..
        } = tx;
        // P1-2：本次事务的单次超时由 BusManager 按帧长/波特率算好后随事务下发
        // （大块读在低波特率下需要更长时间收帧）。拿不到时才退回总线配置值。
        let mut attempt_timeout = timeout_ms.map(Duration::from_millis).unwrap_or(timeout);
        // B8：调试读在真正发送前重新扣除排队等待消耗的预算；过期不再占用总线。
        if let Some(deadline) = debug_deadline {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() || response_tx.is_closed() {
                let _ = response_tx.send(Err(CollectorError::Timeout(Duration::ZERO)));
                continue;
            }
            attempt_timeout = attempt_timeout.min(remaining);
        }
        // 写事务 = 控制优先级且禁止重发；调试读同样 retry_allowed=false，
        // 但优先级为 Debug，不得被当成写事务上报 WriteUncertain。
        let is_write = !retry_allowed && priority == super::BusPriority::Control;
        let mut responder = TxnResponder {
            response_tx: Some(response_tx),
            frame_sent: Arc::clone(&frame_sent),
            is_write,
            metrics: Arc::clone(&metrics),
        };
        loop {
            result = do_transaction(
                &mut handle,
                TransactionParams {
                    request: &request,
                    timeout: attempt_timeout,
                    protocol: &protocol,
                    expected_count,
                    de_pin,
                    modbus_mode: &modbus_mode,
                    baud: bus_config.baud_rate,
                    frame_sent: Some(&frame_sent),
                },
                deps.gpio.as_ref(),
                Some(metrics.as_ref()),
            )
            .await;
            match &result {
                Ok(_) => break,
                // 禁止重发事务（写 / 调试读）失败后**不得重发**：
                // 写帧重发会重复执行；调试读重发会把一次人工读取放大成多倍总线占用。
                // 写失败原样上报，由写路径转成 WriteUncertain 交给调用方判断。
                Err(e) if !retry_allowed => {
                    if is_write {
                        tracing::warn!(
                            "bus {} write transaction failed ({}), not resending (write outcome may be uncertain)",
                            name,
                            e
                        );
                    } else {
                        tracing::debug!(
                            "bus {} debug read transaction failed ({}), not resending",
                            name,
                            e
                        );
                    }
                    break;
                }
                Err(e)
                    if super::should_retry_transaction(e, attempt, retry_count, retry_allowed) =>
                {
                    // 修复(R-2)：控制通道有积压时放弃本次重试，立即回到主循环让写指令先下发。
                    // 重试只用于提升「偶发失败」的成功率，优先级低于现场控制指令的及时性；
                    // 否则一笔长采集事务的内部重试窗口会把写请求一起拖住
                    // （写延迟上界 = 单笔事务的 3T+400ms，biased 只解决出队顺序，解决不了在途）。
                    // 注意：这里只「不重试」，不动 ctrl_rx 里的消息，写指令仍会在下一轮
                    // select! 里被正常取出并执行。
                    if !ctrl_rx.is_empty() {
                        tracing::debug!(
                            "bus {} transaction attempt {}/{} failed ({}), control queue pending -> skip retry",
                            name,
                            attempt + 1,
                            retry_count,
                            e
                        );
                        break;
                    }
                    attempt += 1;
                    tracing::debug!(
                        "bus {} transaction attempt {}/{} failed ({}), retrying in {}ms",
                        name,
                        attempt,
                        retry_count,
                        e,
                        bus_config.retry_delay_ms.unwrap_or(DEFAULT_RETRY_DELAY_MS)
                    );
                    tokio::time::sleep(retry_delay).await;
                }
                Err(_) => break,
            }
        }

        // 故障分级判定（修复 C-2）：
        // - IOError 累计到阈值 → 端口级故障，直接丢句柄重开，无需自检
        // - NoReply/ChecksumError 累计到阈值 → 先发一帧自检帧复测端口，
        //   再区分「设备级」（只影响该从站）与「端口级」（整条总线收发链路）
        let mut keep_handle = true;
        let mut need_probe = false;
        match &result {
            Ok(_) => {
                consecutive_io_errors = 0;
                consecutive_no_replies = 0;
                // 记录最近一次成功通信的 Modbus 从站地址，作为后续自检帧的探测目标。
                // slave 0 是广播地址（从站不应答），不能作为探测目标。
                if crate::south::protocol::common::is_modbus_protocol(&protocol) {
                    last_good_slave = request.first().copied().filter(|&s| s != 0);
                }
            }
            Err(CollectorError::IoError(_)) => {
                metrics.inc_serial_errors();
                consecutive_io_errors = consecutive_io_errors.saturating_add(1);
                if consecutive_io_errors >= reconnect_threshold {
                    tracing::warn!(
                        "bus {} serial may be broken ({} consecutive IO errors), removing handle for background reopen",
                        name,
                        consecutive_io_errors
                    );
                    consecutive_io_errors = 0;
                    keep_handle = false;
                }
            }
            // 设备级故障：从站掉线 / 地址配错 / 该点不存在 / 干扰致 CRC 错。
            // 不直接动端口，而是攒够次数后先自检，避免"一个坏设备拖垮整条总线"。
            Err(CollectorError::NoReply) | Err(CollectorError::ChecksumError) => {
                consecutive_no_replies = consecutive_no_replies.saturating_add(1);
                if consecutive_no_replies >= PROBE_AFTER_SILENT {
                    consecutive_no_replies = 0;
                    need_probe = true;
                }
            }
            _ => {}
        }

        // 先把结果回给调用方，再做（可能耗时一个 timeout 的）自检：
        // 自检只决定"是否重开端口"，不应拖延 caller 取响应。
        responder.respond(result);

        if need_probe {
            // 自检帧：对「最近一次成功通信的从站」做一次最小读（FC03 addr=0 count=1）。
            // 判定依据只是"有无合法响应帧"——即便从站回异常码（如非法数据地址），
            // 也证明端口收发链路正常。没有历史成功从站时无法区分，保守不动端口。
            match last_good_slave {
                Some(slave) => match build_probe_frame(slave) {
                    Some(frame) => {
                        let probe = do_transaction(
                            &mut handle,
                            TransactionParams {
                                request: &frame,
                                timeout,
                                protocol: &protocol,
                                expected_count: None,
                                de_pin,
                                modbus_mode: &modbus_mode,
                                baud: bus_config.baud_rate,
                                frame_sent: None,
                            },
                            deps.gpio.as_ref(),
                            Some(metrics.as_ref()),
                        )
                        .await;
                        match probe {
                            // 端口能收到合法帧 → 端口健康，静默是该从站自身的问题
                            Ok(_) => {
                                metrics.inc_bus_self_check_ok();
                                tracing::debug!(
                                    "bus {} self-check ok (slave {}), port healthy; silence is device-level",
                                    name,
                                    slave
                                );
                            }
                            // 自检帧也收不到任何合法帧 → 端口收发链路可疑，丢句柄重开
                            Err(e) => {
                                metrics.inc_bus_self_check_fail();
                                let now = tokio::time::Instant::now();
                                let cooled = last_reopen_at
                                    .map(|t| now.duration_since(t) >= MIN_REOPEN_INTERVAL)
                                    .unwrap_or(true);
                                if cooled {
                                    last_reopen_at = Some(now);
                                    keep_handle = false;
                                    metrics.inc_bus_port_reopen_by_self_check();
                                    tracing::warn!(
                                        "bus {} self-check to slave {} failed ({}), treating port as broken and reopening",
                                        name,
                                        slave,
                                        e
                                    );
                                } else {
                                    tracing::warn!(
                                        "bus {} self-check to slave {} failed ({}), reopen cooling down; keeping handle",
                                        name,
                                        slave,
                                        e
                                    );
                                }
                            }
                        }
                    }
                    // 本构建未编译 modbus 协议 → 无法构造自检帧，按「无已知良好从站」保守处理
                    None => {
                        metrics.inc_bus_self_check_skipped();
                        tracing::debug!(
                            "bus {} self-check skipped: modbus protocol not compiled in",
                            name
                        );
                    }
                },
                None => {
                    metrics.inc_bus_self_check_skipped();
                    tracing::debug!(
                        "bus {} self-check skipped: no known-good slave recorded yet",
                        name
                    );
                }
            }
        }

        if keep_handle {
            // 句柄放回状态桥，供下一笔事务使用
            *lock_slot(&serial_state) = Some(handle);
        } else {
            // 丢弃损坏句柄（串口随 drop 关闭），并确保后台重连任务在跑
            drop(handle);
            ensure_background_reconnect(&reconnect_ctx);
        }
    }

    // 主循环退出：`_alive_guard` 在 future 结束（正常返回或被 abort）时置
    // alive=false，让后台重连任务尽快收尾，避免任务泄漏。
    tracing::info!("bus {} task ended", name);
}

/// 写超时下限（ms）：即便帧极短也保留 100ms，覆盖驱动缓冲排队与流控抖动
const MIN_WRITE_TIMEOUT_MS: u64 = 100;

/// 按「帧长 + 波特率」推算单帧写超时。
///
/// Bug 225: 原实现固定 `min(timeout, 100ms)`。100ms 在 9600bps 下只够传约 96 字节，
/// 而 Modbus FC16 批量写（100 个寄存器 ≈ 211 字节）在 9600bps 下线上时间约 220ms，
/// 在 2400/1200bps 的老表场景更会远超 100ms。此时波特率正常、硬件健康，却被判为
/// `serial write timeout`（IoError）→ 整笔事务失败并触发重试，而重试必然再次超时。
///
/// 现改为自适应：`max(100ms, 线上时间 × 3 + 50ms)`，并始终以事务总超时为上限
/// （保证一笔挂死的写不会占满/突破整个采集周期的预算）。
fn write_timeout_for(frame_len: usize, baud: u32, total: Duration) -> Duration {
    // 每字节 10 bit：1 起始位 + 8 数据位 + 1 停止位
    let bits = (frame_len.max(1) as u64).saturating_mul(10);
    // 波特率未配置 / 非法时按 300 守底，避免除零与荒谬的超大预算
    let baud = baud.max(300) as u64;
    // 向上取整的线上传输时间（ms）
    let wire_ms = bits.saturating_mul(1000).div_ceil(baud);
    // 线上时间 ×3（预留驱动缓冲与流控握手排队）+ 50ms 余量
    let budget_ms = wire_ms
        .saturating_mul(3)
        .saturating_add(50)
        .max(MIN_WRITE_TIMEOUT_MS);
    Duration::from_millis(budget_ms).min(total)
}

/// DE（方向控制）建立时间：DE 拉高到收发器真正驱动总线所需的时间。
///
/// 典型 RS485 收发器为 0.1~1ms，少数老转换器要求更长。建立时间不足时首字节
/// 会被吃掉，表现为「写成功但从站只收到半帧 / 报 CRC 错」这类偶发问题。
/// 取 1ms 保守值；仅在外部 DE 控制时生效（自动方向收发适配器无需等待）。
pub(super) const DE_SETUP_TIME: Duration = Duration::from_millis(1);

/// Modbus RTU 帧间静默（3.5 字符）。
///
/// 3.5 字符 = 35 bit / 波特率；向上取整且至少 1ms。9600bps ≈ 4ms，
/// 115200bps ≈ 1ms。De 拉低后必须保持这段静默再开始读，否则老表会丢掉回帧首字节。
pub(super) fn rtu_inter_frame_gap(baud: u32) -> Duration {
    let gap_ms = 35_000u64.div_ceil(u64::from(baud.max(300))).max(1);
    Duration::from_millis(gap_ms)
}

#[cfg(test)]
mod tests;
