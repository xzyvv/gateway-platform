//! P3: outbox 异步写入器（命令通道 + 批量持久化 + 预确认追踪）。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），行为不变。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, Mutex as AsyncMutex};

use super::outbox::{OutboxStore, OutgoingMsg};
use super::replay::outbox_blocking;

/// P3: outbox 写入器命令（解耦 publish 路径与 outbox 持久化）
pub(crate) enum OutboxCmd {
    Persist(OutgoingMsg),
    Ack(i64),    // data_id（批次首个队列 id）
    Remove(i64), // data_id
}

/// P3: outbox 异步写入器循环
///
/// 解耦 publish 路径与 outbox 持久化：publish_batch 通过 channel 投递消息，
/// 本循环批量持久化（每 100ms 或满 50 条），避免锁竞争阻塞 MQTT publish。
///
/// 预确认追踪：channel FIFO 保证 Persist 先于 Ack/Remove 入队，但 Persist 可能
/// 被批量延迟。若 Ack 在 persist flush 之前到达，state map 记录 pre-ack 标志，
/// flush 后立即 mark_acked，避免 stale pending 记录导致重连后重复上报。
pub(crate) async fn outbox_writer_loop(
    outbox: Arc<AsyncMutex<OutboxStore>>,
    mut rx: mpsc::Receiver<OutboxCmd>,
) {
    // data_id -> (outbox_id, pre_acked, pre_removed)
    // 注：outbox_id == Some(0) 表示 persist 命中 INSERT OR IGNORE（DB 已有同 data_id 的
    // pending 行，本轮未新建行），后续 Ack/Remove 必须改按 data_id 定位该既有记录。
    let mut state: HashMap<i64, (Option<i64>, bool, bool)> = HashMap::new();
    let mut batch: Vec<OutgoingMsg> = Vec::new();
    let flush_interval = Duration::from_millis(100);
    let max_batch = 50usize;

    // r38-OBX1 修复：定时器提到循环外并 pin 住，每次 flush 后 reset。
    //
    // 旧实现在 select! 分支里每次迭代都 `tokio::time::sleep(flush_interval)` 新建定时器：
    // 只要命令持续到达（间隔 < flush_interval），completing 的 recv 分支就会让本次
    // sleep 被丢弃重建，定时器永远无法期满 —— batch 只能靠攒满 max_batch 才落盘。
    // 稳态流量下 outbox 持久化因此被无限推迟（重放窗口拉长、重复上报风险增大）。
    // 固定定时器才是"每 100ms 或满 50 条"的真实语义。
    // r56-MQTT1 修复：去掉多余的 `mut`。
    // 旧实现 `let mut flush_timer = ...; tokio::pin!(flush_timer);`——`mut` 是
    // 死代码：所有使用点（lines 596/602/655/653）都走 `flush_timer.as_mut()` 或
    // `&mut flush_timer`（select! 分支），由 `Pin<&mut Sleep>` 提供内部可变性，
    // 不需要本地绑定为 mut。这是个长期遗留的编译 warning（每轮 build 都刷一次），
    // 本轮顺手清掉。
    let flush_timer = tokio::time::sleep(flush_interval);
    tokio::pin!(flush_timer);

    loop {
        tokio::select! {
            cmd = rx.recv() => {
                match cmd {
                    Some(OutboxCmd::Persist(msg)) => {
                        let was_empty = batch.is_empty();
                        state.entry(msg.data_id).or_insert((None, false, false));
                        batch.push(msg);
                        // 批次从空转非空：从"首条待发消息"起算 100ms（避免定时器长时间空转后立即触发）
                        if was_empty {
                            flush_timer
                                .as_mut()
                                .reset(tokio::time::Instant::now() + flush_interval);
                        }
                        if batch.len() >= max_batch {
                            flush_outbox_batch(&outbox, &mut batch, &mut state).await;
                            flush_timer
                                .as_mut()
                                .reset(tokio::time::Instant::now() + flush_interval);
                        }
                    }
                    Some(OutboxCmd::Ack(data_id)) => {
                        match state.get_mut(&data_id) {
                            Some((Some(oid), _, _)) => {
                                let oid = *oid;
                                // A3: mark_acked 放到 spawn_blocking
                                // r38-OBX2：oid==0 表示 persist 命中 INSERT OR IGNORE
                                // （该 data_id 在 DB 已有 pending 行，本轮未新建行），
                                // 只能按 data_id 定位既有记录 —— mark_acked(0) 是空操作，
                                // 会留下陈旧 pending → 重启 replay 重复上报。
                                if oid == 0 {
                                    // r78-OBX1：传 protocol="mqtt"，避免误删 http 协议行
                                    let _ = outbox_blocking(outbox.clone(), move |s| s.mark_acked_by_data_id(data_id, "mqtt")).await;
                                } else {
                                    let _ = outbox_blocking(outbox.clone(), move |s| s.mark_acked(oid)).await;
                                }
                                state.remove(&data_id);
                            }
                            Some(entry) => { entry.1 = true; }
                            None => {
                                // A3: mark_acked_by_data_id 放到 spawn_blocking
                                // r78-OBX1：传 protocol="mqtt"
                                let _ = outbox_blocking(outbox.clone(), move |s| s.mark_acked_by_data_id(data_id, "mqtt")).await;
                            }
                        }
                    }
                    Some(OutboxCmd::Remove(data_id)) => {
                        match state.get_mut(&data_id) {
                            Some((Some(oid), _, _)) => {
                                let oid = *oid;
                                // A3: remove 放到 spawn_blocking
                                // r38-OBX2：同上，oid==0 时按 data_id 删除既有 pending 行
                                if oid == 0 {
                                    // r78-OBX1：传 protocol="mqtt"
                                    let _ = outbox_blocking(outbox.clone(), move |s| s.remove_by_data_id(data_id, "mqtt")).await;
                                } else {
                                    let _ = outbox_blocking(outbox.clone(), move |s| s.remove(oid)).await;
                                }
                                state.remove(&data_id);
                            }
                            Some(entry) => { entry.2 = true; }
                            None => {
                                // A3: remove_by_data_id 放到 spawn_blocking
                                // r78-OBX1：传 protocol="mqtt"
                                let _ = outbox_blocking(outbox.clone(), move |s| s.remove_by_data_id(data_id, "mqtt")).await;
                            }
                        }
                    }
                    None => break,
                }
            }
            _ = &mut flush_timer, if !batch.is_empty() => {
                flush_outbox_batch(&outbox, &mut batch, &mut state).await;
                flush_timer
                    .as_mut()
                    .reset(tokio::time::Instant::now() + flush_interval);
            }
        }
    }
    // shutdown: final flush
    flush_outbox_batch(&outbox, &mut batch, &mut state).await;
    tracing::info!("outbox writer stopped");
}

