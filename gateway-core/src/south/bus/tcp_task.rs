//! Modbus TCP 总线任务循环
//!
//! 通过 TCP 连接与 Modbus TCP 设备通信。
//!
//! P1: 接入 TransactionPool 实现单 socket 多事务并发。
//! - 主循环收到 BusTransaction 后 spawn 独立 task 提交到 pool，不阻塞主循环
//! - pool 内部用 Modbus TCP transaction ID 区分响应归属，单 socket 上同时 in-flight 多个事务
//! - 串行模式：N 个事务总耗时 = sum(t_i)；并发模式：N 个事务总耗时 = max(t_i)
//!
//! 保留：MBAP 帧封装/解封（在 pool 内完成）、指数退避重连、retry_count 对 Timeout/Busy 的重试。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use parking_lot::Mutex;

use crate::config::{BusConfig, ReconnectBackoffConfig};
use crate::engine::codec::crc::crc16;
use crate::engine::metrics::Metrics;
use crate::south::protocol::modbus::transaction::{
    ModbusRequest, TransactionError, TransactionPool,
};
use crate::south::protocol::CollectorError;

use super::serial_task::TxnResponder;
use super::{BusTransaction, DEFAULT_RETRY_COUNT, DEFAULT_RETRY_DELAY_MS};

/// TCP 总线任务的收尾守卫（ROI-15）。
///
/// `BusManager::drop` / `close_task` 会直接 `abort` 本任务，函数末尾的清理代码
/// **不会执行**：`in_flight` 里的 JoinHandle 随 Vec 一起 drop 变成 detach，
/// `TransactionPool` 的 reader loop 与 socket 也就**永远不会被关闭**——
/// 每次 TCP 总线热重载泄漏一条连接与一个 reader task。
///
/// 收尾分两条路径，语义不同：
/// - 正常退出（通道关闭）：调用方已全部取消，直接 abort 在途事务 + 关闭 pool；
/// - 被 abort（reload 重建总线）：**在途事务必须自然结束**——写帧可能已下发，
///   abort 会让调用方拿到「结果未知」甚至误判为可安全重试（重复写）。
///   因此只接管这些 JoinHandle，等它们全部结束后再关闭 pool。
///
/// `pool_slot` 用同步锁而非 `tokio::sync::Mutex`：`Drop` 里不能 await，
/// 临界区只有一次 Arc clone / 赋值，切换成同步锁不影响主循环。
struct TcpTaskGuard {
    in_flight: Vec<JoinHandle<()>>,
    pool_slot: Arc<Mutex<Option<Arc<TransactionPool>>>>,
    /// 正常退出路径已自行清理；Drop 只在任务被 abort 时兜底。
    cleaned: bool,
}

impl Drop for TcpTaskGuard {
    fn drop(&mut self) {
        if self.cleaned {
            return;
        }
        let handles = std::mem::take(&mut self.in_flight);
        let pool_slot = self.pool_slot.clone();
        match tokio::runtime::Handle::try_current() {
            // 在途事务跑完 → 再关 pool：既不打断已下发的写，也不泄漏连接。
            Ok(rt) => {
                rt.spawn(async move {
                    for h in handles {
                        let _ = h.await;
                    }
                    let pool = pool_slot.lock().clone();
                    if let Some(pool) = pool {
                        pool.shutdown();
                    }
                });
            }
            // 无 runtime（进程退出等）：只能立即中止，避免泄漏。
            Err(_) => {
                for h in handles {
                    h.abort();
                }
                let pool = pool_slot.lock().clone();
                if let Some(pool) = pool {
                    pool.shutdown();
                }
            }
        }
    }
}

/// 重连退避计数推进：只有确认「上次连接真正完成过一次事务」才清零，否则累加。
///
/// r15-SD4：原实现只要 TCP `connect()` 成功就 `reconnect_failures = 0`，
/// 设备半开 / 假在线（连上立刻断）时每轮都从 1s 退避重新起算，指数退避
/// 形同虚设，表现为高频重连打满 CPU 且日志只有 1s 间隔。
///
/// DD-09：旧实现只在 `connect()` 失败时 `+= 1`；「连上过、但一个事务都没成功
/// 就掉线」的假在线设备计数恒为 0，重连频率恒定。现在每次失败的重连周期
/// 都在入口推进一次（connect 失败仍由失败分支计数，入口不再重复加）。
fn advance_reconnect_backoff(current: u32, had_successful_comm: bool) -> u32 {
    if had_successful_comm {
        0
    } else {
        current.saturating_add(1)
    }
}

