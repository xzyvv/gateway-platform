//! outbox 重放：分页重投未确认消息，并与队列确认汇合。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;
use std::time::Duration;

use rumqttc::AsyncClient;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::north::mqtt::outbox::OutboxStore;
use crate::queue::DataQueue;

use super::ack::{
    next_ack_id, qos_from_u8, qos_needs_ack, remove_slot_and_count_orphan, remove_slot_by_ack_id,
    PendingAckQueue, PendingAckSlot,
};

/// `replay_pending_outbox` 的共享句柄集合。
/// 用结构体承载以避免超长参数列表（clippy::too_many_arguments）。
pub(crate) struct ReplayHandles<'a> {
    pub(super) outbox: &'a Arc<AsyncMutex<OutboxStore>>,
    pub(super) client: &'a AsyncClient,
    pub(super) pending_ack: &'a PendingAckQueue,
    pub(super) orphan_acks: &'a std::sync::atomic::AtomicU64,
    pub(super) ack_id_gen: &'a std::sync::atomic::AtomicU64,
    pub(super) publish_semaphore: &'a tokio::sync::Semaphore,
    pub(super) queue: &'a Arc<DataQueue>,
    pub(super) replay_in_progress: &'a std::sync::atomic::AtomicBool,
    pub(super) metrics: &'a Arc<crate::engine::metrics::Metrics>,
    pub(super) circuit_failures: &'a Arc<std::sync::atomic::AtomicU32>,
    pub(super) circuit_open: &'a Arc<std::sync::atomic::AtomicBool>,
    pub(super) circuit_opened_at: &'a Arc<std::sync::atomic::AtomicU64>,
    /// 补传专用主题（None/空 = 沿用原数据主题，仅靠 latest=false 区分）
    pub(super) replay_topic: Option<&'a str>,
}

