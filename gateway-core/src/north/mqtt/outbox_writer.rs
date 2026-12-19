//! P3: outbox 异步写入器（命令通道 + 批量持久化 + 预确认追踪）。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），行为不变。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, Mutex as AsyncMutex};

use crate::engine::metrics::Metrics;

use super::outbox::{OutboxStore, OutgoingMsg};
use super::replay::outbox_blocking;

/// 单条 outbox 确认/删除的最大尝试次数（含首次）。
///
/// SQLite busy / 短暂 IO 抖动通常在 1~2 次重试内恢复；超过上限后只保留 error
/// 日志并放弃该条目，避免 writer 循环被单条坏记录长期占用。残留的 pending 行
/// 由重启 replay 与容量上限兜底。
const CONFIRM_MAX_ATTEMPTS: u32 = 3;

/// P3: outbox 写入器命令（解耦 publish 路径与 outbox 持久化）
pub(crate) enum OutboxCmd {
    Persist(OutgoingMsg),
    Ack(i64),    // data_id（批次首个队列 id）
    Remove(i64), // data_id
}

/// data_id 对应的写后确认状态。
///
/// 多主题扇出下同一 data_id 会有多条 outbox 行（主主题 + 附加主题），
/// 因此确认 / 删除统一按 `(protocol, data_id)` 批量作用于该批次全部主题行，
/// 不再依赖单行 rowid（旧单主题实现的 `oid` 只覆盖最后一行）。
#[derive(Default, Clone, Copy)]
struct EntryState {
    /// 该 data_id 的 Persist 是否已经 flush 落盘。
    persisted: bool,
    /// persist 落盘前就收到 Ack。
    pre_acked: bool,
    /// persist 落盘前就收到 Remove。
    pre_removed: bool,
    /// 确认/删除已失败次数。
    confirm_failures: u32,
}

impl EntryState {
    /// 记录一次确认失败，返回是否应放弃该条目。
    fn on_confirm_failure(&mut self) -> bool {
        self.confirm_failures += 1;
        self.confirm_failures >= CONFIRM_MAX_ATTEMPTS
    }

    fn has_pending_confirm(&self) -> bool {
        self.pre_acked || self.pre_removed
    }

    /// 尚未落盘：Ack / Remove 只能先记 pre 标志，等 flush 后统一确认。
    fn pre_persist(&self) -> bool {
        !self.persisted
    }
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
    metrics: Arc<Metrics>,
) {
    let mut state: HashMap<i64, EntryState> = HashMap::new();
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
    let flush_timer = tokio::time::sleep(flush_interval);
    tokio::pin!(flush_timer);

    loop {
        tokio::select! {
            cmd = rx.recv() => {
                match cmd {
                    Some(OutboxCmd::Persist(msg)) => {
                        let was_empty = batch.is_empty();
                        // 多主题扇出：同一 data_id 会连续入队多条（每主题一条）。若上一批
                        // 恰好在同一 data_id 的部分主题处攒满 max_batch 提前 flush，旧
                        // state 已是 persisted=true；若此处不重置，紧随其后的 Ack/Remove
                        // 会立刻确认已落盘的部分主题并移除 state，剩余主题随后落盘成孤儿
                        // pending 行（只能等重启 replay 重复上报）。每收到一条 Persist 都
                        // 视为该 data_id 仍有行待落盘。
                        state.entry(msg.data_id).or_default().persisted = false;
                        batch.push(msg);
                        // 批次从空转非空：从"首条待发消息"起算 100ms（避免定时器长时间空转后立即触发）
                        if was_empty {
                            flush_timer
                                .as_mut()
                                .reset(tokio::time::Instant::now() + flush_interval);
                        }
                        if batch.len() >= max_batch {
                            flush_outbox_batch(&outbox, &mut batch, &mut state, &metrics).await;
                            flush_timer
                                .as_mut()
                                .reset(tokio::time::Instant::now() + flush_interval);
                        }
                    }
                    Some(OutboxCmd::Ack(data_id)) => {
                        if state.contains_key(&data_id)
                            && state.get(&data_id).is_some_and(|e| e.pre_persist())
                        {
                            // persist 尚未落盘：记录 pre-ack，flush 后统一确认。
                            if let Some(entry) = state.get_mut(&data_id) {
                                entry.pre_acked = true;
                            }
                        } else if confirm_ack(&outbox, &metrics, data_id).await {
                            state.remove(&data_id);
                        } else {
                            // 失败不丢弃：保留 pending 标志，由定时 tick 有限重试。
                            let entry = state.entry(data_id).or_default();
                            entry.persisted = true;
                            entry.pre_acked = true;
                            mark_confirm_failure(&mut state, data_id, "ack");
                        }
                    }
                    Some(OutboxCmd::Remove(data_id)) => {
                        if state.contains_key(&data_id)
                            && state.get(&data_id).is_some_and(|e| e.pre_persist())
                        {
                            if let Some(entry) = state.get_mut(&data_id) {
                                entry.pre_removed = true;
                            }
                        } else if confirm_remove(&outbox, &metrics, data_id).await {
                            state.remove(&data_id);
                        } else {
                            let entry = state.entry(data_id).or_default();
                            entry.persisted = true;
                            entry.pre_removed = true;
                            mark_confirm_failure(&mut state, data_id, "remove");
                        }
                    }
                    None => break,
                }
            }
            _ = &mut flush_timer, if !batch.is_empty() || state.values().any(EntryState::has_pending_confirm) => {
                flush_outbox_batch(&outbox, &mut batch, &mut state, &metrics).await;
                flush_timer
                    .as_mut()
                    .reset(tokio::time::Instant::now() + flush_interval);
            }
        }
    }
    // shutdown: final flush
    flush_outbox_batch(&outbox, &mut batch, &mut state, &metrics).await;
    tracing::info!("outbox writer stopped");
}