/// Modbus TCP 总线 task：通过 TCP 连接与 Modbus TCP 设备通信
///
/// 帧格式转换：
/// - 入站 BusTransaction.request = RTU [slave][fc][data...][crc_lo][crc_hi]
/// - 解析为 ModbusRequest { slave_id, function_code, pdu=data, deadline } 提交 pool
/// - pool 响应 PDU = [fc][data...]（unit_id 之后的所有字节）
/// - 封装回 RTU = [slave][pdu_resp...][crc_lo][crc_hi] 回复 caller
///
/// S3: 重连指数退避（1s -> 2s -> 5s -> 10s -> 30s），避免网络故障时反复 connect 打满 CPU
/// P1: 单 socket 多事务并发——每个 BusTransaction spawn 一个独立 task 提交到 pool，
///     主循环不阻塞等待响应，可继续接收下一个 tx。pool 内 reader_loop 按 tx_id 路由响应。
pub(crate) async fn bus_task_tcp(
    bus_config: BusConfig,
    tcp_addr: String,
    rx: mpsc::Receiver<BusTransaction>,
    ctrl_rx: mpsc::Receiver<BusTransaction>,
    debug_rx: mpsc::Receiver<BusTransaction>,
    metrics: Arc<Metrics>,
) {
    // 缺陷 72：事务通道包一层 Drop 守卫——task 退出 / 被 abort / panic 时，
    // 把通道里剩余事务的排队深度逐条扣回（唯一 -1 在 prepare_dequeued，
    // 未取出的事务不会再经过它，否则全局 gauge 单调虚高）。
    let mut rx = super::QueueDepthDrain::new(rx, Arc::clone(&metrics));
    let mut ctrl_rx = super::QueueDepthDrain::new(ctrl_rx, Arc::clone(&metrics));
    let mut debug_rx = super::QueueDepthDrain::new(debug_rx, Arc::clone(&metrics));
    let name = bus_config.port_name.clone();
    let timeout = Duration::from_millis(bus_config.timeout_ms);
    // 与 `BusManager` 的应答预算同源（原 #107）：「重试循环最坏耗时」不得超出
    // 上层「等应答」预算，故两处共用 DEFAULT_RETRY_* 常量。
    let retry_count = bus_config.retry_count.unwrap_or(DEFAULT_RETRY_COUNT);
    let retry_delay =
        Duration::from_millis(bus_config.retry_delay_ms.unwrap_or(DEFAULT_RETRY_DELAY_MS));
    // 下限 1：与 `south/bus/mod.rs` 的 `.max(1)` 保持一致。
    // 若为 0，`TransactionPool::with_stream(0, …)` 后每个事务都判定 `active.len() >= 0`
    // 而恒返回 Busy，该 TCP 总线会静默全线失效。
    let max_concurrent = bus_config.tcp_concurrent.unwrap_or(8).max(1);

    // S3: 重连退避序列由 bus_config.reconnect_backoff 参数化（默认 1/2/5/10/30 秒、±10% 抖动）
    let mut reconnect_failures: u32 = 0;
    // r15-SD4：由事务 task 在 `pool.submit` 成功时置位，主循环重连前消费。
    // 与「TCP 建连成功」区分——后者不足以证明设备真的可用。
    let had_successful_comm = Arc::new(AtomicBool::new(false));
    // 是否已经成功连接过：仅用于区分「首次连接」与「断线重连」，后者计入重连次数
    let mut ever_connected = false;
    // DD-09：上一轮重连是否在 connect 阶段就失败。connect 失败分支自身已 +1，
    // 下一轮入口不再重复累加；「连上过但零成功事务就掉线」则在入口计一次失败，
    // 让假在线设备的重连频率按失败次数真正退避。
    let mut connect_failed_last = false;

    // P1: 共享 pool 引用。None 表示未连接或已断开。
    // 主循环负责（重）连接与构造 pool；spawn 的 submit task 在 Disconnected/Io 时
    // 将 pool 置 None，触发主循环下次循环重连。
    let pool_slot: Arc<Mutex<Option<Arc<TransactionPool>>>> = Arc::new(Mutex::new(None));
    let mut guard = TcpTaskGuard {
        in_flight: Vec::new(),
        pool_slot: pool_slot.clone(),
        cleaned: false,
    };
    // 控制（写）指令的独立并发额度，默认 1：
    // - 写之间串行，保证同一设备的写序一致（并发写会互相覆盖）；
    // - 写事务不必等采集在途事务全部结束才开始下发（写有自己的排队位）。
    // 注意：写事务最终仍要提交到同一个 `TransactionPool` 取响应，
    // 因此它与采集仍共享 pool 的槽位上限（tcp_concurrent）；本信号量额外保证的是
    // 「写与写之间串行」以及「写不必排在在途采集之后」。
    let write_sem = Arc::new(write_gate());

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
                "modbus tcp {}: drop stale transaction (caller canceled while queued)",
                tcp_addr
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
        // P0-1 调试直发：走一条独立短连接，原样收发。
        //
        // 为什么不复用下方 pool：pool 只接受「RTU → ModbusRequest → MBAP」转换后的
        // 请求，任意原始帧（报文编辑器下发的 MBAP 帧、DL/T645 帧等）无法承载；
        // 且调试会话按契约独占该总线（采集占用时上层直接返回 bus_busy），
        // 因此额外开一条短连接不会与采集争用同一 socket 的事务号空间。
        if tx.raw {
            let mut frame_timeout = tx.timeout_ms.map(Duration::from_millis).unwrap_or(timeout);
            // B8：调试直发同样受调试预算约束；排队等待消耗的预算要在发送前重新扣除。
            if let Some(deadline) = tx.debug_deadline {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() || tx.response_tx.is_closed() {
                    let _ = tx
                        .response_tx
                        .send(Err(CollectorError::Timeout(Duration::ZERO)));
                    continue;
                }
                frame_timeout = frame_timeout.min(remaining);
            }
            let res = raw_tcp_exchange(&tcp_addr, &tx.request, frame_timeout).await;
            if tx.response_tx.send(res).is_err() {
                tracing::debug!("modbus tcp {}: raw response channel closed", tcp_addr);
            }
            continue;
        }
        // P1+S3: 懒连接 / 断线重连（带指数退避）
        // 关键修复：sleep 与 connect 移出 lock 作用域，避免持锁 await 导致主循环
        // 在指数退避期间（最长 30s）卡死，spawn 的 submit task 也无法置 pool=None。
        // 若 reader 已因 EOF/读超时退出（pool 标记 closed），即使槽位仍为 Some
        // 也必须清空并重连，避免向无人读取的旧连接无限提交事务。
        let need_reconnect = {
            let mut slot = pool_slot.lock();
            if slot.as_ref().is_some_and(|p| p.is_closed()) {
                tracing::info!(
                    "modbus tcp {}: pool closed by reader, forcing reconnect",
                    tcp_addr
                );
                *slot = None;
            }
            slot.is_none()
        };
        if need_reconnect {
            // r15-SD4：仅当上次连接真正通信过才清零；"连上即断"保留累加值。
            // DD-09：假在线（连上过、零成功事务就掉线）在这里推进一档；
            // connect 阶段失败已由下方失败分支 +1，此处不重复累加。
            let had_comm = had_successful_comm.swap(false, Ordering::Relaxed);
            if had_comm {
                reconnect_failures = advance_reconnect_backoff(reconnect_failures, true);
            } else if ever_connected && !connect_failed_last {
                reconnect_failures = advance_reconnect_backoff(reconnect_failures, false);
            }
            connect_failed_last = false;
            // S3: 重连前先 sleep 退避（不持锁）
            if reconnect_failures > 0 {
                // 统一走 delay_secs：jitter_ratio=0 时抖动项为 0，结果与 base 完全一致。
                let delay_secs = bus_config
                    .reconnect_backoff
                    .delay_secs(reconnect_failures, ReconnectBackoffConfig::time_rand01());
                let backoff = Duration::from_secs_f64(delay_secs);
                tracing::warn!(
                    "modbus tcp {} reconnect attempt {} (backoff {:?})",
                    tcp_addr,
                    reconnect_failures,
                    backoff
                );
                tokio::time::sleep(backoff).await;
            }
            // connect（不持锁，避免阻塞 spawn task 设置 pool=None）
            // Bug C14: connect 无超时——TCP SYN 被丢弃（设备掉电 / 网线半插 / 对端无响应）时
            // connect 会长期挂起（Linux 默认约 2 分钟），期间循环无法进入退避与重试，
            // 采集对该总线全线 stall。加 10s 超时，超时按 connect 失败处理走退避。
            let connected =
                match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&tcp_addr))
                    .await
                {
                    Ok(res) => res.map_err(|e| e.to_string()),
                    Err(_) => Err("connect timeout after 10s".to_string()),
                };
            match connected {
                Ok(s) => {
                    let _ = s.set_nodelay(true);
                    let pool = TransactionPool::with_stream(max_concurrent, s);
                    // 仅在赋值时短暂持锁
                    *pool_slot.lock() = Some(pool);
                    // r15-SD4：此处不再清零——建连成功不等于设备可用。
                    if ever_connected {
                        metrics.inc_bus_reconnect(&name);
                    }
                    ever_connected = true;
                    tracing::info!("modbus tcp connected to {}", tcp_addr);
                }
                Err(e) => {
                    reconnect_failures = reconnect_failures.saturating_add(1);
                    connect_failed_last = true;
                    tracing::warn!(
                        "modbus tcp connect {} failed (attempt {}): {}",
                        tcp_addr,
                        reconnect_failures,
                        e
                    );
                    // 建链失败时请求帧尚未下发：写事务属于「确定未生效」，
                    // 不能回 IoError（会被定级成 WriteUncertain 误导现场不敢重试）。
                    if tx.response_tx.send(Err(CollectorError::BusClosed)).is_err() {
                        tracing::warn!(
                            "modbus tcp {}: response channel closed (caller canceled)",
                            tcp_addr
                        );
                    }
                    continue;
                }
            }
        }

        // 取当前 pool 的 Arc clone（不持锁跨 await）
        let pool_opt = pool_slot.lock().clone();
        let pool = match pool_opt {
            Some(p) => p,
            None => {
                // 理论不可达：上面已确保 Some。兜底处理；同样未下发请求帧，按确定未生效。
                let _ = tx.response_tx.send(Err(CollectorError::BusClosed));
                continue;
            }
        };
        let pool_slot_clone = pool_slot.clone();
        let had_successful_comm = had_successful_comm.clone();
        let write_sem = write_sem.clone();
        // 取 slave_id 用于构造 RTU 响应帧
        let slave_id = tx.request.first().copied().unwrap_or(0);
        // 单次尝试超时：与 `serial_task` 同源——优先采用随事务下发的点位级/自适应
        // 超时（`BusManager` 按帧长/波特率/点位 `timeout_ms` 算好），拿不到才退回
        // 总线配置值。原实现固定用总线 `timeout`，导致点位级 `timeout_ms` 在
        // Modbus TCP 上**静默失效**：慢设备恒定 Timeout→NoReply，且调用侧的应答
        // 预算按放大的 `attempt_timeout` 推导，白等数倍时间后才拿到 NoReply，
        // 错误还被归因为「设备不应答」，误导现场排查方向。
        let attempt_timeout = tx.timeout_ms.map(Duration::from_millis).unwrap_or(timeout);

        // P1: spawn 并发处理该 tx
        // Bug-R2 防御性分析：spawn_catch_unwind 包裹的 future panic 时会被吸收，
        // 外层 future 正常 resolve——但 panic 时的栈展开会触发所有 owned 值的
        // Drop，包括 `tx.response_tx`（oneshot::Sender）。Sender drop 会让
        // 对端 `resp_rx.await` 立即返回 `RecvError` → caller 端 `mod.rs:129` 的
        // `map_err(|_| CollectorError::BusClosed)` 把它转成 `BusClosed`。
        //
        // 因此**任何 panic 路径**都不会让 caller 永久 hang——caller 至少能在
        // 自身 timeout 内拿到 `BusClosed`/`Timeout` 错误并向上汇报。
        // 当前三处显式 `response_tx.send()` 仅是为 caller 提供更精确的语义
        // （disconnected / parse_rtu 错误等），不依赖它们也能保证 caller 不挂死。
        //
        // ROI-15：写事务改用与串口侧同一套 `TxnResponder`——任务被 abort 且写帧
        // 已下发时回送 `WriteUncertain`。原实现直接 drop sender，调用方拿到
        // `BusClosed`，写路径把它等价于「明确失败、可安全重试」→ 重复写。
        let metrics_txn = metrics.clone();
        let handle = crate::engine::supervision::spawn_catch_unwind("tcp_txn", async move {
            // 写事务 = 控制优先级且禁止重发；调试读 retry_allowed=false 但优先级为 Debug，
            // 不能当成写事务上报 WriteUncertain 或标记 frame_sent。
            let is_write = !tx.retry_allowed && tx.priority == super::BusPriority::Control;
            let is_debug = tx.priority == super::BusPriority::Debug;
            let debug_deadline = tx.debug_deadline;
            // B8：调试读在提交前重新扣除等待消耗的预算；过期不再提交占用连接池槽位。
            let mut attempt_timeout = attempt_timeout;
            if let Some(deadline) = debug_deadline {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() || tx.response_tx.is_closed() {
                    let _ = tx
                        .response_tx
                        .send(Err(CollectorError::Timeout(std::time::Duration::ZERO)));
                    return;
                }
                attempt_timeout = attempt_timeout.min(remaining);
            }
            let frame_sent = Arc::clone(&tx.frame_sent);
            let mut responder = TxnResponder {
                response_tx: Some(tx.response_tx),
                frame_sent: Arc::clone(&frame_sent),
                is_write,
                metrics: metrics_txn,
            };
            // 控制（写）指令占用独立额度（默认 1）：写之间串行保证写序，
            // 且不与采集抢同一批 pool 槽位。
            let _write_permit = if tx.priority == super::BusPriority::Control {
                match write_sem.acquire().await {
                    Ok(p) => Some(p),
                    Err(_) => {
                        responder.respond(Err(CollectorError::BusClosed));
                        return;
                    }
                }
            } else {
                None
            };
            // 解析 RTU -> ModbusRequest
            let req = match parse_rtu_request(&tx.request, attempt_timeout) {
                Ok(r) => r,
                Err(e) => {
                    responder.respond(Err(e));
                    return;
                }
            };

            // retry 循环（仅对 Timeout/Busy 重试；Disconnected/Io 触发重连）
            // 修复(第二批#5)：控制事务提交时使用保留槽位，避免被整批采集挤到 Busy。
            let is_control = tx.priority == super::BusPriority::Control;
            let mut attempt: u32 = 0;
            loop {
                // B8：调试读重试循环前（以及池满等待前后）再次核对截止时间。
                if let Some(deadline) = debug_deadline {
                    if std::time::Instant::now() >= deadline {
                        responder.respond(Err(CollectorError::Timeout(std::time::Duration::ZERO)));
                        return;
                    }
                }
                // frame_sent 由 pool 在即将真正写 socket 前置位：池满等待/构造帧阶段
                // 被取消时确定未下发，不能被 TxnResponder 误报 WriteUncertain。
                let submit_fut = pool.submit_with_priority_and_sent_role(
                    req.clone(),
                    is_control,
                    is_debug,
                    is_write.then_some(frame_sent.as_ref()),
                );
                // B8：调试读的池满等待 + 等响应整体受剩余预算约束，超时后取消等待并释放槽位。
                let submit_result = if let Some(deadline) = debug_deadline {
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                    if remaining.is_zero() {
                        responder.respond(Err(CollectorError::Timeout(std::time::Duration::ZERO)));
                        return;
                    }
                    match tokio::time::timeout(remaining, submit_fut).await {
                        Ok(r) => r,
                        Err(_) => {
                            responder
                                .respond(Err(CollectorError::Timeout(std::time::Duration::ZERO)));
                            return;
                        }
                    }
                } else {
                    submit_fut.await
                };
                match submit_result {
                    Ok(pdu_resp) => {
                        // r15-SD4：一次真实事务成功才证明连接有效。
                        had_successful_comm.store(true, Ordering::Relaxed);
                        let rtu = build_rtu_response(slave_id, &pdu_resp);
                        responder.respond(Ok(rtu));
                        return;
                    }
                    Err(e)
                        if !is_debug
                            && tcp_should_retry(&e, attempt, retry_count, tx.retry_allowed) =>
                    {
                        // Timeout：只有读/采集事务才允许重发——写帧已经写到 socket，
                        // 从站可能已执行，写事务（retry_allowed=false）重发会造成重复写。
                        // Busy：事务根本没提交（本地并发池已满），未下发，写也可以重试。
                        attempt += 1;
                        tokio::time::sleep(retry_delay).await;
                    }
                    Err(TransactionError::Disconnected) | Err(TransactionError::Io(_)) => {
                        // 触发主循环重连。
                        // 修复(审查#B5)：仅当槽位仍指向本任务使用的 pool 时才清空。
                        // 旧连接上的在途事务其 Disconnected/Io 可能在数百 ms 后才返回，
                        // 此时主循环往往已重连并写入**新** pool；原实现无条件置 None，
                        // 会把刚建好的新连接一并丢弃 → 反复重连（重连风暴）。
                        // 用 Arc::ptr_eq 做连接代次校验，只清理属于本代次的 pool。
                        let mut slot = pool_slot_clone.lock();
                        if slot.as_ref().is_some_and(|p| Arc::ptr_eq(p, &pool)) {
                            *slot = None;
                        }
                        drop(slot);
                        responder.respond(Err(CollectorError::IoError("disconnected".into())));
                        return;
                    }
                    Err(e) => {
                        responder.respond(Err(map_txn_err(e)));
                        return;
                    }
                }
            }
        });
        guard.in_flight.push(handle);

        // 清理已完成的 in_flight handles（避免 Vec 无限增长）
        guard.in_flight.retain(|h| !h.is_finished());
    }

    // 正常退出（通道关闭）：调用方已全部取消，直接 abort 在途事务并关闭 pool，
    // 与修复前行为一致；置 cleaned 让 Drop 不再重复兜底。
    for h in guard.in_flight.drain(..) {
        h.abort();
    }
    let pool = pool_slot.lock().clone();
    if let Some(pool) = pool {
        pool.shutdown();
    }
    guard.cleaned = true;
    tracing::info!("modbus tcp task {} ended", name);
}

