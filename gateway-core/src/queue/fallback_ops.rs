//! fallback 缓冲恢复与冲刷：从 `queue/mod.rs` 拆出（C24 行数预算）。
//!
//! 仅承载 `DataQueue` 的 fallback 相关方法，行为与拆分前一致。

use super::*;

impl DataQueue {
    /// 将新采集点恢复到 fallback 缓冲（统一加锁、优先级淘汰、丢弃计数、降级指标与告警）。
    pub(super) fn restore_points_to_fallback(
        &self,
        points: Vec<ClassifiedPoint>,
        reason: &str,
    ) -> FallbackRestore {
        let (retained, dropped, depth) = {
            let mut buf = self.fallback_buffer.lock();
            let mut no_bounce = 0u32; // 哨兵：恢复路径不消耗反弹计数
            let (retained, dropped) =
                push_classified_into_fallback(&mut buf, FALLBACK_CAPACITY, points, &mut no_bounce);
            (retained, dropped, buf.len())
        };
        self.finish_fallback_restore(retained, dropped, depth, reason)
    }

    /// 将已缓冲条目恢复回 fallback 缓冲（flush 失败路径共用）。
    pub(super) fn restore_buffered_to_fallback(
        &self,
        points: Vec<BufferedPoint>,
        reason: &str,
    ) -> FallbackRestore {
        let (retained, dropped, depth) = {
            let mut buf = self.fallback_buffer.lock();
            let mut no_bounce = 0u32; // 哨兵：flush 自身不消耗反弹计数
            let (retained, dropped) =
                push_into_fallback(&mut buf, FALLBACK_CAPACITY, points, &mut no_bounce);
            (retained, dropped, buf.len())
        };
        self.finish_fallback_restore(retained, dropped, depth, reason)
    }

    /// 回退恢复后的统一收尾：容量淘汰计数/告警 + 降级 gauge 同步。
    fn finish_fallback_restore(
        &self,
        retained: usize,
        dropped: usize,
        depth: usize,
        reason: &str,
    ) -> FallbackRestore {
        if dropped > 0 {
            self.metrics
                .lock()
                .queue_persist
                .persist_dropped
                .fetch_add(dropped as u64, std::sync::atomic::Ordering::Relaxed);
            // 真丢数据必须每次 WARN，不容降级。
            tracing::warn!(
                "queue fallback dropping data (reason={}): {} points in memory buffer (cap={}, retained={}, dropped={})",
                reason,
                depth,
                FALLBACK_CAPACITY,
                retained,
                dropped
            );
        }
        // DD-17：降级态与缓冲深度必须可观测——数据此刻只在内存里，断电即丢。
        sync_degraded_metrics(&self.metrics, depth, true);
        FallbackRestore {
            retained,
            dropped,
            depth,
        }
    }