/// 重放 outbox 中未确认的消息（自由函数，供事件循环 ConnAck 和 replay_outbox 方法共用）
///
/// P1-4 修复：replay 与常规 publish 路径遵循同一套不变量——
/// 1. 每批先 `publish_semaphore`（与 publish_batch 串行共享）；
/// 2. **先登记槽位再 publish**（原实现顺序颠倒：先 publish 后
///    push_back，先到的 PubAck 会被 FIFO 中上一批的槽位吃掉）；
/// 3. 超时/通道关闭按 ack_id 移除槽位并 orphan++（消息可能已发出，
///    迟到的 PubAck 由事件循环 reconcile_puback 对账），publish 调用
///    本身失败则只移除槽位、不 orphan++（消息未入队不会有 PubAck）。
/// 4. P1-5：成功送达后调用 `replay_ack_converged` 同步确认队列行——
///    否则 publish_batch 通道会把同一批数据再次投递（系统性重复上报）。
pub(crate) async fn replay_pending_outbox(
    handles: ReplayHandles<'_>,
    ack_timeout_secs: Option<u64>,
) {
    // 解构回原局部名，函数体保持不变
    let ReplayHandles {
        outbox,
        client,
        pending_ack,
        orphan_acks,
        ack_id_gen,
        publish_semaphore,
        queue,
        replay_in_progress,
        metrics,
        circuit_failures,
        circuit_open,
        circuit_opened_at,
        replay_topic,
    } = handles;
    let replay_topic = replay_topic.map(str::trim).filter(|s| !s.is_empty());
    // 互斥靠 replay_in_progress AtomicBool（compare_exchange 单飞）+
    // publish_semaphore（与 publish_batch 串行共享，见 PendingAckQueue
    // 设计注释；旧注释"无需 publish_lock"是错的——不持信号量时 replay
    // 与 publish_batch 并发 publish 会破坏 broker 端保序前提）。

    // 单飞检查，防止 replay 与 publish_batch 并发
    if replay_in_progress
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_err()
    {
        tracing::debug!("outbox replay already in progress, skipping");
        return;
    }
    // 确保 flag 在函数退出时重置
    struct ReplayGuard<'a>(&'a std::sync::atomic::AtomicBool);
    impl Drop for ReplayGuard<'_> {
        fn drop(&mut self) {
            self.0.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }
    let _guard = ReplayGuard(replay_in_progress);

    // P2: 分页 replay，避免积压时一次性把整表 pending 载入内存。
    // 每页按 outbox id 升序取 REPLAY_BATCH_SIZE 条，处理完再取下一页
    // （游标 after_id 推进到本页最大 id）。
    const REPLAY_BATCH_SIZE: i64 = 50;
    let ack_timeout = Duration::from_secs(ack_timeout_secs.unwrap_or(10));
    // r67-OBX1：游标从持久化层加载（outbox_replay_cursor 表）而非每次从 0 开始。
    // 旧实现 `after_id = 0` 导致每次 replay 调用都全表重扫，且 in-flight 行
    // （publish 已发出但 PubAck 未到）会被下一轮 re-fetch 后再次 publish 到
    // broker——broker 侧重复。持久化游标使下次调用从「已安全推进到的下界」
    // 继续：safe 行被 status=0 过滤自然跳过、in-flight 行由游标直接越过。
    let mut after_id: i64 = outbox_blocking(outbox.clone(), move |s| s.load_replay_cursor("mqtt"))
        .await
        .unwrap_or(0);
    // 外层分页循环；内层遇到「publish 在飞 / 失败 / 超时」需中止整个 replay 时，
    // 用 labeled break 直接跳出分页循环（等价于旧实现 break 出 for 后返回）。
    'pages: loop {
        // A3: replay_pending_batch 放到 spawn_blocking，避免阻塞 tokio runtime
        let page = match outbox_blocking(outbox.clone(), move |s| {
            s.replay_pending_batch("mqtt", after_id, REPLAY_BATCH_SIZE)
        })
        .await
        {
            Some(Ok(v)) => v,
            Some(Err(e)) => {
                tracing::warn!("outbox replay_pending failed: {}", e);
                return;
            }
            None => return,
        };
        if page.is_empty() {
            break;
        }
        tracing::debug!(
            "outbox replaying page: {} batch(es) after_id={}",
            page.len(),
            after_id
        );
        // r67-OBX1：try_acquire fail 时的回退锚点。try_acquire 失败时 publish 未被
        // 调用、broker 也没有该消息——下次 replay 必须能再次拉到这行。记下本页
        // 进入时的 after_id 作为「回退目标」，失败时把 after_id 拨回此值并写盘。
        //
        // r75-OBX1：扩展为「整页所有失败路径都回退到 page_anchor」。
        // 旧实现只 try_acquire fail 回退，publish/ack 失败路径把 after_id 留
        // 在 break 行的 oid——下次 replay `id > oid` 跳过该行永久丢失。
        let page_anchor = after_id;
        for (oid, msg) in page {
            // r75-OBX1：游标推进改为**乐观**——先假设本行能成功送达，
            // **失败**则回退到 page_anchor。成功送达（publish + ack 成功）
            // 才把 after_id 推进到本行 oid。
            //
            // 关键不变式：本页中**任何一行**失败，after_id 都不超过 page_anchor，
            // 下次 replay 仍能从 `id > page_anchor` 拉回本页全部行重试。
            // 与 try_acquire fail 同等待遇，是已验证的 r67 语义扩展。
            if oid > after_id {
                after_id = oid;
            }
            // P1-4：先持 semaphore 与常规路径串行，保证 broker 端 publish
            // 顺序与槽位 push_back 顺序一致。try_acquire 失败说明
            // publish_batch 正在等 ack（replay_in_progress 单飞窗口的竞态），
            // 放弃本次 replay，等下个 ConnAck 再试。
            // P1-11：等待信号量而不是 try_acquire 失败就放弃整轮。
            // 旧实现只要撞上 publish_batch 正在等 ack（permit 被占用）就退出，
            // 积压 outbox 要等到下一次断线重连才会再重放。
            let _permit = match publish_semaphore.acquire().await {
                Ok(p) => p,
                Err(_) => {
                    // 信号量关闭（客户端停机）：回退游标，交由重启/下次连接重放。
                    after_id = page_anchor;
                    tracing::warn!("outbox replay stopped: publish semaphore closed");
                    break 'pages;
                }
            };

            // 重放补传报文：若报文含 latest 字段则置为 false，与实时批次区分。
            let replay_payload = crate::north::payload::mark_replay_payload(&msg.payload);
            let publish_topic = replay_topic.unwrap_or(msg.topic.as_str());
            // 行内持久化的 QoS 决定确认语义：QoS0 无确认（兼容历史行，新行不再落库）。
            let qos = qos_from_u8(msg.qos);
            if !qos_needs_ack(qos) {
                let mut qos0_failed = false;
                match client
                    .publish(publish_topic, qos, false, replay_payload)
                    .await
                {
                    Ok(_) => {
                        if !replay_ack_converged(outbox, queue, oid, msg.data_ids.clone()).await {
                            metrics.inc_mqtt_publish(false);
                            qos0_failed = true;
                        }
                    }
                    Err(e) => {
                        tracing::warn!("outbox replay publish failed (qos0): {}", e);
                        metrics.inc_mqtt_publish(false);
                        super::record_circuit_failure_shared(
                            circuit_failures,
                            circuit_open,
                            circuit_opened_at,
                        );
                        qos0_failed = true;
                    }
                }
                if qos0_failed {
                    after_id = page_anchor;
                    break 'pages;
                }
                continue;
            }

            // P1-4：先登记槽位再 publish（顺序不能颠倒，见函数文档）。
            let ack_id = next_ack_id(ack_id_gen);
            let (tx, rx) = oneshot::channel();
            pending_ack.lock().push_back(PendingAckSlot {
                ack_id,
                data_id: msg.data_id,
                tx,
            });

            // r75-OBX1：失败回退 flag。publish 失败、ack 超时、ack channel 关闭
            // 任意一种触发，都把 after_id 拨回 page_anchor。回退在 match 块内
            // 显式写，避免依赖控制流细微差别。
            let mut failed = false;

            match client
                .publish(publish_topic, qos, false, replay_payload)
                .await
            {
                Ok(_) => match tokio::time::timeout(ack_timeout, rx).await {
                    Ok(Ok(())) => {
                        // P1-5：replay 与 publish_batch 是两条独立重发通道。
                        // 送达成功后必须同步 ack 队列中同一批数据（data_ids），
                        // 否则队列（崩溃恢复后 in_flight 复位 / 仍 pending）会把
                        // 已送达的数据交给 publish_batch 再次投递。
                        if replay_ack_converged(outbox, queue, oid, msg.data_ids.clone()).await {
                            tracing::info!("outbox replay batch {} acked", oid);
                        } else {
                            // ROI-14：消息已送达但 outbox 记录没能确认（行仍 status=0）。
                            // 游标必须回退到 page_anchor，否则下次 replay 从 `id > oid`
                            // 起步会永久跳过该行；代价是本行被重发一次（at-least-once
                            // 固有的重复）。本页中已成功确认的行 status=1，会被
                            // replay_pending_batch 自然过滤，不会被重复投递。
                            tracing::warn!(
                                "outbox replay batch {} delivered but mark_acked failed, will retry",
                                oid
                            );
                            failed = true;
                        }
                    }
                    Ok(Err(_)) => {
                        // sender 被移除但未 signal：同一队列锁内原子移除槽位并 orphan++。
                        remove_slot_and_count_orphan(pending_ack, orphan_acks, ack_id);
                        // r75-OBX1：ack channel 关闭——broker 可能已收到但 PubAck
                        // 丢失。行 status=0 必须能下次被拉到，回退 page_anchor。
                        tracing::warn!(
                            "outbox replay ack channel closed (batch {}), will retry",
                            oid
                        );
                        failed = true;
                    }
                    Err(_) => {
                        // P1-4/P1-14：超时在同一队列锁内原子移除槽位并 orphan++。
                        remove_slot_and_count_orphan(pending_ack, orphan_acks, ack_id);
                        // r75-OBX1：ack 超时——同样回退 page_anchor。
                        tracing::warn!("outbox replay batch {} timeout, will retry", oid);
                        failed = true;
                    }
                },
                Err(e) => {
                    // publish 调用本身失败：消息未进入 rumqttc 发送队列，
                    // 不会有 PubAck 到达——只移除槽位，不递增孤儿计数。
                    remove_slot_by_ack_id(pending_ack, ack_id);
                    // r75-OBX1：publish 失败——消息未发出，回退 page_anchor。
                    tracing::warn!("outbox replay publish failed: {}", e);
                    failed = true;
                }
            }

            if failed {
                after_id = page_anchor;
                break 'pages;
            }
        }
    }
    // r67-OBX1：函数退出前把 after_id 落盘。
    //
    // 该值在不同退出路径下的语义：
    // - try_acquire fail（已在循环内回退到 page_anchor）：等于本页入口的 after_id，
    //   保证当前未 publish 的行下次被重新拉到；
    // - r75-OBX1：publish/ack 失败路径也回退到 page_anchor——保证未送达的行
    //   下次仍能被 `id > page_anchor` 拉到并重试，不会被 `id > oid` 跳过而
    //   永久丢失（broker 端是否真收到存在不确定性，绝不能假设已送达）；
    // - 自然完成（page 空 / 所有页扫完）：等于最后处理的 oid，下一次 replay
    //   跳过该 id 之前的全部 pending——它们要么已 mark_acked（status=1 过滤
    //   掉），要么仍在 pending 中（重发本就是要做的）。
    //
    // SQL 错误路径（replay_pending_batch 失败）的 early return 在循环顶部即
    // 返回，after_id 仍为加载值——save_replay_cursor 是幂等的，重复写同值
    // 安全无副作用。
    let persist_after_id = after_id;
    let _ = outbox_blocking(outbox.clone(), move |s| {
        s.save_replay_cursor("mqtt", persist_after_id);
    })
    .await;
}