/// TCP 事务重试策略（读写差异的唯一来源）。
///
/// - `Timeout`：写事务不重发（写帧已写到 socket，从站可能已执行，重发 = 重复写）；
/// - `Busy`：事务根本没提交（并发池已满），未下发，读写都可安全重试。
pub(super) fn tcp_should_retry(
    e: &TransactionError,
    attempt: u32,
    retry_count: u32,
    retry_allowed: bool,
) -> bool {
    match e {
        TransactionError::Timeout(_) => retry_allowed && attempt < retry_count,
        TransactionError::Busy => attempt < retry_count,
        _ => false,
    }
}

/// 写通道并发额度：1。
///
/// 写与写必须串行（同一设备并发写会互相覆盖）；写与读共享同一 socket 的
/// 并发上限由单 task 主循环 + `TransactionPool` 共同保证（TCP-04/08）。
pub(super) fn write_gate() -> tokio::sync::Semaphore {
    tokio::sync::Semaphore::new(1)
}

/// 调试直发的帧尾判定空闲间隔（与串口侧 [`super::serial_task`] 同口径 50ms）。
const RAW_IDLE_GAP: Duration = Duration::from_millis(50);

/// 调试直发：与 `tcp_addr` 建一条**短连接**，原样写帧、原样收齐字节后立即断开。
///
/// 语义与 [`super::BusManager::raw_transaction`] 一致：不分帧、不校验、不重试。
/// 连接失败统一映射为 `IoError`（上层据此报 `bus_offline`），
/// 连接与读写均受 `timeout` 约束（连接额外给 5s 上限，避免 SYN 黑洞拖死调试请求）。
async fn raw_tcp_exchange(
    tcp_addr: &str,
    request: &[u8],
    timeout: Duration,
) -> Result<Vec<u8>, CollectorError> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let connect_timeout = timeout
        .max(Duration::from_millis(500))
        .min(Duration::from_secs(5));
    let mut stream = match tokio::time::timeout(connect_timeout, TcpStream::connect(tcp_addr)).await
    {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(CollectorError::IoError(e.to_string())),
        Err(_) => {
            return Err(CollectorError::IoError(format!(
                "connect timeout after {:?}",
                connect_timeout
            )))
        }
    };
    let _ = stream.set_nodelay(true);

    match tokio::time::timeout(timeout, stream.write_all(request)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(CollectorError::IoError(e.to_string())),
        Err(_) => return Err(CollectorError::Timeout(timeout)),
    }
    if let Ok(Err(e)) = tokio::time::timeout(timeout, stream.flush()).await {
        return Err(CollectorError::IoError(e.to_string()));
    }

    let mut out: Vec<u8> = Vec::new();
    let mut buf = [0u8; 256];
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline - now;
        // 已收到数据 → 只等一个静默间隔判帧尾；尚未收到 → 等满剩余时间
        let wait = if out.is_empty() {
            remaining
        } else {
            remaining.min(RAW_IDLE_GAP)
        };
        match tokio::time::timeout(wait, stream.read(&mut buf)).await {
            Ok(Ok(0)) => break, // 对端已关闭连接
            Ok(Ok(n)) => out.extend_from_slice(&buf[..n]),
            Ok(Err(e)) => return Err(CollectorError::IoError(e.to_string())),
            Err(_) => break,
        }
    }
    // 短连接用完即弃（调试语义即「一次一连接」），显式关闭避免半开堆积
    let _ = stream.shutdown().await;

    if out.is_empty() {
        Err(CollectorError::NoReply)
    } else {
        Ok(out)
    }
}