/// P3: 批量持久化 outbox 消息，应用预确认/预删除标志
///
/// A3: 整批 flush 改到 spawn_blocking 内执行，避免大量 SQLite INSERT/UPDATE/DELETE
/// 阻塞 tokio runtime。原实现持锁串行调用 store.persist / mark_acked / remove 多次，
/// 每次都是同步 SQLite 操作，积压时会卡住 event loop 线程。
async fn flush_outbox_batch(
    outbox: &Arc<AsyncMutex<OutboxStore>>,
    batch: &mut Vec<OutgoingMsg>,
    state: &mut std::collections::HashMap<i64, (Option<i64>, bool, bool)>,
) {
    if batch.is_empty() {
        return;
    }
    let outbox_clone = outbox.clone();
    let batch_taken = std::mem::take(batch);
    let state_taken = state.clone();
    let join_result = tokio::task::spawn_blocking(move || {
        let mut store = outbox_clone.blocking_lock();
        let mut state = state_taken;
        for msg in batch_taken {
            let data_id = msg.data_id;
            match store.persist(&msg) {
                Ok(oid) => {
                    let (pre_acked, pre_removed) = {
                        let entry = state.entry(data_id).or_insert((None, false, false));
                        entry.0 = Some(oid);
                        (entry.1, entry.2)
                    };
                    // r38-OBX2：oid==0 表示 INSERT OR IGNORE 命中（DB 已有同 data_id 的
                    // pending 行，本轮未新建行）。此时按 rowid 操作是空操作（不存在 id=0 的行），
                    // 必须改按 data_id 定位那条既有记录 —— 否则陈旧 pending 残留，
                    // 重启 replay 时重复上报。
                    if pre_acked {
                        // r78-OBX1：传 protocol="mqtt"
                        let _ = if oid == 0 {
                            store.mark_acked_by_data_id(data_id, "mqtt")
                        } else {
                            store.mark_acked(oid)
                        };
                    }
                    if pre_removed {
                        // r78-OBX1：传 protocol="mqtt"
                        let _ = if oid == 0 {
                            store.remove_by_data_id(data_id, "mqtt")
                        } else {
                            store.remove(oid)
                        };
                    }
                    if pre_acked || pre_removed {
                        state.remove(&data_id);
                    }
                }
                Err(e) => {
                    tracing::warn!("outbox batch persist failed (data_id={}): {}", data_id, e)
                }
            }
        }
        state
    })
    .await;
    match join_result {
        Ok(new_state) => *state = new_state,
        Err(e) => tracing::error!("flush_outbox_batch spawn_blocking join failed: {}", e),
    }
}
