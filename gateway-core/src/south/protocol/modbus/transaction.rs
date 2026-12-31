//! Modbus TCP 并发事务池（T2.1）
//!
//! 目标：在同一 TCP socket 上同时投递多个事务，
//! 利用 Modbus TCP transaction ID 区分响应归属。
//!
//! 性能提升：
//! - 串行模式：N 个事务总耗时 = Σ(t_i)
//! - 并发模式：N 个事务总耗时 = max(t_i) （受 max_concurrent 限制）
//!
//! 用法：
//! ```ignore
//! use gateway_core::south::protocol::modbus::transaction::{TransactionPool, ModbusRequest};
//! use tokio::net::TcpStream;
//! use std::time::Duration;
//! # async fn demo(stream: TcpStream) -> Result<(), Box<dyn std::error::Error>> {
//! let pool = TransactionPool::with_stream(8, stream);
//! let req = ModbusRequest {
//!     slave_id: 1, function_code: 3,
//!     pdu: vec![0x00, 0x00, 0x00, 0x02], deadline: Duration::from_secs(3),
//! };
//! let resp = pool.submit(req).await?;
//! # Ok(()) }
//! ```
//!
//! #8: 完整实现——pool 持有 socket 读写半边：
//! - submit: 分配 tx_id（pool.next_tx_id 原子自增）→ 注册 waiter → 写 MBAP 帧 → 等响应
//! - reader_loop: 独立任务循环读 MBAP 头 + PDU → deliver(tx_id, payload)
//! - 连接断开 → abort_all 广播 Disconnected
//!
//! 原实现缺陷：
//! - dispatch_loop 未回传 tx_id 给调用方写 socket（事实上无人写 socket，submit 永远等不到响应）
//! - rand_tx_id 用 thread_local 而非 pool.next_tx_id，多线程下事务 ID 碰撞
//!   现统一由 pool 持有 writer，submit 内部完成"分配→注册→写→等"全流程。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::{oneshot, Mutex, Notify, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::timeout;

// 子模块（从原文件拆出）：帧编解码 + reader_loop
mod frame;

// 单元测试：写路径超时 → abort_all → Disconnected 的不变式。
// 用例依赖 Linux socket 缓冲语义（tests.rs 内用文件级 `#![cfg(target_os = "linux")]` 剥离），
// 非 Linux 平台上该模块为空，不产生任何用例。
#[cfg(test)]
mod tests;

// 重导出以保持外部引用路径不变
pub(crate) use frame::build_mbap_frame;

// 本模块内部使用（with_stream spawn reader_loop）
use frame::reader_loop;

/// Modbus TCP MBAP 头（7 字节）
#[derive(Debug, Clone, Copy)]
pub struct MbapHeader {
    pub transaction_id: u16,
    pub protocol_id: u16, // 始终 0
    pub length: u16,      // 后续字节数（含 unit_id）
    pub unit_id: u8,
}

/// 单个事务的等待者：发出请求时创建，收到响应时通知
type Waiter = oneshot::Sender<Result<Vec<u8>, TransactionError>>;

/// 在途事务：等待者 + 该事务的期望从站地址。
///
/// `slave_id` 用来校验响应 MBAP 的 unit_id。Modbus TCP 里 tx_id 决定归属，
/// 但多从站共用一个 TCP 网关时，网关串帧（把 A 的响应回了 B 的 tx_id）只能
/// 靠 unit_id 发现；不校验就会把 A 的数据当成 B 的读数写进快照。
#[derive(Debug)]
struct PendingTx {
    reply: Waiter,
    /// 请求里的从站地址，响应的 unit_id 必须与之一致
    slave_id: u8,
}

/// 在途事务取消清理守卫。
///
/// `submit_with_priority` 在等待响应/写锁期间可能被调用方 drop（例如调度组超时
/// 直接 drop 整批 `read_batch` future）。此前 waiter 会永久留在 `active` 表中：
/// 槽位不释放、`max_concurrent` 被占满后后续事务恒 Busy，且晚到响应还会写到已取消
/// 事务的 tx_id 上。这里在 Drop 中异步移除残留 waiter 并唤醒槽位等待者。
struct PendingTxGuard {
    active: Arc<Mutex<HashMap<u16, PendingTx>>>,
    slot_freed: Arc<Notify>,
    tx_id: u16,
}

