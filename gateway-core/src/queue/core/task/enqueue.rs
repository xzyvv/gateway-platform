//! Enqueue 命令处理：写库、panic 包裹、失败回退 fallback 缓冲。
//!
//! 从 `task.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;

use crate::engine::error::GatewayError;
use crate::engine::metrics::Metrics;
use crate::engine::model::DataPoint;
use crate::queue::core::{ClassifiedPoint, UplinkClass};
use crate::queue::storage::QueueStorage;

use super::disk_full::{is_disk_full_error, mono_secs, sync_degraded, DISK_FULL_BACKOFF_SECS};

/// 兼容入口：按统一投递模式（history_only）包装为分类批次后委托。
#[allow(clippy::too_many_arguments, dead_code)]
pub(super) async fn handle_enqueue(
    points: Vec<DataPoint>,
    history_only: bool,
    storage: &Arc<dyn QueueStorage>,
    fallback: &Arc<Mutex<crate::queue::FallbackBuffer>>,
    fallback_retry_count: &Arc<Mutex<u32>>,
    metrics: &Arc<Mutex<Arc<Metrics>>>,
    disk_full: &Arc<AtomicBool>,
    disk_full_retry_at: &Arc<AtomicU64>,
) {
    let class = if history_only {
        UplinkClass::HistoryOnly
    } else {
        UplinkClass::Periodic
    };
    let classified = points
        .into_iter()
        .map(|p| ClassifiedPoint::new(p, class))
        .collect();
    handle_enqueue_classified(
        classified,
        storage,
        fallback,
        fallback_retry_count,
        metrics,
        disk_full,
        disk_full_retry_at,
    )
    .await;
}