/// 记录一次确认失败；重试次数用尽时放弃该条目并显式告警。
///
/// 放弃只意味着 writer 不再跟踪——DB 中可能残留 pending 行，重启 replay 时
/// 该条会被再次上报（QoS1 允许重复，但必须让运维能从日志和指标看到）。
fn mark_confirm_failure(state: &mut HashMap<i64, EntryState>, data_id: i64, op: &str) {
    let give_up = state
        .get_mut(&data_id)
        .map(EntryState::on_confirm_failure)
        .unwrap_or(false);
    if give_up {
        tracing::error!(
            data_id,
            op,
            "mqtt outbox {} 连续失败 {} 次，放弃跟踪：该行可能残留 pending，重启 replay 会重复上报",
            op,
            CONFIRM_MAX_ATTEMPTS
        );
        state.remove(&data_id);
    }
}

/// 执行一次 mark_acked；失败时计数 + warn，并把错误交给调用方决定重试。
async fn confirm_ack(
    outbox: &Arc<AsyncMutex<OutboxStore>>,
    metrics: &Metrics,
    data_id: i64,
) -> bool {
    // 多主题扇出：同一 data_id 在 outbox 里可能有主主题 + 多个附加主题多行，
    // 按 protocol + data_id 统一标记可覆盖整批，避免只确认最后一行导致其它主题行残留 pending。
    let result = outbox_blocking(outbox.clone(), move |store| {
        store.mark_acked_by_data_id(data_id, "mqtt")
    })
    .await;
    match result {
        Some(Ok(())) => true,
        Some(Err(e)) => {
            metrics.inc_mqtt_outbox_confirm_failed();
            tracing::warn!(
                data_id,
                "mqtt outbox mark_acked 失败，将保留状态并重试: {}",
                e
            );
            false
        }
        None => {
            metrics.inc_mqtt_outbox_confirm_failed();
            tracing::warn!(
                data_id,
                "mqtt outbox mark_acked 任务失败（spawn_blocking join），将重试"
            );
            false
        }
    }
}

/// 执行一次 remove；失败时计数 + warn，并把错误交给调用方决定重试。
async fn confirm_remove(
    outbox: &Arc<AsyncMutex<OutboxStore>>,
    metrics: &Metrics,
    data_id: i64,
) -> bool {
    // 多主题扇出：失败路径按 protocol + data_id 删除本批全部主题行（队列会重新全量发送）。
    let result = outbox_blocking(outbox.clone(), move |store| {
        store.remove_by_data_id(data_id, "mqtt")
    })
    .await;
    match result {
        Some(Ok(())) => true,
        Some(Err(e)) => {
            metrics.inc_mqtt_outbox_confirm_failed();
            tracing::warn!(data_id, "mqtt outbox remove 失败，将保留状态并重试: {}", e);
            false
        }
        None => {
            metrics.inc_mqtt_outbox_confirm_failed();
            tracing::warn!(
                data_id,
                "mqtt outbox remove 任务失败（spawn_blocking join），将重试"
            );
            false
        }
    }
}