impl Drop for PendingTxGuard {
    fn drop(&mut self) {
        let active = self.active.clone();
        let slot_freed = self.slot_freed.clone();
        let tx_id = self.tx_id;
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                if active.lock().await.remove(&tx_id).is_some() {
                    slot_freed.notify_waiters();
                    slot_freed.notify_one();
                }
            });
        } else if let Ok(mut active) = active.try_lock() {
            if active.remove(&tx_id).is_some() {
                slot_freed.notify_waiters();
                slot_freed.notify_one();
            }
        }
    }
}

/// 池满时等待槽位释放的上限。
///
/// 取 50ms：足够消化「上一批响应刚好到达」这类瞬时拥塞（一次往返量级），
/// 又不会把本次事务「写 socket + 等响应」的预算吃光（实际还会再取
/// `min(50ms, 本次截止时间/4)`）。
const SLOT_WAIT_MAX: Duration = Duration::from_millis(50);

/// 事务请求
#[derive(Clone)]
pub struct ModbusRequest {
    pub slave_id: u8,
    pub function_code: u8,
    /// PDU 数据（不含 function_code，由 function_code 字段单独提供）
    pub pdu: Vec<u8>,
    pub deadline: Duration,
}

/// 事务错误
#[derive(Debug, thiserror::Error)]
pub enum TransactionError {
    #[error("connection lost")]
    Disconnected,
    #[error("timeout after {0:?}")]
    Timeout(Duration),
    #[error("response malformed: {0}")]
    Malformed(String),
    #[error("max concurrent limit reached")]
    Busy,
    #[error("io: {0}")]
    Io(std::io::Error),
    #[error("pool not bound to a socket")]
    NotBound,
}

/// 事务池：管理所有在途事务，并持有 TCP socket 的读写半边。
///
/// #8: 完整实现 submit→write→wait→deliver 全流程。
/// - `new(max)`: 仅创建 waiter 注册表，不绑定 socket（submit 返回 NotBound）。
///   用于诊断/占位；真正采集应使用 `with_stream`。
/// - `with_stream(max, stream)`: 绑定 TCP 流，split 出读写半边，
///   writer 用 Mutex 串行化整帧写，reader 单独 spawn 循环读。
pub struct TransactionPool {
    max_concurrent: usize,
    /// 为控制（写）事务保留的槽位数。
    ///
    /// 修复(第二批#5)：普通事务的准入上限是 `max_concurrent - reserved_control`，
    /// 控制事务仍可用满 `max_concurrent`。这样即使 8 个采集事务把普通额度占满，
    /// 写指令也始终有槽位可用，不会因为「池满」被立即拒绝。
    /// 只做「保证有位置」，不改变 socket 上真正的并发上限。
    reserved_control: usize,
    /// 为调试读保留的槽位数（普通采集并发上限会扣掉它）。
    reserved_debug: usize,
    /// 调试读单飞闸门：同一连接池最多 1 笔调试事务在途，避免调试批量/多标签并发打满池。
    debug_gate: Arc<Semaphore>,
    next_tx_id: AtomicU16,
    active: Arc<Mutex<HashMap<u16, PendingTx>>>,
    /// 写半边。None 表示未绑定 socket（new 构造）。
    /// 所有 submit 共用此 writer，Mutex 保证一次写一整帧 MBAP，避免半帧交错。
    writer: Option<Arc<Mutex<tokio::net::tcp::OwnedWriteHalf>>>,
    /// reader 任务句柄，shutdown 时 abort
    reader_handle: parking_lot::Mutex<Option<JoinHandle<()>>>,
    /// reader 退出信号
    shutdown: Arc<Notify>,
    /// 槽位释放信号：事务结束（响应到达 / 超时 / 写失败 / 连接断开）时通知等待者。
    ///
    /// 配合 [`TransactionPool::acquire_slot`] 的短等待退避：池满时先等一个槽位，
    /// 而不是立刻返回 Busy 让调用方整笔失败。
    slot_freed: Arc<Notify>,
    /// reader 退出/连接断开后置位：后续 submit 立即返回 Disconnected，
    /// 由 tcp_task 清空 pool_slot 触发重连，避免旧 pool 永久滞留。
    closed: AtomicBool,
}