    /// S2: 从 fallback 缓冲数据刷新到 SQLite 队列
    ///
    /// #1 修复（数据丢失）：原实现先 `drain` 缓冲再 `tx.send`，send 失败
    /// 时（actor 已退出 / 通道满）`items` 被 drop，整批点永久丢失。    
    /// 改为：drain 后尝试 send；失败时把整批**推回缓冲头部**（复用    
    /// `push_into_fallback` 的优先级淘汰语义，超容仍按策略踢最低优先级）。    
    /// 配合 Bug 183 (N01) 反弹计数：本路径不消耗反弹轮次（哨兵 0u32），
    /// 留给下次再试；enqueue() 失败回退的同源反弹由任务侧计数。
    pub async fn flush_fallback(&self) -> GatewayResult<()> {
        let items: Vec<BufferedPoint> = {
            let mut buf = self.fallback_buffer.lock();
            if buf.is_empty() {
                // DD-17：空缓冲的 flush 说明已无内存滞留数据，降级态应归零。
                sync_degraded_metrics(&self.metrics, 0, false);
                return Ok(());
            }
            buf.drain(..).collect()
        };
        let n = items.len();
        tracing::info!("flushing {} points from fallback to SQLite", n);
        // #1：send 失败后批次已被包成 QueueCommand 移交进 mpsc；
        // 拿不回来——所以先 clone 一份完整条目作为兜底副本。
        // 兜底只在失败路径使用，正常路径 clone 很廉价（≤5000 个点）。
        let backup = items.clone();
        let has_urgent = items.iter().any(|it| it.uplink_class.is_urgent());
        for (points, class) in group_by_mode(items) {
            let classified = points
                .into_iter()
                .map(|p| ClassifiedPoint::new(p, class))
                .collect();
            if let Err(e) = self
                .tx
                .send(QueueCommand::EnqueueClassified { points: classified })
                .await
            {
                // 推回缓冲（用兜底副本）。若超容，按优先级淘汰
                // （与 enqueue 失败回退同源实现，避免策略漂移）。
                let restored =
                    self.restore_buffered_to_fallback(backup, "flush fallback send failed");
                tracing::warn!(
                    "flush fallback send failed, restored {} points to buffer (dropped by priority={}, depth={}): {}",
                    restored.retained,
                    restored.dropped,
                    restored.depth,
                    e
                );
                return Err(GatewayError::Queue(format!(
                    "flush fallback send failed ({} points restored to buffer): {}",
                    n, e
                )));
            }
        }
        // DD-17：flush 成功 → 缓冲已清空，降级态归零。
        sync_degraded_metrics(&self.metrics, 0, false);
        if has_urgent {
            self.urgent_notify.notify_one();
        }
        Ok(())
    }

    /// P4：**同步**冲刷 fallback 缓冲到存储后端（**不经 actor 通道**）。
    ///
    /// 供硬件看门狗 abort 前使用。看门狗触发的正是「进程卡死」场景，此时
    /// queue actor 可能已无法被调度——走 `tx.send` 的异步 [`Self::flush_fallback`]
    /// 会永久挂住（看门狗的 3s 超时最终仍会 abort，数据照样丢）。
    ///
    /// 本方法在调用线程内直接调用存储后端（后端自带锁，见 `QueueStorage`
    /// 契约「实现方负责内部同步」），因此即使 tokio 运行时卡死也能把内存中的
    /// 待落库数据写进 SQLite。
    ///
    /// 写失败时按与 `flush_fallback` 相同的语义把数据点推回缓冲头部，
    /// 保证「冲刷失败 ≠ 丢数据」。
    pub fn flush_fallback_sync(&self) -> GatewayResult<usize> {
        let items: Vec<BufferedPoint> = {
            let mut buf = self.fallback_buffer.lock();
            if buf.is_empty() {
                return Ok(0);
            }
            buf.drain(..).collect()
        };
        let n = items.len();
        let backup = items.clone();
        let mut inserted = 0usize;
        let mut failure = None;
        for (points, class) in group_by_mode(items) {
            let res = match class {
                UplinkClass::HistoryOnly => self.storage.enqueue_history_batch(&points),
                UplinkClass::Urgent => self.storage.enqueue_urgent_batch(&points),
                UplinkClass::Periodic => self.storage.enqueue_batch(&points),
            };
            match res {
                Ok(k) => inserted += k,
                Err(e) => {
                    failure = Some(e);
                    break;
                }
            }
        }
        match failure {
            None => {
                if inserted < n {
                    // 部分坏点被跳过（逐行 INSERT 失败）——与普通入队路径同一语义。
                    tracing::warn!(
                        "sync flush fallback: inserted {}/{} points (bad points skipped)",
                        inserted,
                        n
                    );
                }
                // DD-17：同步冲刷成功 → 内存已无滞留数据。
                sync_degraded_metrics(&self.metrics, 0, false);
                Ok(inserted)
            }
            Some(e) => {
                let restored =
                    self.restore_buffered_to_fallback(backup, "sync flush fallback failed");
                tracing::warn!(
                    "sync flush fallback failed, restored {} points to buffer (dropped by priority={}, depth={}): {}",
                    restored.retained,
                    restored.dropped,
                    restored.depth,
                    e
                );
                Err(e)
            }
        }
    }
}