/// 处理一条 `QueueCommand::EnqueueClassified`：写库成功即清磁盘满标志；失败（含 panic /
/// JoinError）时把整批点回退进 fallback 缓冲，避免静默丢点。
#[allow(clippy::too_many_arguments)]
pub(super) async fn handle_enqueue_classified(
    points: Vec<ClassifiedPoint>,
    storage: &Arc<dyn QueueStorage>,
    fallback: &Arc<Mutex<crate::queue::FallbackBuffer>>,
    fallback_retry_count: &Arc<Mutex<u32>>,
    metrics: &Arc<Mutex<Arc<Metrics>>>,
    disk_full: &Arc<AtomicBool>,
    disk_full_retry_at: &Arc<AtomicU64>,
) {
    // Bug 2.3 (2026-Q1): 内层不再 30s drop 数据；退避期已在命令分发前
    // 拦到 fallback 缓冲（见 queue_task 的 DD-18 分支），此处只负责正常写库。
    let n_points = points.len();
    // #2: 存储操作移出 tokio worker 线程，避免阻塞 channel 处理
    let storage_clone = storage.clone();
    // r15-Q3 (fix): points 用 `Arc` 共享，闭包只拿一份 clone。
    // 旧实现把 `Vec<DataPoint>` **move** 进闭包：闭包 panic / task 被取消时
    // `spawn_blocking` 返回 `Err(JoinError)`，points 已被闭包消费 →
    // `Err(e) => tracing::error!(...)` 分支**无法回退到 fallback 缓冲** →
    // 该批数据静默丢失（与 `Ok(Err((pts, e)))` 分支行为不一致）。
    // 现在调用方持有 Arc 副本，JoinError 分支也能把整批点回退进缓冲。
    let points_shared = std::sync::Arc::new(points);
    let points_for_task = points_shared.clone();
    // A9: 用 catch_unwind 包裹存储操作，避免 panic
    // 触发 spawn_blocking JoinError 后上层只能 log，无法区分"已部分写入"和"完全未写"，
    // 误判为失败重试可能引入重复数据，误判为成功则丢数据。改为捕获 panic 后
    // 转为正常错误返回，由上层 disk_full / 失败告警路径统一处理。
    //
    // Bug 170: 失败时把整批 points 一并带回（`Err((points, e))`），
    // 供下方回退到 fallback 缓冲——原实现 points 已被 move 进闭包，
    // 非磁盘满错误只能 warn 后丢弃，造成静默丢点。
    let sql_result = tokio::task::spawn_blocking(
        move || -> Result<usize, (Vec<ClassifiedPoint>, GatewayError)> {
            let inner_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                storage_clone.enqueue_classified_batch(&points_for_task)
            }));
            match inner_result {
                Ok(Ok(n)) => Ok(n),
                // 失败：把整批点原样带回调用方，便于回退缓冲
                Ok(Err(e)) => Err(((*points_for_task).clone(), e)),
                Err(p) => {
                    let msg = if let Some(s) = p.downcast_ref::<&str>() {
                        (*s).to_string()
                    } else if let Some(s) = p.downcast_ref::<String>() {
                        s.clone()
                    } else {
                        "<unknown panic>".to_string()
                    };
                    Err((
                        (*points_for_task).clone(),
                        GatewayError::Queue(format!("enqueue panic: {}", msg)),
                    ))
                }
            }
        },
    )
    .await;
    match sql_result {
        Ok(Ok(_)) => {
            // 入队成功，清除磁盘满标志（含退避时刻）
            if disk_full.load(Ordering::Relaxed) {
                disk_full.store(false, Ordering::Relaxed);
                disk_full_retry_at.store(0, Ordering::Relaxed);
                tracing::info!("disk recovered, resuming enqueue");
            }
            // Bug 183 (N01): 写成功后重置反弹计数。
            *fallback_retry_count.lock() = 0;
            // DD-17: 落库恢复 → 降级态归零（缓冲有残留时深度照实上报）。
            sync_degraded(metrics, fallback, false);
        }
        Ok(Err((pts, e))) => {
            // Bug 183 (N01): 写失败先 +1 指标，再决定如何回退。
            metrics
                .lock()
                .queue_persist
                .persist_failed
                .fetch_add(1, Ordering::Relaxed);
            let disk_full_err = is_disk_full_error(&e);
            if disk_full_err {
                disk_full.store(true, Ordering::Relaxed);
                let retry_at = mono_secs() + DISK_FULL_BACKOFF_SECS;
                disk_full_retry_at.store(retry_at, Ordering::Relaxed);
                tracing::error!(
                    "disk full detected, pausing enqueue for {}s: {}",
                    DISK_FULL_BACKOFF_SECS,
                    e
                );
            } else {
                tracing::warn!("enqueue batch failed: {}", e);
            }
            // Bug 170: 无论磁盘满还是其它 DB 错误，都把整批点回退进降级缓冲，
            // 待下次 enqueue 成功时由 DataQueue::flush_fallback 重投，
            // 不再静默丢点。缓冲已满时按优先级淘汰最低者。
            //
            // A3：磁盘满属于系统级降级事件，与上层 DataQueue::enqueue 同口径——
            // 使用哨兵计数 0，不消耗 fallback 反弹预算；否则磁盘持续满时反弹
            // 计数耗尽会把仍能容纳的数据整批丢弃，降级保护反而造成数据丢失。
            // 非磁盘满的 DB 错误才消耗预算，防止病态错误无限反弹。
            let (retained, dropped, bounce_triggered, bounce_count) = if disk_full_err {
                let mut no_bounce = 0u32;
                let mut buf = fallback.lock();
                let (retained, dropped) = crate::queue::push_classified_into_fallback(
                    &mut buf,
                    crate::queue::FALLBACK_CAPACITY,
                    pts,
                    &mut no_bounce,
                );
                (retained, dropped, false, no_bounce)
            } else {
                let mut cnt = fallback_retry_count.lock();
                let (retained, dropped) = {
                    let mut buf = fallback.lock();
                    crate::queue::push_classified_into_fallback(
                        &mut buf,
                        crate::queue::FALLBACK_CAPACITY,
                        pts,
                        &mut cnt,
                    )
                };
                // Bug 183 (N01): 若反弹到上限后被丢弃，标记一次反弹事件。
                let bounce_triggered = dropped > 0 && *cnt == 0;
                (retained, dropped, bounce_triggered, *cnt)
            };
            if dropped > 0 {
                metrics
                    .lock()
                    .queue_persist
                    .persist_dropped
                    .fetch_add(dropped as u64, Ordering::Relaxed);
                if bounce_triggered {
                    metrics
                        .lock()
                        .queue_persist
                        .fallback_bounce
                        .fetch_add(1, Ordering::Relaxed);
                }
                tracing::error!(
                    "enqueue failed: {} points ({} retained, {} dropped, bounce={})",
                    n_points,
                    retained,
                    dropped,
                    bounce_count
                );
            } else {
                tracing::info!(
                    "enqueue failed: {} points reclaimed into fallback (retained={}, bounce={})",
                    n_points,
                    retained,
                    bounce_count
                );
            }
            // DD-17: 回退后缓冲非空 = 数据只在内存里，降级态必须可见。
            sync_degraded(metrics, fallback, disk_full.load(Ordering::Relaxed));
        }
        Err(e) => {
            // r15-Q3 (fix): JoinError 分支原先只打一行日志就丢点。
            // 现在用调用方持有的 Arc 副本把整批点回退进降级缓冲，
            // 与 `Ok(Err((pts, e)))` 分支行为对齐 —— 不再静默丢点。
            let pts = (*points_shared).clone();
            metrics
                .lock()
                .queue_persist
                .persist_failed
                .fetch_add(1, Ordering::Relaxed);
            tracing::error!(
                "enqueue spawn_blocking join failed: {} — {} points reclaimed into fallback",
                e,
                pts.len()
            );
            let mut cnt = fallback_retry_count.lock();
            let (retained, dropped) = {
                let mut buf = fallback.lock();
                crate::queue::push_classified_into_fallback(
                    &mut buf,
                    crate::queue::FALLBACK_CAPACITY,
                    pts,
                    &mut cnt,
                )
            };
            if dropped > 0 {
                metrics
                    .lock()
                    .queue_persist
                    .persist_dropped
                    .fetch_add(dropped as u64, Ordering::Relaxed);
                tracing::error!(
                    "enqueue join failed: {} points ({} retained, {} dropped, bounce={})",
                    n_points,
                    retained,
                    dropped,
                    *cnt
                );
            }
            // DD-17: 同 Ok(Err) 分支——回退后必须暴露降级态。
            sync_degraded(metrics, fallback, disk_full.load(Ordering::Relaxed));
        }
    }
}