// 控制事务保留槽位的公式统一放在 `south::bus::reserved_control_slots`：
// 采集侧的并发信号量（`BusManager::read_concurrency`）必须用同一份公式，
// 否则两侧上限不一致，多出来的并发会提交即 Busy（P0-1）。
use crate::south::bus::{reserved_control_slots, reserved_debug_slots};

impl TransactionPool {
    /// 仅创建 waiter 注册表，不绑定 socket。
    /// 适用于初始化/测试；submit 会立即返回 NotBound。
    pub fn new(max_concurrent: usize) -> Arc<Self> {
        Arc::new(Self {
            max_concurrent,
            reserved_control: reserved_control_slots(max_concurrent),
            reserved_debug: reserved_debug_slots(max_concurrent),
            debug_gate: Arc::new(Semaphore::new(1)),
            next_tx_id: AtomicU16::new(1),
            active: Arc::new(Mutex::new(HashMap::new())),
            writer: None,
            reader_handle: parking_lot::Mutex::new(None),
            shutdown: Arc::new(Notify::new()),
            slot_freed: Arc::new(Notify::new()),
            closed: AtomicBool::new(false),
        })
    }

    /// 绑定 TCP 流构造事务池：split 读写半边，spawn reader_loop。
    pub fn with_stream(max_concurrent: usize, stream: TcpStream) -> Arc<Self> {
        let (read_half, write_half) = stream.into_split();
        let active: Arc<Mutex<HashMap<u16, PendingTx>>> = Arc::new(Mutex::new(HashMap::new()));
        let shutdown = Arc::new(Notify::new());

        let pool = Arc::new(Self {
            max_concurrent,
            reserved_control: reserved_control_slots(max_concurrent),
            reserved_debug: reserved_debug_slots(max_concurrent),
            debug_gate: Arc::new(Semaphore::new(1)),
            next_tx_id: AtomicU16::new(1),
            active: active.clone(),
            writer: Some(Arc::new(Mutex::new(write_half))),
            reader_handle: parking_lot::Mutex::new(None),
            shutdown: shutdown.clone(),
            slot_freed: Arc::new(Notify::new()),
            closed: AtomicBool::new(false),
        });

        // 启动 reader loop：读到响应按 tx_id 路由，断开则 abort_all
        let pool_for_reader = pool.clone();
        let handle =
            crate::engine::supervision::spawn_catch_unwind("modbus_reader_loop", async move {
                reader_loop(read_half, pool_for_reader, shutdown).await;
            });
        *pool.reader_handle.lock() = Some(handle);

        pool
    }

    pub fn max_concurrent(&self) -> usize {
        self.max_concurrent
    }

    /// 提交一个事务：分配 tx_id → 注册 waiter → 写 MBAP 帧 → 等响应。
    ///
    /// #8: 这是原 dispatch_loop + rand_tx_id 缺失逻辑的完整实现：
    /// - tx_id 由 pool.next_tx_id 原子自增（跨线程唯一，不再 thread_local 碰撞）
    /// - 写 socket 由 pool 持有的 writer 完成（原实现无人写 socket）
    /// - 响应由独立 reader_loop 经 deliver 路由回来
    pub async fn submit(&self, request: ModbusRequest) -> Result<Vec<u8>, TransactionError> {
        self.submit_with_priority(request, false).await
    }

    /// 带优先级提交：`control=true` 时可使用包含保留槽在内的全部容量。
    ///
    /// 修复(第二批#5)：普通事务的准入上限收紧到 `max_concurrent - reserved_control`，
    /// 使写指令永远有位置可用（此前 8 个采集在途时写会直接拿到 Busy）。
    ///
    /// 修复(第四批#1)：池满时先做**短等待退避**（`acquire_slot`），
    /// 而不是立刻返回 Busy 让整笔事务失败。瞬时拥塞（上一批响应刚好到达）
    /// 是常态，直接失败等于把可恢复的瞬时问题变成硬错误。
    pub async fn submit_with_priority(
        &self,
        request: ModbusRequest,
        control: bool,
    ) -> Result<Vec<u8>, TransactionError> {
        self.submit_with_priority_and_sent(request, control, None)
            .await
    }

