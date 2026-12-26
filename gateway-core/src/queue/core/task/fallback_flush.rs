//! 周期 tick 主动冲刷 fallback 缓冲。
//!
//! 从 `task.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;

use crate::engine::error::GatewayError;
use crate::engine::metrics::Metrics;
use crate::queue::storage::QueueStorage;
use crate::queue::{BufferedPoint, FallbackBuffer};

use super::disk_full::{
    disk_full_backoff_active, is_disk_full_error, mono_secs, reclaim_fallback_points,
    sync_degraded, DISK_FULL_BACKOFF_SECS,
};

/// #3 修复（数据丢失）：fallback 缓冲只在「下次 enqueue」时被上层 flush——采集
/// 停止 / 进程静默期间缓冲的 5000 点在重启时全部丢失。每 30s tick 主动尝试把
/// fallback 缓冲 drain 出来落盘。
///
/// 失败时按原路径回退（用 `fallback_retry_count` 走反弹语义），避免与上层
/// enqueue 路径行为漂移。
#[allow(clippy::too_many_arguments)]
pub(super) async fn flush_fallback_if_needed(
    storage: &Arc<dyn QueueStorage>,
    fallback: &Arc<Mutex<FallbackBuffer>>,
    fallback_retry_count: &Arc<Mutex<u32>>,
    metrics: &Arc<Mutex<Arc<Metrics>>>,
    disk_full: &Arc<AtomicBool>,
    disk_full_retry_at: &Arc<AtomicU64>,
) {
    if fallback.lock().is_empty() {
        return;
    }
    // A3：磁盘满退避窗口内不要 drain 缓冲去撞注定失败的写——否则每 30s tick
    // 都会消耗一次 fallback 反弹预算并最终把整个缓冲判丢。退避到期后再探测。
    if disk_full_backoff_active(disk_full, disk_full_retry_at) {
        return;
    }
    // #106 (fix): items 改用 Arc 共享。旧实现把 Vec move 进 spawn_blocking
    // 闭包，一旦 JoinError（task 被取消 / runtime 关闭），整批点随闭包被
    // drop → 永久丢点。现在调用方保留 Arc 副本，JoinError 分支可把整批点
    // 重新塞回 fallback 缓冲待下次重试（与 enqueue 路径 r15-Q3 同范式）。
    let items_shared = Arc::new(fallback.lock().drain(..).collect::<Vec<BufferedPoint>>());
    let items_for_task = items_shared.clone();
    let n = items_shared.len();
    let storage_clone = storage.clone();
    let fallback_clone = fallback.clone();
    let retry_count_clone = fallback_retry_count.clone();
    let metrics_clone = metrics.clone();
    let sql_result = tokio::task::spawn_blocking(
        move || -> Result<usize, (Vec<BufferedPoint>, GatewayError)> {
            let inner = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let mut inserted = 0usize;
                for (points, class) in crate::queue::group_by_mode((*items_for_task).clone()) {
                    let n = match class {
                        crate::queue::UplinkClass::HistoryOnly => {
                            storage_clone.enqueue_history_batch(&points)?
                        }
                        crate::queue::UplinkClass::Urgent => {
                            storage_clone.enqueue_urgent_batch(&points)?
                        }
                        crate::queue::UplinkClass::Periodic => {
                            storage_clone.enqueue_batch(&points)?
                        }
                    };
                    inserted += n;
                }
                Ok::<usize, GatewayError>(inserted)
            }));
            match inner {
                Ok(Ok(n)) => Ok(n),
                Ok(Err(e)) => Err(((*items_for_task).clone(), e)),
                Err(p) => {
                    let msg = p
                        .downcast_ref::<&str>()
                        .map(|s| (*s).to_string())
                        .or_else(|| p.downcast_ref::<String>().cloned())
                        .unwrap_or_else(|| "<unknown panic>".to_string());
                    Err((
                        (*items_for_task).clone(),
                        GatewayError::Queue(format!("fallback flush panic: {}", msg)),
                    ))
                }
            }
        },
    )
    .await;
    match sql_result {
        Ok(Ok(_)) => {
            // 写成功后重置反弹计数
            *retry_count_clone.lock() = 0;
            // DD-18: tick 冲刷成功即视为磁盘恢复探测通过，解除暂停。
            if disk_full.load(Ordering::Relaxed) {
                disk_full.store(false, Ordering::Relaxed);
                disk_full_retry_at.store(0, Ordering::Relaxed);
                tracing::info!("disk recovered (fallback flush by tick), resuming enqueue");
            }
            sync_degraded(metrics, fallback, false);
            tracing::info!("fallback flush by tick: {} points persisted to SQLite", n);
        }
        Ok(Err((pts, e))) => {
            metrics_clone
                .lock()
                .queue_persist
                .persist_failed
                .fetch_add(1, Ordering::Relaxed);
            let disk_full_err = is_disk_full_error(&e);
            if disk_full_err {
                // DD-18: 冲刷探测仍失败 → 重新退避，避免每批都撞注定失败的写。
                disk_full.store(true, Ordering::Relaxed);
                disk_full_retry_at.store(mono_secs() + DISK_FULL_BACKOFF_SECS, Ordering::Relaxed);
                tracing::warn!(
                    "fallback flush: disk full, retry in {}s: {}",
                    DISK_FULL_BACKOFF_SECS,
                    e
                );
            } else {
                tracing::warn!("fallback flush failed: {}", e);
            }
            // 写失败：回退到 fallback 缓冲。复用 push_into_fallback
            // 走反弹计数与优先级淘汰。
            // A3：磁盘满属于系统级降级，使用哨兵计数不消耗反弹预算（同 DataQueue::enqueue）；
            // 否则磁盘持续满时每 30s 探测一次，5 次后整批缓冲会被判丢。
            let (retained, dropped, bounce_triggered, bounce_count) = if disk_full_err {
                let mut no_bounce = 0u32;
                let mut buf = fallback_clone.lock();
                let (retained, dropped) = crate::queue::push_into_fallback(
                    &mut buf,
                    crate::queue::FALLBACK_CAPACITY,
                    pts,
                    &mut no_bounce,
                );
                (retained, dropped, false, no_bounce)
            } else {
                let mut cnt = retry_count_clone.lock();
                let (retained, dropped) = {
                    let mut buf = fallback_clone.lock();
                    crate::queue::push_into_fallback(
                        &mut buf,
                        crate::queue::FALLBACK_CAPACITY,
                        pts,
                        &mut cnt,
                    )
                };
                let bounce_triggered = dropped > 0 && *cnt == 0;
                (retained, dropped, bounce_triggered, *cnt)
            };
            if dropped > 0 {
                metrics_clone
                    .lock()
                    .queue_persist
                    .persist_dropped
                    .fetch_add(dropped as u64, Ordering::Relaxed);
                if bounce_triggered {
                    metrics_clone
                        .lock()
                        .queue_persist
                        .fallback_bounce
                        .fetch_add(1, Ordering::Relaxed);
                }
            }
            tracing::info!(
                "fallback flush: {} points reclaimed to buffer (retained={}, dropped={}, bounce={})",
                n,
                retained,
                dropped,
                bounce_count
            );
            // DD-17: 冲刷失败后缓冲仍有数据 → 降级态照实上报。
            sync_degraded(metrics, fallback, disk_full.load(Ordering::Relaxed));
        }
        Err(e) => {
            // #106 (fix): JoinError 不再永久丢掉整批点。从调用方
            // 持有的 Arc 副本取回全部点，按正常反弹语义塞回
            // fallback 缓冲待下次重试；同时打 error + 递增失败指标。
            metrics_clone
                .lock()
                .queue_persist
                .persist_failed
                .fetch_add(1, Ordering::Relaxed);
            let pts = (*items_shared).clone();
            let (retained, dropped) =
                reclaim_fallback_points(&pts, &fallback_clone, &retry_count_clone, &metrics_clone);
            tracing::error!(
                "fallback flush spawn_blocking join failed: {} — {} points reclaimed into fallback (retained={}, dropped={})",
                e,
                n,
                retained,
                dropped
            );
            // DD-17: JoinError 回退后数据仍在内存，降级态必须可见。
            sync_degraded(metrics, fallback, disk_full.load(Ordering::Relaxed));
        }
    }
}