/// 重试所有带 pending 确认标志的条目（按 Ack → Remove 顺序，与原预确认语义一致）。
async fn retry_pending_confirms(
    outbox: &Arc<AsyncMutex<OutboxStore>>,
    metrics: &Metrics,
    state: &mut HashMap<i64, EntryState>,
) {
    let pending: Vec<(i64, EntryState)> = state
        .iter()
        .filter(|(_, entry)| entry.has_pending_confirm())
        .map(|(data_id, entry)| (*data_id, *entry))
        .collect();
    for (data_id, entry) in pending {
        if entry.pre_acked && !confirm_ack(outbox, metrics, data_id).await {
            // 保持待确认状态，下一 tick 继续重试（次数上限由 mark_confirm_failure 控制）。
            if let Some(cur) = state.get_mut(&data_id) {
                cur.pre_acked = true;
                cur.pre_removed = entry.pre_removed;
            }
            mark_confirm_failure(state, data_id, "ack");
            continue;
        }
        if entry.pre_removed && !confirm_remove(outbox, metrics, data_id).await {
            if let Some(cur) = state.get_mut(&data_id) {
                cur.pre_acked = false;
                cur.pre_removed = true;
            }
            mark_confirm_failure(state, data_id, "remove");
            continue;
        }
        state.remove(&data_id);
    }
}

/// P3: 批量持久化 outbox 消息，应用预确认/预删除标志
///
/// A3: 整批 flush 改到 spawn_blocking 内执行，避免大量 SQLite INSERT/UPDATE/DELETE
/// 阻塞 tokio runtime。
///
/// 确认/删除不再在 blocking 闭包里静默忽略：闭包只负责 persist，落盘后的确认
/// 由 [`retry_pending_confirms`] 在异步上下文统一执行，失败可见且可重试。
async fn flush_outbox_batch(
    outbox: &Arc<AsyncMutex<OutboxStore>>,
    batch: &mut Vec<OutgoingMsg>,
    state: &mut HashMap<i64, EntryState>,
    metrics: &Metrics,
) {
    if !batch.is_empty() {
        let outbox_clone = outbox.clone();
        let batch_taken = std::mem::take(batch);
        let state_taken = state.clone();
        let join_result = tokio::task::spawn_blocking(move || {
            let mut store = outbox_clone.blocking_lock();
            let mut state = state_taken;
            for msg in batch_taken {
                let data_id = msg.data_id;
                match store.persist(&msg) {
                    Ok(_oid) => {
                        // 多主题扇出：state 只在 flush 完成时标记 persisted，
                        // 后续 Ack/Remove 统一按 protocol+data_id 批量生效。
                        state.entry(data_id).or_default().persisted = true;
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

    // 无论本轮是否有新批次，都把待确认条目推进一步（失败保留状态，下轮继续）。
    retry_pending_confirms(outbox, metrics, state).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 确认失败必须有上限：超过 `CONFIRM_MAX_ATTEMPTS` 后放弃该条目，
    /// 避免 writer 循环被单条坏记录长期占用。
    #[test]
    fn confirm_failure_gives_up_after_max_attempts() {
        let mut entry = EntryState::default();
        for attempt in 1..CONFIRM_MAX_ATTEMPTS {
            assert!(!entry.on_confirm_failure(), "第 {} 次失败不应放弃", attempt);
        }
        assert!(
            entry.on_confirm_failure(),
            "第 {} 次失败必须放弃，防止无限重试",
            CONFIRM_MAX_ATTEMPTS
        );
    }

    /// 只有带 pending 标志的条目才参与重试扫描。
    #[test]
    fn pending_confirm_detection() {
        let mut entry = EntryState::default();
        assert!(!entry.has_pending_confirm());
        entry.pre_acked = true;
        assert!(entry.has_pending_confirm());
        entry.pre_acked = false;
        entry.pre_removed = true;
        assert!(entry.has_pending_confirm());
    }
}
