//! 总线事务优先级（跨层共享契约）。
//!
//! # 为什么放在 engine
//!
//! `BusPriority` 由南向总线（`south::bus`：决定走控制/普通/调试通道）
//! 与写路径/调试直发事务使用；放在 `engine` 中立层便于各层引用而不产生反向依赖。
//! 此处不引入任何业务逻辑，仅承载一个跨层枚举与调试读作用域。

use std::future::Future;
use std::time::{Duration, Instant};

/// 手动调试读的硬预算上限（B8）：HTTP 手动读取不重试，也不能长期挂起。
pub const DEBUG_READ_MAX_BUDGET: Duration = Duration::from_secs(15);

tokio::task_local! {
    static DEBUG_READ_DEADLINE: Instant;
}

/// 在「手动调试读」作用域内执行 future（B7/B8）。
///
/// 作用域内的总线事务自动：
/// - 降级为 [`BusPriority::Debug`]（排在控制/采集之后）；
/// - 关闭传输层自动重试，并按「不重试」推导应答预算；
/// - 协议层（如 Modbus 可恢复异常）同样跳过重试；
/// - 单次总线尝试超时被裁剪到剩余预算，过期事务不再下发，避免外层超时后仍占用总线。
pub async fn with_debug_read<F: Future>(budget: Duration, future: F) -> F::Output {
    let deadline = Instant::now() + budget;
    DEBUG_READ_DEADLINE.scope(deadline, future).await
}

/// 当前任务是否处于手动调试读作用域。
pub fn in_debug_read() -> bool {
    debug_read_deadline().is_some()
}

/// 手动调试读作用域的绝对截止时间；不在作用域内时返回 `None`。
pub fn debug_read_deadline() -> Option<Instant> {
    DEBUG_READ_DEADLINE.try_with(|deadline| *deadline).ok()
}

/// 总线事务优先级。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BusPriority {
    /// 控制类（写指令 / 反向下发）：进入独立控制通道，总线 task 优先消费。
    ///
    /// 现场「点了下发要等好几秒」的根因之一：写指令与轮询共用一个 FIFO 队列，
    /// 写必须排在前面所有采集事务之后，而单笔采集最坏耗时 `3T+400ms`。
    Control,
    /// 采集类（周期轮询）与调试直发：普通通道。
    Normal,
    /// 手动调试读（B7）：最低优先级独立通道，排在控制与采集之后消费。
    ///
    /// 只用于 API 手动读取点位（单点/批量），避免调试读抢占采集时隙；
    /// 传输层与协议层均不重试，防止慢设备把一次调试放大成多倍总线占用。
    Debug,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn debug_read_scope_is_task_local() {
        assert!(!in_debug_read());
        assert!(debug_read_deadline().is_none());
        assert!(
            with_debug_read(Duration::from_secs(1), async {
                assert!(in_debug_read());
                assert!(debug_read_deadline().is_some());
                true
            })
            .await
        );
        assert!(!in_debug_read());
        assert!(debug_read_deadline().is_none());
    }
}