/// RTU 帧 -> ModbusRequest
/// RTU: [slave_id][fc][data...][crc_lo][crc_hi]
/// ModbusRequest.pdu = data（不含 slave_id / fc，也不含尾部 2 字节 CRC）。
fn parse_rtu_request(rtu: &[u8], deadline: Duration) -> Result<ModbusRequest, CollectorError> {
    if rtu.len() < 4 {
        return Err(CollectorError::InvalidFrame("rtu request too short".into()));
    }
    let slave_id = rtu[0];
    let function_code = rtu[1];
    // D4 修复: pdu 必须取 rtu[2..len-2]——即去掉首字节 slave_id、次字节 function_code
    // 与尾部 2 字节 CRC 后的净数据。`build_read_request` 产出
    // [slave][fc][addr_hi][addr_lo][count_hi][count_lo][crc_lo][crc_hi]，
    // 故 pdu = [addr_hi, addr_lo, count_hi, count_lo]。`build_mbap_frame` 会补回
    // [unit_id=slave][fc] 前缀，故此处既不能带入 slave/fc（否则线上 fc 重复），
    // 也不能漏掉 data 首字节（原 rtu[3..] 实现即漏掉 addr_hi，导致请求 PDU 短一字节、
    // 设备端寄存器地址/数量错位）。
    let pdu = rtu[2..rtu.len() - 2].to_vec();
    Ok(ModbusRequest {
        slave_id,
        function_code,
        pdu,
        deadline,
    })
}