    /// 同 [`Self::submit_with_priority`]，并可选地在真正开始写 socket 前把
    /// `frame_sent` 置 true。
    ///
    /// 写事务用于区分「在池满等待/构造帧阶段被取消（确定未下发）」与
    /// 「已开始写帧后被取消（结果未知，需 WriteUncertain）」，避免提前置位
    /// 把确定未发送的写误报为不确定。
    pub async fn submit_with_priority_and_sent(
        &self,
        request: ModbusRequest,
        control: bool,
        frame_sent: Option<&AtomicBool>,
    ) -> Result<Vec<u8>, TransactionError> {
        self.submit_with_priority_and_sent_role(request, control, false, frame_sent)
            .await
    }

    /// 同 [`Self::submit_with_priority_and_sent`]，并区分调试读（B7）。
    ///
    /// 调试读：
    /// - 同池单飞（`debug_gate` 仅 1 permit），避免多标签/批量并发打满连接池；
    /// - 可使用普通采集额度之外的保留调试槽（`max_concurrent - reserved_control`），
    ///   但不占用控制写保留槽；普通采集准入上限相应扣掉 `reserved_debug`。
    pub async fn submit_with_priority_and_sent_role(
        &self,
        request: ModbusRequest,
        control: bool,
        debug: bool,
        frame_sent: Option<&AtomicBool>,
    ) -> Result<Vec<u8>, TransactionError> {
        if self.is_closed() {
            return Err(TransactionError::Disconnected);
        }
        // 调试读单飞：同一连接池最多 1 笔调试事务在途；permit 随 future 结束/取消释放。
        let _debug_permit = if debug {
            Some(
                self.debug_gate
                    .clone()
                    .acquire_owned()
                    .await
                    .map_err(|_| TransactionError::Disconnected)?,
            )
        } else {
            None
        };
        let writer = self
            .writer
            .as_ref()
            .ok_or(TransactionError::NotBound)?
            .clone();

        // 1. 容量检查 + 分配 tx_id + 注册 waiter（持锁内完成，避免超卖）
        //    池满时最多等待 SLOT_WAIT_MAX，且不超过本次事务截止时间的 1/4，
        //    避免等待把后续「写 + 等响应」的预算吃光。
        let wait_budget = SLOT_WAIT_MAX.min(request.deadline / 4);
        let (tx_id, reply_rx) = if debug {
            self.acquire_slot_role(control, true, wait_budget, request.slave_id)
                .await?
        } else {
            self.acquire_slot(control, wait_budget, request.slave_id)
                .await?
        };
        // 取消安全：后续任意 await 点被 drop 时回收 waiter 与槽位；正常路径
        // 已移除 waiter，Drop 中 remove 返回 None 不会重复释放。
        let _pending_guard = PendingTxGuard {
            active: self.active.clone(),
            slot_freed: self.slot_freed.clone(),
            tx_id,
        };

        // 2. 构造 MBAP 帧
        // C20: 帧构造可能失败（PDU > 253 字节），原实现用 `?` 直接返回，但此时
        // waiter 已插入 active 表且从未被移除——容量槽位永久泄漏。重复出现后
        // active.len() 长期 >= max_concurrent，pool 对所有后续事务恒返回 Busy，
        // 该 TCP 总线采集全线失效且不可自愈。失败时必须回收刚登记的 waiter。
        let frame = match build_mbap_frame(tx_id, &request) {
            Ok(f) => f,
            Err(e) => {
                self.active.lock().await.remove(&tx_id);
                self.release_slot();
                return Err(e);
            }
        };

        // 用户 deadline + 网络开销，写与等响应共用同一口径
        let total = request_modbus_deadline(request.deadline);

        // 3. 写 socket（整帧原子写，Mutex 串行化）
        // 修复(C-1)：写路径原先完全没有超时。对端不读（设备掉电但仍持有连接、
        // 中间设备半开、内核发送缓冲被填满）时 `write_all` 会永久 pending，并且
        // 会一直占着 writer Mutex——同 pool 上后续所有 submit 都卡在
        // `writer.lock().await`；此时又不会返回 Disconnected/Io，总线主循环的
        // "清空 pool_slot 触发重连" 逻辑也不会执行，连接假装健康、永不重连，
        // 最终整组采集卡死且只能重启进程恢复。
        // 现给写路径补超时：写不出去说明这条 socket 已不可用，作废全部在途事务
        // 并返回 Disconnected，交由 tcp_task 置空 pool 并重连。
        {
            let mut w = writer.lock().await;
            // 拿到写锁后先确认本事务仍有效：若前面的写超时已 abort_all() 作废了
            // 全部在途事务，这里必须立刻退出，不能再往一个已知坏掉的 socket 写。
            // 否则每个排队者都会各自再等一个 `total`，尾延迟 = 队列长度 × timeout
            // （对端不读时，数百个在途事务会让整条总线停摆数十秒）。
            if !self.active.lock().await.contains_key(&tx_id) {
                return Err(TransactionError::Disconnected);
            }
            if let Some(flag) = frame_sent {
                // 仅在确认本事务仍有效、即将真正写 socket 时置位。
                flag.store(true, Ordering::SeqCst);
            }
            match timeout(total, w.write_all(&frame)).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    // 写失败：移除 waiter 避免泄漏槽位
                    self.active.lock().await.remove(&tx_id);
                    self.release_slot();
                    return Err(TransactionError::Io(e));
                }
                Err(_) => {
                    // 先释放本事务自身槽位（abort_all 只对「其它被作废事务」触发释放；
                    // 若当前仅此一笔在途 count=0，不先释放会让等待槽位者白等直到超时）。
                    if self.active.lock().await.remove(&tx_id).is_some() {
                        self.release_slot();
                    }
                    // P2-2：写卡住说明对端不再读（掉电但连接未断 / 中间设备半开 /
                    // 内核发送缓冲被填满），只能作废全部在途事务并重连。
                    // 这条日志是现场解释「为什么整条总线闪断一轮采集」的唯一依据，
                    // 必须写明触发原因、超时值与被连带作废的事务数。
                    let aborted = self.abort_all().await;
                    tracing::warn!(
                        "modbus tcp: write stalled > {:?} (peer not draining socket), \
                         aborting {} in-flight transaction(s) and forcing reconnect",
                        total,
                        aborted
                    );
                    return Err(TransactionError::Disconnected);
                }
            }
        }

        // 4. 等响应（用户 deadline + 网络开销）
        match timeout(total, reply_rx).await {
            Ok(Ok(resp)) => resp,
            Ok(Err(_)) => {
                // waiter 被 abort_all 撤销（连接断开）→ 视为断连
                Err(TransactionError::Disconnected)
            }
            Err(_) => {
                // 超时：移除 waiter 防止后续晚到响应顶替他人
                self.active.lock().await.remove(&tx_id);
                self.release_slot();
                Err(TransactionError::Timeout(request.deadline))
            }
        }
    }

    /// 分配下一个 transaction ID（原子自增，跨线程唯一）。
    /// #8: 替代原 thread_local rand_tx_id。跳过 0（部分实现把 0 当无事务）。
    pub fn next_tx_id(&self) -> u16 {
        loop {
            let v = self.next_tx_id.fetch_add(1, Ordering::Relaxed);
            if v != 0 {
                return v;
            }
        }
    }

    /// 申请一个并发槽位并注册 waiter；池满时做短等待退避。
    ///
    /// 修复(第四批#1)：原实现池满即返回 `Busy`，把「瞬时拥塞」变成硬失败。
    /// 现在最多等待 `wait_budget`：
    /// - 等到槽位 → 正常提交（绝大多数瞬时拥塞在这一步被消化）；
    /// - 等不到 → 仍返回 `Busy`，由上层按既有语义重试/报「总线忙」。
    ///
    /// 等待登记顺序：先建 `notified` 未来再检查容量，避免「检查到有槽位之后、
    /// 真正 await 之前」发生的释放被漏掉（Notify 的 permit 语义可兜底）。
    pub(crate) async fn acquire_slot(
        &self,
        control: bool,
        wait_budget: Duration,
        slave_id: u8,
    ) -> Result<(u16, oneshot::Receiver<Result<Vec<u8>, TransactionError>>), TransactionError> {
        self.acquire_slot_role(control, false, wait_budget, slave_id)
            .await
    }

    /// 带角色（控制/调试/普通）的槽位准入。
    ///
    /// - 控制：可用满 `max_concurrent`；
    /// - 调试：可用 `max_concurrent - reserved_control`（含保留调试槽，不占控制槽）；
    /// - 普通采集：只能用 `max_concurrent - reserved_control - reserved_debug`。
    pub(crate) async fn acquire_slot_role(
        &self,
        control: bool,
        debug: bool,
        wait_budget: Duration,
        slave_id: u8,
    ) -> Result<(u16, oneshot::Receiver<Result<Vec<u8>, TransactionError>>), TransactionError> {
        let limit = if control {
            self.max_concurrent
        } else if debug {
            self.max_concurrent.saturating_sub(self.reserved_control)
        } else {
            self.max_concurrent
                .saturating_sub(self.reserved_control)
                .saturating_sub(self.reserved_debug)
        }
        .max(1);
        let deadline = tokio::time::Instant::now() + wait_budget;
        loop {
            let notified = self.slot_freed.notified();
            tokio::pin!(notified);
            {
                let mut active = self.active.lock().await;
                if self.is_closed() {
                    return Err(TransactionError::Disconnected);
                }
                if active.len() < limit {
                    // 跳过 0，并跳过仍在途的 tx_id：u16 回绕时若与未完成事务撞号，
                    // 后到响应会被 deliver 路由到错误事务（甚至错误从站）。
                    let tx_id = loop {
                        let id = self.next_tx_id();
                        if !active.contains_key(&id) {
                            break id;
                        }
                    };
                    let (reply_tx, reply_rx) = oneshot::channel();
                    active.insert(
                        tx_id,
                        PendingTx {
                            reply: reply_tx,
                            slave_id,
                        },
                    );
                    return Ok((tx_id, reply_rx));
                }
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(TransactionError::Busy);
            }
            // 等一个槽位释放通知；超时则放弃等待（上面循环再判一次容量）
            if timeout(remaining, notified).await.is_err() {
                return Err(TransactionError::Busy);
            }
        }
    }

    /// 槽位释放通知：唤醒等待中的提交者。
    ///
    /// 同时用 `notify_waiters`（唤醒已在等待的）与 `notify_one`（留一个 permit
    /// 给稍后才进入等待的提交者），避免「释放发生在检查与 await 之间」被漏掉。
    fn release_slot(&self) {
        self.slot_freed.notify_waiters();
        self.slot_freed.notify_one();
    }

    /// 把收到的响应路由到对应的 waiter。reader_loop 调用。
    ///
    /// 附带校验 MBAP 的 `unit_id` 是否等于该事务请求的从站地址：tx_id 只保证
    /// 「回的是我们发起的」，不能保证「回的是我们要的那个从站」。多从站共享
    /// TCP 网关时，网关串帧会让 A 的寄存器值落到 B 的点位上——一次错误读数
    /// 比一次超时更难发现。不匹配只让**本条**事务失败（连接本身仍可用），
    /// 因为 tx_id 命中了，说明链路和协议序都正常，问题在被控端/网关实现。
    pub async fn deliver(&self, tx_id: u16, unit_id: u8, payload: Vec<u8>) {
        if let Some(pending) = self.active.lock().await.remove(&tx_id) {
            self.release_slot();
            if pending.slave_id != unit_id {
                tracing::warn!(
                    "modbus tcp: unit_id mismatch on tx_id {}: expected {}, got {}",
                    tx_id,
                    pending.slave_id,
                    unit_id
                );
                let _ = pending.reply.send(Err(TransactionError::Malformed(format!(
                    "unit_id mismatch: expected {}, got {}",
                    pending.slave_id, unit_id
                ))));
                return;
            }
            let _ = pending.reply.send(Ok(payload));
        }
    }

    /// 把错误广播给所有 waiter（连接断开时调用），返回被作废的事务数。
    /// 同时标记 pool 已关闭，阻止后续 submit 继续写入已失效连接。
    pub async fn abort_all(&self) -> usize {
        self.closed.store(true, Ordering::SeqCst);
        let mut active = self.active.lock().await;
        let waiters: Vec<_> = active.drain().collect();
        drop(active);
        let count = waiters.len();
        for (_, pending) in waiters {
            let _ = pending.reply.send(Err(TransactionError::Disconnected));
        }
        if count > 0 {
            self.release_slot();
        }
        count
    }

    /// 当前在途事务数
    pub async fn active_count(&self) -> usize {
        self.active.lock().await.len()
    }

    /// reader 已退出/连接已失效：后续 submit 立即失败，tcp_task 据此重建 pool。
    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub(crate) fn mark_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// 停止 reader loop（abort handle + notify）。
    pub fn shutdown(&self) {
        self.mark_closed();
        if let Some(h) = self.reader_handle.lock().take() {
            h.abort();
        }
        self.shutdown.notify_waiters();
    }
}

