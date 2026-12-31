//! 队列处理 task（§10）
//!
//! queue_task 通过 mpsc 通道串行处理 Enqueue / Dequeue / Ack / Release / Len / Drain / History 命令。
//! 存储后端通过 QueueStorage trait 注入，支持 SQLite（生产）和 Memory（测试）等后端。
//!
//! #2: 存储操作通过 spawn_blocking 执行，避免阻塞 tokio worker。
//! A9: enqueue 操作用 catch_unwind 包裹，避免 panic 导致 JoinError 无法区分"已部分写入"和"完全未写"。
//! Bug 81: 磁盘满保护（仅 SQLite 后端触发）：检测到 SQLITE_FULL/IOERR 后暂停入队，退避期内丢弃数据。
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：命令枚举、queue_task 主循环、Ack/Release/Len/Drain/History 等命令分支
//! - `enqueue`：Enqueue 写库与失败回退
//! - `dequeue`：反压 / 陈旧 in_flight 清理 / 快照折叠
//! - `disk_full`：磁盘满判定、fallback 回退、降级态指标
//! - `fallback_flush`：周期 tick 主动冲刷 fallback 缓冲
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use futures::FutureExt;

use tokio::sync::{mpsc, oneshot, Notify};

use crate::engine::error::{GatewayError, GatewayResult};
use crate::engine::metrics::Metrics;

mod diag_handlers;

mod dequeue;
mod disk_full;
mod enqueue;
mod fallback_flush;

use dequeue::dequeue_with_backpressure;
use disk_full::{disk_full_backoff_active, sync_degraded};
use enqueue::handle_enqueue_classified;
use fallback_flush::flush_fallback_if_needed;

#[cfg(test)]
use disk_full::{is_disk_full_error, reclaim_fallback_points, sqlite_code_from_message};

use crate::engine::model::DataPoint;

use super::item::{ClassifiedPoint, QueuedItem};

use crate::queue::storage::{HistoryQueryResult, QueueStorage, SnapshotCollapse};

/// 队列命令
pub(crate) enum QueueCommand {
    /// 按上行分类混合入队（本地历史 + 周期上行 + 紧急上行）。
    EnqueueClassified {
        points: Vec<ClassifiedPoint>,
    },
    Dequeue {
        limit: usize,
        // #104 (fix): DB 错误必须上抛，reply 从裸 Vec 改为 Result。
        reply: oneshot::Sender<GatewayResult<Vec<QueuedItem>>>,
    },
    /// 仅出队紧急上行行（变化立即上报唤醒路径）。
    DequeueUrgent {
        limit: usize,
        reply: oneshot::Sender<GatewayResult<Vec<QueuedItem>>>,
    },
    /// 把已落库的仅历史行原地升级为待上行行。
    Promote {
        points: Vec<DataPoint>,
        class: super::item::UplinkClass,
    },
    /// 快照出队：每个点位只返回最新一行，且只取 `id <= cutoff` 的行。
    DequeueSnapshot {
        limit: usize,
        /// 周期出队上界（折叠时刻的 `MAX(id)`），用于隔离本周期新到的样本。
        cutoff: i64,
        // #104 (fix): 同上，DB 错误不再伪装成空批。
        reply: oneshot::Sender<GatewayResult<Vec<QueuedItem>>>,
    },
    /// 快照折叠：只标记不发送。返回折叠行数与本周期出队上界。
    CollapseSnapshot {
        // P0-6：DB/Join 错误必须上抛，不能让调用方把失败误当 unrestricted 继续排空
        reply: oneshot::Sender<GatewayResult<SnapshotCollapse>>,
    },
    /// 确认已发送并标记 delivered；历史行由 retention / 容量回收删除。
    ///
    /// 带 reply：存储层 ack 失败必须回传给调用方，否则调用方无法得知
    /// 「数据没被标记送达」，也就无法据此 release 重投或告警（此前该错误只
    /// 在 actor 内 warn 一声就吞掉，MQTT 与模拟消费者两条路径都拿不到）。
    Ack {
        ids: Vec<i64>,
        reply: oneshot::Sender<GatewayResult<()>>,
    },
    /// 释放 in_flight 标志（不删除数据），让下次 dequeue 能重新取到
    Release(Vec<i64>),
    Len(oneshot::Sender<usize>),
    /// 队列表总行数（含已送达 / 仅本地历史行，用于容量压力判定）
    TotalLen(oneshot::Sender<usize>),
    /// 等待未送达队列排空（所有数据已 ack 标记 delivered）
    Drain(oneshot::Sender<()>),
    /// P2-1：带降采样与分页元信息的历史查询（N-10 起为唯一历史查询命令）。
    HistoryEx {
        point_id: String,
        start: i64,
        end: i64,
        limit: usize,
        /// 时间桶宽度（秒），None/0 = 不降采样
        bucket_secs: Option<u32>,
        reply: oneshot::Sender<GatewayResult<HistoryQueryResult>>,
    },
    /// 设置历史数据保留天数（旧接口，同时作用于原始与聚合表；None = 不限）
    SetStorageRetention(Option<u32>),
    /// 分别设置原始历史与聚合历史的保留天数（None = 不限）
    SetStorageRetentionPolicy {
        raw_days: Option<u32>,
        aggregated_days: Option<u32>,
    },
    /// 设置聚合表行数上限（在线生效，下一次维护立即按新上限裁剪）
    SetStorageMaxAggregatedRows(i64),
    /// v2.0: 查询最旧一条持久化数据的时间戳（unix 毫秒），用于历史保留跨度统计。
    /// None = 无历史数据。
    OldestTs(oneshot::Sender<Option<i64>>),
    /// 按点位统计窗口内实际落库的样本数（诊断：数据压缩页的真实压缩量）。
    StoredCounts {
        start: i64,
        end: i64,
        reply: oneshot::Sender<GatewayResult<std::collections::HashMap<String, i64>>>,
    },
    /// 采集量趋势：按时间桶统计各质量样本数（概览页趋势图）。
    CollectTrend {
        start: i64,
        end: i64,
        bucket_ms: i64,
        reply: oneshot::Sender<GatewayResult<Vec<crate::queue::storage::TrendBucket>>>,
    },
}