/// P1-5: replay 成功送达后的双库汇合：队列行与 outbox 记录一起确认。
///
/// replay 与 publish_batch 是两条独立重发通道，各自持有同一批数据的一份
/// 副本（outbox 记录 / 队列行）。成功路径若只收尾自己那份，另一份会被
/// 对应通道再次投递——典型场景：崩溃恢复后队列 in_flight 复位，
/// publish_batch 会把 replay 已送达的数据原样重发（系统性重复上报）。
/// 失败路径已由 #9 统一收敛到队列重发，这里补齐成功路径的收敛。
///
/// 顺序：先 ack 队列（关闭系统性重复来源），再 mark_acked outbox。
/// 两库非同一事务，崩溃恰好落在两者之间时最多产生一次 at-least-once
/// 固有的重复投递，不会丢数据。
///
/// ROI-14：返回 outbox 记录是否确认成功。原实现 `let _ =` 吞掉 `mark_acked` 错误，
/// 调用方按「已送达」把游标推进到本行 oid 并落盘，而该行 status 仍为 0——
/// 下次 replay 从 `id > oid` 起步永远拉不到它（永久跳过，pending 行无限堆积）。
/// 调用方必须在失败时回退游标到本页锚点重试。
pub(crate) async fn replay_ack_converged(
    outbox: &Arc<AsyncMutex<OutboxStore>>,
    queue: &Arc<DataQueue>,
    oid: i64,
    data_ids: Vec<i64>,
) -> bool {
    if let Err(e) = queue.ack(data_ids).await {
        tracing::warn!(outbox_id = oid, "replay: queue ack failed: {}", e);
    }
    match outbox_blocking(outbox.clone(), move |s| s.mark_acked(oid)).await {
        Some(Ok(())) => true,
        Some(Err(e)) => {
            tracing::warn!(outbox_id = oid, "replay: outbox mark_acked failed: {}", e);
            false
        }
        None => {
            tracing::warn!(outbox_id = oid, "replay: outbox mark_acked task failed");
            false
        }
    }
}

/// A3: 把 outbox 同步操作包装到 spawn_blocking，避免 SQLite 调用阻塞 tokio runtime。
///
/// AsyncMutex::blocking_lock() 在 spawn_blocking 闭包（独立 std 线程）中是安全的：
/// 它会同步获取锁（不在 tokio runtime 上下文），SQLite 同步操作不会卡住 tokio worker。
/// 返回 None 表示 spawn_blocking join 失败（极少见，例如 runtime 关闭期间）。
pub(super) async fn outbox_blocking<F, R>(outbox: Arc<AsyncMutex<OutboxStore>>, f: F) -> Option<R>
where
    F: FnOnce(&mut OutboxStore) -> R + Send + 'static,
    R: Send + 'static,
{
    match tokio::task::spawn_blocking(move || {
        let mut guard = outbox.blocking_lock();
        f(&mut guard)
    })
    .await
    {
        Ok(r) => Some(r),
        Err(e) => {
            tracing::error!("outbox spawn_blocking join failed: {}", e);
            None
        }
    }
}