impl Drop for TransactionPool {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// 给定 deadline + 网络开销，得到总超时
fn request_modbus_deadline(user_deadline: Duration) -> Duration {
    user_deadline + Duration::from_millis(50)
}

#[cfg(test)]
mod cancel_tests {
    use super::*;
    use tokio::net::TcpListener;

    /// reader 退出（对端 EOF）后 pool 必须标记 closed，后续 submit 立即返回 Disconnected，
    /// 让 tcp_task 清空 pool_slot 并重连，而不是向无人读取的旧连接继续提交直至超时。
    #[tokio::test]
    async fn reader_exit_marks_pool_closed_and_submit_returns_disconnected() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            drop(stream); // 立即关闭，触发客户端 reader EOF
        });
        let stream = TcpStream::connect(addr).await.expect("connect");
        let pool = TransactionPool::with_stream(1, stream);
        for _ in 0..100 {
            if pool.is_closed() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(pool.is_closed(), "reader EOF 后 pool 必须标记 closed");
        let req = ModbusRequest {
            slave_id: 1,
            function_code: 3,
            pdu: vec![0, 0, 0, 1],
            deadline: Duration::from_secs(5),
        };
        let res = tokio::time::timeout(Duration::from_millis(500), pool.submit(req))
            .await
            .expect("submit 不得挂起")
            .expect_err("closed pool 的 submit 必须失败");
        assert!(
            matches!(res, TransactionError::Disconnected),
            "closed pool 应返回 Disconnected，实际: {res:?}"
        );
        server.await.expect("server join");
    }

    /// 调度组超时会 drop 掉整个批量读取 future；被取消的 submit 必须回收 waiter 与槽位，
    /// 否则 active 表永久占满、TCP 总线后续事务恒 Busy。
    #[tokio::test]
    async fn cancelled_submit_releases_waiter_and_slot() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.expect("accept");
            std::future::pending::<()>().await;
        });
        let stream = TcpStream::connect(addr).await.expect("connect");
        let pool = TransactionPool::with_stream(1, stream);
        let req = || ModbusRequest {
            slave_id: 1,
            function_code: 3,
            pdu: vec![0, 0, 0, 1],
            deadline: Duration::from_secs(5),
        };

        // 服务端不回包，submit 挂在等响应上，被外层 timeout 取消（等价调度组超时）
        let cancelled = tokio::time::timeout(Duration::from_millis(50), pool.submit(req())).await;
        assert!(cancelled.is_err(), "请求应仍等待响应时被取消");
        for _ in 0..50 {
            if pool.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            pool.active_count().await,
            0,
            "被取消的 submit 必须移除 active waiter 并释放槽位"
        );

        // 容量已恢复：再次提交应能重新占用槽位（然后同样取消清理）
        let cancelled2 = tokio::time::timeout(Duration::from_millis(50), pool.submit(req())).await;
        assert!(cancelled2.is_err());
        for _ in 0..50 {
            if pool.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(pool.active_count().await, 0, "第二次取消后槽位仍应释放");
        server.abort();
    }

    /// 池满返回 Busy（未开始写 socket）时 frame_sent 必须保持 false，
    /// 否则写事务取消时会被误报为 WriteUncertain。
    #[tokio::test]
    async fn busy_submit_does_not_mark_frame_sent() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.expect("accept");
            std::future::pending::<()>().await;
        });
        let stream = TcpStream::connect(addr).await.expect("connect");
        let pool = TransactionPool::with_stream(1, stream);
        let req = |deadline| ModbusRequest {
            slave_id: 1,
            function_code: 6,
            pdu: vec![0, 1, 0, 1],
            deadline,
        };

        // 占满唯一槽位（服务端不回包）
        let first_pool = pool.clone();
        let first = tokio::spawn(async move {
            first_pool
                .submit(req(Duration::from_secs(5)))
                .await
                .map(|_| ())
        });
        for _ in 0..50 {
            if pool.active_count().await == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(pool.active_count().await, 1);

        let sent = Arc::new(AtomicBool::new(false));
        let res = pool
            .submit_with_priority_and_sent(
                req(Duration::from_millis(20)),
                true,
                Some(sent.as_ref()),
            )
            .await;
        assert!(matches!(res, Err(TransactionError::Busy)), "{res:?}");
        assert!(
            !sent.load(Ordering::SeqCst),
            "池满 Busy 未下发写帧，frame_sent 不得置位"
        );
        first.abort();
        server.abort();
    }
}
