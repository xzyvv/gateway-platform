//! 总线事务通道的排队守卫、出队前置处理与重试判定。
//!
//! 从 `bus/mod.rs` 拆分（C24 行数预算），行为不变。

use std::sync::Arc;

use tokio::sync::mpsc;

use crate::engine::metrics::Metrics;
use crate::south::protocol::CollectorError;

use super::BusTransaction;

/// 事务通道的 Drop 守卫：总线 task 退出（正常返回 / 被 `abort` / panic）时，
/// 把通道里**尚未取出**的事务逐条扣回排队深度。
///
/// 排队深度只在 `BusManager` 入队成功后 +1（`inc_bus_queue_depth`），唯一的 -1
/// 在 [`prepare_dequeued`]（主循环取出事务时）。task 被 `close_task` / 热重载 /
/// panic 终止时，留在通道里的事务不会再经过 `prepare_dequeued`，全局 gauge 会
/// 单调虚高且永不恢复，排队告警与「总线是否积压」的判断随之失真。
///
/// 计数正确性：
/// - **不重复扣**：`try_recv` 取出的事务已从通道移除，主循环不可能再取到它，
///   因此每条事务要么在 [`prepare_dequeued`] 扣一次，要么在这里扣一次，二者互斥；
/// - **不下溢**：每条入队事务在 `send` 成功后立即 +1（`send` 与 +1 之间没有
///   await 取消点），这里按**实际取出**的条数等量扣回，与既有出队口径一致；
/// - **不改正常收发语义**：主循环经 `Deref` 直接使用底层 `Receiver`。
pub(crate) struct QueueDepthDrain {
    rx: mpsc::Receiver<BusTransaction>,
    metrics: Arc<Metrics>,
}

impl QueueDepthDrain {
    pub(crate) fn new(rx: mpsc::Receiver<BusTransaction>, metrics: Arc<Metrics>) -> Self {
        Self { rx, metrics }
    }
}

impl std::ops::Deref for QueueDepthDrain {
    type Target = mpsc::Receiver<BusTransaction>;

    fn deref(&self) -> &Self::Target {
        &self.rx
    }
}

impl std::ops::DerefMut for QueueDepthDrain {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.rx
    }
}

impl Drop for QueueDepthDrain {
    fn drop(&mut self) {
        // 先关闭接收端：阻塞中的 sender 立即拿到 SendError（该路径本就不 +1），
        // 通道缓冲里已入队的消息仍可逐条取出。取出的事务随之 drop，
        // 其 oneshot sender 关闭 → 调用方按既有语义拿到 BusClosed。
        self.rx.close();
        while self.rx.try_recv().is_ok() {
            self.metrics.dec_bus_queue_depth();
        }
    }
}

/// 出队后的统一前置处理：更新排队指标，并判断事务是否已被调用方放弃。
///
/// 返回 `false` 时必须**直接丢弃、不得下发**：
/// - 写指令：调用方已收到超时/失败，若照常执行会出现「API 返回失败、设备实际被写」，
///   调用方重试还会造成重复写；
/// - 采集：过期请求会白占总线时隙。
///
/// 只能拦「尚未开始发送」的事务；帧一旦写进串口就无法撤销。
pub(crate) fn prepare_dequeued(tx: &BusTransaction, metrics: &Metrics) -> bool {
    metrics.dec_bus_queue_depth();
    let wait_us = tx.enqueued_at.elapsed().as_micros().min(u64::MAX as u128) as u64;
    metrics.record_bus_queue_wait(wait_us);
    !tx.response_tx.is_closed()
}

/// 是否值得在总线 task 内立即重试。
///
/// [`CollectorError::BusBusy`] 刻意**不**列为可重试：它表示队列已满（带宽不足），
/// 立即重试只会再占用一次 `timeout` 并加剧拥堵，交由下一个采集周期自然重试更安全。
pub(crate) fn is_retryable(e: &CollectorError) -> bool {
    matches!(
        e,
        CollectorError::NoReply
            | CollectorError::IoError(_)
            | CollectorError::ChecksumError
            | CollectorError::Timeout(_)
    )
    // 注意：`CollectorError::WriteUncertain` 刻意不在其中。
    // 写结果未知 = 写帧可能已被从站执行，重试会造成重复写。
    // `BusBusy` 同理不可重试：它是「根本没发出去」，但重试在写路径上
    // 仍可能与另一笔已下发的写交错，语义上应交由调用方决定。
    // `DeviceRejected` 同样不自动重试：设备明确说了「不行」，
    // 是否重试要由调用方按业务语义决定（可能换参数、可能改人工介入）。
}