/// 队列处理 task
///
/// 通过 `Arc<dyn QueueStorage>` 注入存储后端，支持 SQLite / Memory 等。
/// 所有存储操作通过 spawn_blocking 执行，避免阻塞 tokio worker。
///
/// Bug 170: `fallback` 与 `DataQueue` 共享同一降级缓冲——SQLite 写失败（磁盘满或
/// 非磁盘满的 DB 错误）时，把整批数据点回退进该缓冲，避免静默丢数据。
pub(crate) async fn queue_task(
    storage: Arc<dyn QueueStorage>,
    mut rx: mpsc::Receiver<QueueCommand>,
    notify: Arc<Notify>,
    fallback: Arc<parking_lot::Mutex<crate::queue::FallbackBuffer>>,
    // Bug 183 (N01): 反弹轮次累计 + 写失败指标注入。
    fallback_retry_count: Arc<parking_lot::Mutex<u32>>,
    // Bug T6: 与 DataQueue 共享同一 `Arc<Mutex<Arc<Metrics>>>` 句柄。
    // `set_metrics` 注入真实指标后本任务计数同步生效（原为独立占位对象，
    // 写失败 / 丢弃计数永远写进无人读取的 Metrics）。
    metrics: Arc<parking_lot::Mutex<Arc<Metrics>>>,
) -> GatewayResult<()> {
    // 磁盘满保护标志：检测到磁盘满后暂停入队，避免 SQLite 损坏（仅 SQLite 后端触发）
    let disk_full = Arc::new(AtomicBool::new(false));
    let disk_full_retry_at = Arc::new(std::sync::atomic::AtomicU64::new(0));

    // 定期维护定时器
    let mut cleanup_interval = tokio::time::interval(std::time::Duration::from_secs(30));
    // 等待排空的调用方（优雅退出时）
    let mut pending_drain: Option<oneshot::Sender<()>> = None;

    // W3: 队列循环看门狗心跳（60s 超时）
    let queue_hb = crate::engine::monitor::heartbeat::get()
        .register("queue", 60_000)
        .await;

    loop {
        // W3: 心跳
        queue_hb.kick();
        tokio::select! {
            cmd = rx.recv() => {
                let Some(cmd) = cmd else { break; };
                // DD-18: 磁盘满退避期内**真正暂停写库**——本批直接进 fallback 缓冲，
                // 不再反复触发注定失败的 SQLite 写入。此前 disk_full / disk_full_retry_at
                // 只写不读，日志却宣称「pausing enqueue」，现场据此误判队列已停。
                // 退避到期后放行一次写库探测：成功清标志，失败重新退避（见 enqueue 模块）。
                let cmd = match cmd {
                    QueueCommand::EnqueueClassified { points }
                        if disk_full_backoff_active(&disk_full, &disk_full_retry_at) =>
                    {
                        let n = points.len();
                        let (_retained, dropped) = {
                            let mut buf = fallback.lock();
                            let mut no_bounce = 0u32;
                            crate::queue::push_classified_into_fallback(
                                &mut buf,
                                crate::queue::FALLBACK_CAPACITY,
                                points,
                                &mut no_bounce,
                            )
                        };
                        if dropped > 0 {
                            metrics
                                .lock()
                                .queue_persist
                                .persist_dropped
                                .fetch_add(dropped as u64, Ordering::Relaxed);
                        }
                        sync_degraded(&metrics, &fallback, true);
                        tracing::debug!(
                            "queue write paused (disk full backoff): {} points buffered (depth={}, dropped={})",
                            n,
                            fallback.lock().len(),
                            dropped
                        );
                        continue;
                    }
                    other => other,
                };
                // 修复(审查#B6)：单条命令处理逻辑用 catch_unwind 包裹，
                // queue_task 由 spawn_catch_unwind 启动且不会重启，此前任一命令
                // panic 都会 drop 掉 future 并丢弃 mpsc::Receiver，导致队列静默停摆。
                let handled = std::panic::AssertUnwindSafe(async {
                    match cmd {
                        QueueCommand::EnqueueClassified { points } => {
                            handle_enqueue_classified(
                                points,
                                &storage,
                                &fallback,
                                &fallback_retry_count,
                                &metrics,
                                &disk_full,
                                &disk_full_retry_at,
                            )
                            .await;
                        }
                        QueueCommand::Dequeue { limit, reply } => {
                            // A2: in_flight 硬上限检查——超限时拒绝 dequeue，反压采集层，
                            // 避免 broker 长时间不 ACK 导致 in_flight 无限增长撑爆存储。
                            // #5 修复：硬上限分支主动跑一次 stale in_flight 清理
                            // （cutoff 与 storage.maintenance 内部一致：5 分钟前），见
                            // dequeue_with_backpressure。
                            let items = dequeue_with_backpressure(
                                &storage,
                                limit,
                                i64::MAX,
                                false,
                                false,
                                &metrics,
                            )
                            .await;
                            if let Ok(ref batch) = items {
                                if !batch.is_empty() {
                                    let n = storage.in_flight_count();
                                    if n > 5000 {
                                        tracing::warn!(
                                            "in_flight count {} exceeds 5000, broker may be slow",
                                            n
                                        );
                                    }
                                }
                            }
                            let _ = reply.send(items);
                        }
                        QueueCommand::Promote { points, class } => {
                            let storage_clone = storage.clone();
                            let result = tokio::task::spawn_blocking(move || {
                                storage_clone.promote_history_batch(&points, class)
                            })
                            .await;
                            match result {
                                Ok(Ok(n)) => {
                                    if n > 0 {
                                        tracing::debug!(
                                            "promoted {} history rows to {}",
                                            n,
                                            class.as_str()
                                        );
                                    }
                                }
                                Ok(Err(e)) => {
                                    tracing::warn!("promote history rows failed: {}", e);
                                    metrics
                                        .lock()
                                        .queue_persist
                                        .persist_failed
                                        .fetch_add(1, Ordering::Relaxed);
                                }
                                Err(e) => {
                                    tracing::warn!("promote history join failed: {}", e);
                                }
                            }
                        }
                        QueueCommand::DequeueUrgent { limit, reply } => {
                            let items = dequeue_with_backpressure(
                                &storage,
                                limit,
                                i64::MAX,
                                false,
                                true,
                                &metrics,
                            )
                            .await;
                            let _ = reply.send(items);
                        }
                        QueueCommand::CollapseSnapshot { reply } => {
                            let storage_clone = storage.clone();
                            let result = match tokio::task::spawn_blocking(move || {
                                storage_clone.collapse_snapshot()
                            })
                            .await
                            {
                                Ok(r) => r,
                                Err(e) => {
                                    tracing::warn!("snapshot collapse join failed: {}", e);
                                    Err(GatewayError::Queue(format!(
                                        "snapshot collapse join failed: {}",
                                        e
                                    )))
                                }
                            };
                            if let Err(e) = &result {
                                tracing::warn!("snapshot collapse failed: {}", e);
                                metrics
                                    .lock()
                                    .queue_persist
                                    .persist_failed
                                    .fetch_add(1, Ordering::Relaxed);
                            }
                            let _ = reply.send(result);
                        }
                        QueueCommand::DequeueSnapshot {
                            limit,
                            cutoff,
                            reply,
                        } => {
                            // 与普通出队共享反压 / 陈旧 in_flight 清理逻辑，
                            // 仅出队语句不同（按点位取最新一行 + 周期 cutoff）。
                            let items = dequeue_with_backpressure(
                                &storage, limit, cutoff, true, false, &metrics,
                            )
                            .await;
                            if let Ok(ref batch) = items {
                                if !batch.is_empty() {
                                    let n = storage.in_flight_count();
                                    if n > 5000 {
                                        tracing::warn!(
                                            "in_flight count {} exceeds 5000, broker may be slow",
                                            n
                                        );
                                    }
                                }
                            }
                            let _ = reply.send(items);
                        }
                        QueueCommand::Ack { ids, reply } => {
                            // #2: ack_batch 走 spawn_blocking
                            let storage_clone = storage.clone();
                            let ack_result = tokio::task::spawn_blocking(move || {
                                storage_clone.ack_batch(&ids)
                            })
                            .await;
                            // 错误回传给调用方：ack 失败意味着数据并未被删除，
                            // 调用方需要知道才能 release 重投 / 告警。
                            let ack_outcome: GatewayResult<()> = match ack_result {
                                Ok(Ok(())) => Ok(()),
                                Ok(Err(e)) => {
                                    tracing::warn!("ack batch failed: {}", e);
                                    Err(GatewayError::Queue(format!("ack batch failed: {}", e)))
                                }
                                Err(e) => {
                                    tracing::error!("ack spawn_blocking failed: {}", e);
                                    Err(GatewayError::Queue(format!(
                                        "ack spawn_blocking failed: {}",
                                        e
                                    )))
                                }
                            };
                            let _ = reply.send(ack_outcome);
                            // 队列已空且有等待排空的调用方：通知
                            if pending_drain.is_some() && storage.is_empty() {
                                if let Some(tx) = pending_drain.take() {
                                    let _ = tx.send(());
                                }
                                notify.notify_waiters();
                            }
                        }
                        QueueCommand::Release(ids) => {
                            // #2: release_in_flight 走 spawn_blocking。
                            // #105 (fix): 旧实现 `let _ = ...await` 把 DB 错误与
                            // JoinError 全部丢弃——in_flight 行一直卡着，要等 5 分钟
                            // 才被 stale 清理。现在错误必须打日志 + 递增失败指标，
                            // 让运维能立刻看到 release 失败；不 panic（actor 不能停）。
                            let n_ids = ids.len();
                            let storage_clone = storage.clone();
                            match tokio::task::spawn_blocking(move || {
                                storage_clone.release_in_flight(&ids)
                            })
                            .await
                            {
                                Ok(Ok(())) => {}
                                Ok(Err(e)) => {
                                    metrics
                                        .lock()
                                        .queue_persist
                                        .persist_failed
                                        .fetch_add(1, Ordering::Relaxed);
                                    tracing::error!(
                                        "release_in_flight failed for {} ids: {} — rows stay in_flight until stale cleanup",
                                        n_ids,
                                        e
                                    );
                                }
                                Err(e) => {
                                    metrics
                                        .lock()
                                        .queue_persist
                                        .persist_failed
                                        .fetch_add(1, Ordering::Relaxed);
                                    tracing::error!(
                                        "release_in_flight spawn_blocking failed for {} ids: {}",
                                        n_ids,
                                        e
                                    );
                                }
                            }
                        }
                        QueueCommand::Len(reply) => {
                            let len = storage.len();
                            let _ = reply.send(len);
                        }
                        QueueCommand::TotalLen(reply) => {
                            let total = storage.total_len();
                            let _ = reply.send(total);
                        }
                        QueueCommand::Drain(reply) => {
                            if storage.is_empty() {
                                let _ = reply.send(());
                            } else {
                                pending_drain = Some(reply);
                            }
                        }
                        QueueCommand::HistoryEx {
                            point_id,
                            start,
                            end,
                            limit,
                            bucket_secs,
                            reply,
                        } => {
                            // P2-1：降采样查询同样走 spawn_blocking；
                            // 与 History 不同，这里的错误必须回传给调用方
                            // （由 web 层转 500），不能吞成空结果。
                            let storage_clone = storage.clone();
                            let result = match tokio::task::spawn_blocking(move || {
                                storage_clone.history_query_ex(
                                    &point_id,
                                    start,
                                    end,
                                    limit,
                                    bucket_secs,
                                )
                            })
                            .await
                            {
                                Ok(result) => result,
                                Err(e) => Err(GatewayError::Queue(format!(
                                    "history_ex spawn_blocking failed: {}",
                                    e
                                ))),
                            };
                            let _ = reply.send(result);
                        }
                        QueueCommand::SetStorageRetention(days) => {
                            // 仅更新内存槽位（锁内赋值，无 IO），无需 spawn_blocking；
                            // 实际截断由 maintenance 周期按新的保留天数执行
                            storage.set_storage_retention_days(days);
                        }
                        QueueCommand::SetStorageRetentionPolicy {
                            raw_days,
                            aggregated_days,
                        } => {
                            storage.set_storage_retention_policy(raw_days, aggregated_days);
                        }
                        QueueCommand::SetStorageMaxAggregatedRows(rows) => {
                            storage.set_storage_max_aggregated_rows(rows);
                        }
                        QueueCommand::OldestTs(reply) => {
                            diag_handlers::oldest_ts(storage.clone(), reply).await;
                        }
                        QueueCommand::StoredCounts { start, end, reply } => {
                            diag_handlers::stored_counts(storage.clone(), start, end, reply).await;
                        }
                        QueueCommand::CollectTrend {
                            start,
                            end,
                            bucket_ms,
                            reply,
                        } => {
                            diag_handlers::collect_trend(
                                storage.clone(),
                                start,
                                end,
                                bucket_ms,
                                reply,
                            )
                            .await;
                        }
                    }
                })
                .catch_unwind()
                .await;
                if let Err(p) = handled {
                    let msg = if let Some(s) = p.downcast_ref::<&str>() {
                        (*s).to_string()
                    } else if let Some(s) = p.downcast_ref::<String>() {
                        s.clone()
                    } else {
                        "<unknown panic>".to_string()
                    };
                    // 修复(审查#B6)：单条命令 panic 不终止 actor，仅丢弃本条命令
                    metrics.lock().inc_task_panic("queue_task");
                    tracing::error!(
                        "queue_task command handler panicked, command dropped: {}",
                        msg
                    );
                }
            }
            _ = cleanup_interval.tick() => {
                // 定期维护（retention + WAL checkpoint + aggregation 等）
                if storage.needs_maintenance() {
                    let storage_clone = storage.clone();
                    // P3: 维护结果不再静默丢弃——此前 maintenance 内部失败
                    // （WAL checkpoint / 定时备份 / retention 清理 / 分钟聚合）
                    // 、spawn_blocking 的 JoinError 都无任何日志，问题不可见。
                    let join_result = tokio::task::spawn_blocking(move || {
                        storage_clone.maintenance()
                    })
                    .await;
                    match join_result {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => tracing::warn!("queue maintenance failed: {}", e),
                        Err(e) => tracing::error!("maintenance spawn_blocking failed: {}", e),
                    }
                }
                // 周期 tick 主动冲刷 fallback 缓冲（见 fallback_flush 模块）。
                flush_fallback_if_needed(
                    &storage,
                    &fallback,
                    &fallback_retry_count,
                    &metrics,
                    &disk_full,
                    &disk_full_retry_at,
                )
                .await;
                // 等待排空的调用方检查
                if pending_drain.is_some() && storage.is_empty() {
                    if let Some(tx) = pending_drain.take() {
                        let _ = tx.send(());
                    }
                }
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests;
