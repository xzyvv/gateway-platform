//! PubAck 槽位登记 / 对账与断连收尾。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），行为不变。

use std::collections::VecDeque;
use std::sync::Arc;

use tokio::sync::{oneshot, Notify};

/// 待确认发布槽位（P1-4 修复）。
///
/// 每个 QoS1 publish 在发出**之前**登记一个槽位，PubAck 到达时按 FIFO
/// 顺序 pop_front 找回对应 sender。`ack_id` 是本槽位的进程内唯一编号，
/// 用于超时/失败路径**按身份**移除槽位（而非盲 pop_front），避免误删
/// FIFO 中其它批次的槽位；被移除槽位若仍有迟到的 PubAck 在飞，由
/// `orphan_acks` 计数对账消化（见 `reconcile_puback`）。
pub(crate) struct PendingAckSlot {
    pub(crate) ack_id: u64,
    pub(crate) data_id: i64,
    pub(crate) tx: oneshot::Sender<()>,
}

/// 生成下一个槽位 ack_id（进程内唯一递增，从 1 开始）。
pub(crate) fn next_ack_id(gen: &std::sync::atomic::AtomicU64) -> u64 {
    gen.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .wrapping_add(1)
}

/// 按 ack_id 定位移除槽位（P1-4 修复：替代盲 pop_front）。
///
/// 返回 `true` 表示槽位确实存在并被移除——此时 publish 已发出但 PubAck
/// 尚未到达，迟到的 PubAck 必须由 `orphan_acks` 计数对账消化，否则会
/// 偷走 FIFO 头部（后续批次的真实 ack 槽位），造成假确认 → 数据未送达
/// 却被 ack 删除。返回 `false` 表示槽位已不存在（例如 PubAck 已先于
/// 超时到达并正常 pop_front），调用方**不应**递增孤儿计数。
pub(crate) fn remove_slot_by_ack_id(
    pending_ack: &Arc<parking_lot::Mutex<VecDeque<PendingAckSlot>>>,
    ack_id: u64,
) -> bool {
    let mut q = pending_ack.lock();
    match q.iter().position(|s| s.ack_id == ack_id) {
        Some(pos) => {
            q.remove(pos);
            true
        }
        None => false,
    }
}

