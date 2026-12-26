//! Dequeue 反压 / 陈旧 in_flight 清理与快照折叠。
//!
//! 从 `task.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::Ordering;
use std::sync::Arc;

use parking_lot::Mutex;

use crate::engine::error::{GatewayError, GatewayResult};
use crate::engine::metrics::Metrics;
use crate::engine::model::DataPoint;
use crate::queue::storage::QueueStorage;
use crate::queue::QueuedItem;

/// 修复(审查#B6)：Dequeue 的反压 / 陈旧 in_flight 清理逻辑从 match 分支中抽离，
/// 原分支用 `continue` 跳过本轮循环，但 `continue` 无法跨越 catch_unwind 用的
/// async 块边界，故改为返回值语义（返回空批 = 本次拒绝 dequeue）。
///
/// #104 (fix): 返回类型由 `Vec<QueuedItem>` 改为 `GatewayResult<Vec<QueuedItem>>`。
/// 反压与「队列确实为空」仍返回 `Ok(空批)`；只有存储层真实报错（DB Err /
/// JoinError）才返回 `Err`，避免「DB 错误伪装成空队列 → 北向静默无数据、
/// 既不告警也不触发熔断」。
pub(super) async fn dequeue_with_backpressure(
    storage: &Arc<dyn QueueStorage>,
    limit: usize,
    cutoff: i64,
    snapshot: bool,
    urgent_only: bool,
    metrics: &Arc<Mutex<Arc<Metrics>>>,
) -> GatewayResult<Vec<QueuedItem>> {
    let cur_in_flight = storage.in_flight_count();
    if cur_in_flight >= super::super::limit::MAX_IN_FLIGHT {
        // 释放陈旧 in_flight（5 分钟未确认），避免 broker 长时间不可达，
        // 永久卡死 dequeue
        let cutoff_ts = DataPoint::now() - 5 * 60 * 1000;
        let storage_clone = storage.clone();
        // E-4：区分「0 条陈旧行」与「DB 清理失败」。旧实现 `unwrap_or(0)` 把 DB 错误
        // 当成 0 条释放，随后走到下方「无陈旧行 → broker 背压」分支，真实故障被误诊。
        let released = match tokio::task::spawn_blocking(move || {
            storage_clone.cleanup_stale_in_flight(cutoff_ts)
        })
        .await
        {
            Ok(Ok(n)) => n,
            Ok(Err(e)) => {
                tracing::error!(
                    "cleanup_stale_in_flight failed (in_flight {} >= limit {}): {}",
                    cur_in_flight,
                    super::super::limit::MAX_IN_FLIGHT,
                    e
                );
                return Ok(Vec::new());
            }
            Err(e) => {
                tracing::error!("cleanup_stale_in_flight join failed: {}", e);
                return Ok(Vec::new());
            }
        };
        if released > 0 {
            tracing::warn!(
                "in_flight {} >= hard limit {}, released {} stale in_flight rows to recover",
                cur_in_flight,
                super::super::limit::MAX_IN_FLIGHT,
                released
            );
            if storage.in_flight_count() >= super::super::limit::MAX_IN_FLIGHT {
                if snapshot {
                    collapse_quietly(storage).await;
                }
                return Ok(Vec::new());
            }
        } else {
            tracing::warn!(
                "in_flight {} >= hard limit {}, refusing dequeue (no stale rows to release; broker backpressure)",
                cur_in_flight,
                super::super::limit::MAX_IN_FLIGHT
            );
            if snapshot {
                // 反压期间不发数据，但仍把积压收敛到「每点位最新一行」，
                // 避免旧样本持续占磁盘、把队列水位推到淘汰阈值。
                collapse_quietly(storage).await;
            }
            return Ok(Vec::new());
        }
    }
    let storage_clone = storage.clone();
    // r15-Q2 (fix): 旧实现 `dequeue_batch(limit).unwrap_or_default()` 把 DB 错误
    // 伪装成「队列为空」——上层拿到空批，无法区分「确实没有数据」与「DB 查询失败」
    // → 表现为**北向静默无数据**（采集正常、MQTT 收不到东西、日志无异常）。
    // #104 (fix): 现在 DB Err / JoinError 一律打 error + 递增 persist_failed +
    // 上抛 Err；空批只代表「存储层成功返回 0 行」或「反压拒绝」。
    match tokio::task::spawn_blocking(move || {
        if urgent_only {
            storage_clone.dequeue_urgent_batch(limit)
        } else if snapshot {
            storage_clone.dequeue_snapshot_batch(limit, cutoff)
        } else {
            storage_clone.dequeue_batch(limit)
        }
    })
    .await
    {
        Ok(Ok(items)) => Ok(items),
        Ok(Err(e)) => {
            metrics
                .lock()
                .queue_persist
                .persist_failed
                .fetch_add(1, Ordering::Relaxed);
            tracing::error!(
                "dequeue_batch failed (DB error): {} — the batch is NOT empty, it is UNREADABLE; \
                 returning Err so the northbound can detect the failure",
                e
            );
            Err(GatewayError::Queue(format!(
                "dequeue_batch failed (DB error): {}",
                e
            )))
        }
        Err(e) => {
            metrics
                .lock()
                .queue_persist
                .persist_failed
                .fetch_add(1, Ordering::Relaxed);
            tracing::error!("dequeue spawn_blocking failed: {}", e);
            Err(GatewayError::Queue(format!(
                "dequeue spawn_blocking failed: {}",
                e
            )))
        }
    }
}

/// 反压时做一次快照折叠：不发数据，只把积压收敛到「每点位最新一行」。
/// 失败只记日志，不影响反压返回（反压本身是正常路径）。
async fn collapse_quietly(storage: &Arc<dyn QueueStorage>) {
    let storage = storage.clone();
    match tokio::task::spawn_blocking(move || storage.collapse_snapshot()).await {
        Ok(Ok(r)) if r.superseded == 0 => {}
        Ok(Ok(r)) => tracing::debug!(
            "snapshot collapse under backpressure: {} rows",
            r.superseded
        ),
        Ok(Err(e)) => tracing::warn!("snapshot collapse failed under backpressure: {}", e),
        Err(e) => tracing::warn!("snapshot collapse join failed: {}", e),
    }
}