/// PDU 响应 -> RTU 帧
/// 输入 pdu_resp = [fc][data...]（pool 返回的 unit_id 之后所有字节）
/// 输出 RTU = [slave_id][fc][data...][crc_lo][crc_hi]
fn build_rtu_response(slave_id: u8, pdu_resp: &[u8]) -> Vec<u8> {
    let mut rtu = Vec::with_capacity(1 + pdu_resp.len() + 2);
    rtu.push(slave_id);
    rtu.extend_from_slice(pdu_resp);
    let crc = crc16(&rtu);
    rtu.push((crc & 0xFF) as u8);
    rtu.push((crc >> 8) as u8);
    rtu
}

/// TransactionError -> CollectorError
fn map_txn_err(e: TransactionError) -> CollectorError {
    match e {
        TransactionError::Disconnected => CollectorError::IoError("disconnected".into()),
        TransactionError::Timeout(_) => CollectorError::NoReply,
        TransactionError::Malformed(s) => CollectorError::InvalidFrame(s),
        // 修复(第一批#3)：Busy 是「本地并发池已满、立即拒绝」，不是设备不应答。
        // 旧映射成 NoReply 有两个后果：
        //   1) 现场无法区分「网关带宽不足」与「设备掉线」，排障方向被带偏；
        //   2) NoReply 在 is_retryable 内，会触发无谓重试，进一步加剧池拥塞。
        // 映射为 BusBusy（刻意不可重试）后归因正确。等待时长按 0 计——
        // TransactionPool::submit 在池满时直接返回、不做排队。
        TransactionError::Busy => CollectorError::BusBusy(std::time::Duration::ZERO),
        TransactionError::Io(e) => CollectorError::IoError(e.to_string()),
        TransactionError::NotBound => CollectorError::IoError("pool not bound".into()),
    }
}

#[cfg(test)]
mod tests;