/// P1-14：按 ack_id 移除槽位并在**同一把队列锁内**递增 orphan 计数。
///
/// 旧实现先 `remove_slot_by_ack_id` 再单独 `orphan_acks.fetch_add(1)`，两步之间
/// 迟到 PubAck 可被 `reconcile_puback` 当作正常 ack pop_front，造成孤儿计数
/// 永久 +1、后续真实 PubAck 全被吞掉的错位。现与 `reconcile_puback` 共用队列锁，
/// 保证「移除槽位」与「孤儿计数」对 PubAck 对账是原子的。
pub(crate) fn remove_slot_and_count_orphan(
    pending_ack: &Arc<parking_lot::Mutex<VecDeque<PendingAckSlot>>>,
    orphan_acks: &std::sync::atomic::AtomicU64,
    ack_id: u64,
) -> bool {
    let mut q = pending_ack.lock();
    match q.iter().position(|s| s.ack_id == ack_id) {
        Some(pos) => {
            q.remove(pos);
            orphan_acks.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/// 断连 / 事件循环出错时清空 pending_ack 槽位（避免僵尸槽位永久滞留）。
///
/// 背景：rumqttc `clean_session=true` 下断线时未完成的 inflight 会被
/// 客户端丢弃，broker 端 PubAck 不再到达。`publish_raw` 透传路径的槽位
/// 现在由发布成功后的超时任务回收（F9），但断线时仍可能残留；
/// `publish_batch` 的槽位若也卡在 inflight 中，断线后同样永无 PubAck。
/// 这些槽位若不主动清空会：
///   1. 无界增长（数月运行内存爆）
///   2. 永久占住 FIFO 头，重连后 `reconcile_puback` pop_front 拿到的是
///      僵尸槽位的旧 sender，真实批次的槽位得不到 signal → 超时 → release
///      → 重复投递
///
/// 取向：清空 = at-least-once 重复优于死锁。断线后真实未送达数据由
/// outbox 持久化保留（`replay_pending_outbox` 在 ConnAck 成功路径触发），
/// 重连后会重投，broker 端去重由上游业务保证。
///
/// 顺带把 orphan_acks 计数一并清零，防止重连后对账基线错位。
// 编译器对 `pub(super) fn` + 跨模块同名路径调用的 dead_code 判定会漏报
// （event_loop.rs 通过 super::* 路径引用），加 allow 避免误报。
#[allow(dead_code)]
pub(crate) fn fail_all_pending(
    pending_ack: &PendingAckQueue,
    orphan_acks: &std::sync::atomic::AtomicU64,
) -> usize {
    let mut q = pending_ack.lock();
    let dropped = q.len();
    q.clear();
    orphan_acks.store(0, std::sync::atomic::Ordering::Relaxed);
    dropped
}

/// r41-MQTT1：连接丢失（收到 `Disconnect` / 事件循环 `poll()` 出错）的统一收尾。
///
/// 完成两件事：
/// 1. `connected = false`——立即对外反映断连。旧实现只在 `Disconnect` 分支置 false，
///    网络掉线走的 `Err` 分支遗漏了这一步：长时间无 `Disconnect` 事件时
///    `is_connected()` 会在整段重连期间持续误报在线（连接器健康 / `publish_raw` /
///    `publish_bypass_queue` 的门控因此失真）。把两个分支收敛到本函数杜绝再次漂移。
/// 2. 清空 pending 槽位并清零 orphan 对账基线（见 [`fail_all_pending`]）。
///
/// 返回被清空的槽位数。
pub(crate) fn mark_disconnected(
    pending_ack: &PendingAckQueue,
    orphan_acks: &std::sync::atomic::AtomicU64,
    connected: &std::sync::atomic::AtomicBool,
) -> usize {
    connected.store(false, std::sync::atomic::Ordering::Relaxed);
    fail_all_pending(pending_ack, orphan_acks)
}

/// r46-MQTT1：ConnAck 成功（clean_session 新建会话）时的统一收尾。
///
/// 置 `connected=true`，并**重置孤儿对账基线**、防御性清空残留槽位（正常情况下
/// ConnAck 成功时 pending 已在上一次断连被清空，此处仅兜底）。
///
/// 为什么必须重置 orphan：连接失败期间（ConnAck 被拒 / broker 不可用）登记或
/// 超时移除的发布永远等不到 PubAck，其 `orphan_acks++` **没有 Disconnect 事件
/// 来清零**（故障期事件循环只反复收到 ConnAck 被拒，历史实现未收敛到
/// [`mark_disconnected`]）。这条陈旧基线若不清理，重连成功后**每个真实 PubAck
/// 都会被当作孤儿消化** → 头部槽位永不确认 → 超时重发 → 每条消息永久重复投递
/// （计费口径翻倍）。clean_session=true 下新会话不携带旧 inflight，旧连接 socket
/// 已关闭、旧 ack 不可能串到新连接，故此处清零绝对安全。
///
/// 返回被清空的残留槽位数。
pub(crate) fn mark_connected_fresh_session(
    pending_ack: &PendingAckQueue,
    orphan_acks: &std::sync::atomic::AtomicU64,
    connected: &std::sync::atomic::AtomicBool,
) -> usize {
    connected.store(true, std::sync::atomic::Ordering::Relaxed);
    fail_all_pending(pending_ack, orphan_acks)
}

/// r48-MQTT1：可存储的关停等待（对齐 `engine::shutdown::ShutdownToken::wait`
/// 的 Bug 159 修复模式）。
///
/// 纯 `Notify::notify_waiters()` 在「无 waiter 正挂起」时会**丢失通知**：
/// `stop()` / 热重载期间，事件循环常阻塞在 `eventloop.poll()`、发布循环常阻塞在
/// `publish_batch()`（PubAck 超时最长 `ack_timeout`，默认 10s）。此刻 stop() 的
/// `notify_waiters()` 既无 waiter 可唤醒、也不存储许可 → 两个后台任务漏停：
///   1. 事件循环继续 `poll()`、发布循环继续上报；
///   2. `stop()` 只能等满 5s 超时后放弃，旧客户端在 reload 后仍持有同一
///      `client`/`queue` 继续 publish/subscribe → 重复上报 + 任务泄漏。
///
/// 修复：结合 `stopping` 标志——先 `enable()` 立即注册 waiter，再复查标志，
/// 覆盖「置位与注册之间」的时间窗口（与本仓库 `platform/ntp.rs`（Bug T10）、
/// `engine/shutdown.rs`（Bug 159）完全一致的写法，避免再次漂移）。
pub(crate) async fn wait_shutdown(shutdown: &Notify, stopping: &std::sync::atomic::AtomicBool) {
    use std::sync::atomic::Ordering;
    if stopping.load(Ordering::SeqCst) {
        return;
    }
    let notified = shutdown.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if stopping.load(Ordering::SeqCst) {
        return;
    }
    notified.await;
}

/// PubAck 到达时的对账决策（P1-4 修复，纯函数便于测试）。
///
/// rumqttc 0.24 不暴露 packet_id，无法把 PubAck 与槽位严格映射，只能
/// 依赖 FIFO。超时/失败路径按 ack_id 移除槽位时会递增 `orphan_acks`
/// （该 publish 可能已到达 broker，PubAck 只是迟到）。迟到的 PubAck
/// 到达时若 orphan>0，说明它属于已被移除的槽位——减一并跳过 pop_front；
/// 否则正常 pop_front 并投递 sender。
///
/// 取向：宁可重复（at-least-once）不可丢数据。若孤儿计数误判，后果是
/// 某槽位多等一个周期后超时重发，而不是丢数据。
pub(crate) fn reconcile_puback(
    pending_ack: &Arc<parking_lot::Mutex<VecDeque<PendingAckSlot>>>,
    orphan_acks: &std::sync::atomic::AtomicU64,
) -> Option<PendingAckSlot> {
    // P1-14：先持队列锁再读写 orphan，与 remove_slot_and_count_orphan 串行化，
    // 消除「刚移除槽位 / 迟到 ack」之间的窗口竞态。
    let mut q = pending_ack.lock();
    if orphan_acks.load(std::sync::atomic::Ordering::Relaxed) > 0 {
        orphan_acks.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        return None;
    }
    q.pop_front()
}

/// 配置 QoS（0/1/2）→ rumqttc QoS。
///
/// 非法值按 QoS1 兜底（配置校验已拦截 0/1/2 之外的值，此处仅防御）。
pub(crate) fn qos_from_u8(qos: u8) -> rumqttc::QoS {
    match qos {
        0 => rumqttc::QoS::AtMostOnce,
        2 => rumqttc::QoS::ExactlyOnce,
        _ => rumqttc::QoS::AtLeastOnce,
    }
}

/// 是否需要等待 broker 确认：QoS0 不产生任何确认事件，发布成功即视为送达。
pub(crate) fn qos_needs_ack(qos: rumqttc::QoS) -> bool {
    !matches!(qos, rumqttc::QoS::AtMostOnce)
}

/// 收到 broker 确认（QoS1 的 PubAck / QoS2 的 PubComp）时的统一处理。
///
/// QoS2 的 PubRec 只是握手中间态（rumqttc 自动回 PubRel），**不得**在此消费槽位，
/// 否则会在 PubComp 到达前提前确认，破坏「恰好一次」语义。
pub(crate) fn confirm_pending(
    pending_ack: &PendingAckQueue,
    orphan_acks: &std::sync::atomic::AtomicU64,
    kind: &'static str,
) {
    match reconcile_puback(pending_ack, orphan_acks) {
        Some(slot) => {
            tracing::trace!(data_id = slot.data_id, kind, "mqtt publish confirmed");
            let _ = slot.tx.send(());
        }
        None => {
            tracing::debug!(kind, "mqtt confirm consumed as orphan (late ack)");
        }
    }
}

/// Broker 以错误原因码拒绝发布（MQTT 5 PUBACK/PUBCOMP）时的统一处理。
///
/// 与 [`confirm_pending`] 共用同一把队列锁和孤儿对账口径：若本次拒绝属于已按
/// 超时移除的槽位，则只消费孤儿计数；否则弹出队头槽位并丢弃 sender，让等待
/// 确认的发布路径收到通道关闭并按失败处理（数据重试 / 侧通道返回发布失败）。
pub(crate) fn reject_pending(
    pending_ack: &PendingAckQueue,
    orphan_acks: &std::sync::atomic::AtomicU64,
    kind: &'static str,
    reason: &str,
) {
    let mut q = pending_ack.lock();
    if orphan_acks.load(std::sync::atomic::Ordering::Relaxed) > 0 {
        orphan_acks.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        tracing::debug!(kind, reason, "mqtt rejected confirm consumed as orphan");
        return;
    }
    if let Some(slot) = q.pop_front() {
        tracing::warn!(
            data_id = slot.data_id,
            kind,
            reason,
            "mqtt publish rejected by broker"
        );
        // 丢弃 tx 而不发送：等待方收到 channel closed，按发布失败处理
        drop(slot);
    }
}

/// 待确认的发布：收到 PubAck 时 signal，publish_batch 据此删除队列数据。
///
/// 设计说明（C-6 / P1-4 修复）：
/// rumqttc 0.24 的 `publish()` 不返回 packet_id，`Incoming::PubAck` 字段
/// 也不对外暴露，因此无法用 `HashMap<u16, Sender>` 做严格 pkid 映射。
/// 采用 FIFO 队列方案，依赖两条不变量：
/// - **publish 强制串行**（`publish_semaphore` permit=1），broker 收到 publish
///   的顺序严格等于 `push_back` 顺序；
/// - **所有发布路径（publish_batch / publish_bypass_queue / publish_raw / replay）
///   都在 publish 之前 push_back 槽位**（P1-4：原 publish_bypass_queue / publish_raw
///   绕过登记，其 PubAck 会偷走 FIFO 头部，误 signal 其它批次槽位）。
///
/// PubAck 到达时 `reconcile_puback` 先对账孤儿计数（超时/失败路径按
/// ack_id 移除槽位时递增），正常情况 pop_front 即可严格映射。
/// 超时/失败路径用 `remove_slot_by_ack_id` 按身份移除自有槽位，
/// 绝不盲 pop_front（盲 pop 会误删 FIFO 中其它批次的槽位）。
/// `data_id` 为防御性携带：cleanup_outbox / queue.release 按 data_id
/// 定位（见 publish.rs::outbox_ack / cleanup_outbox_on_failure）。
pub(crate) type PendingAckQueue = Arc<parking_lot::Mutex<VecDeque<PendingAckSlot>>>;
