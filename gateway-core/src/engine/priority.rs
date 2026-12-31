//! 总线事务优先级（跨层共享契约）。
//!
//! # 为什么放在 engine
//!
//! `BusPriority` 由南向总线（`south::bus`：决定走控制/普通/调试通道）
//! 与写路径/调试直发事务使用；放在 `engine` 中立层便于各层引用而不产生反向依赖。
//! 此处不引入任何业务逻辑，仅承载一个跨层枚举与调试读作用域。

use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// 手动调试读的硬预算上限（B8）：HTTP 手动读取不重试，也不能长期挂起。
pub const DEBUG_READ_MAX_BUDGET: Duration = Duration::from_secs(15);

/// 直连型协议（不经 `BusManager` 事务队列）的协议名集合。
///
/// 这些协议的采集器自建连接、单次请求本身无协议层重试循环；B7 的「低优先级」
/// 通过下面的全局单飞闸门 + 发送前让出一拍来近似，避免手动调试读并发打满直连
/// 设备的连接/会话；总线型协议的完整低优先级/不重试/预算语义仍由 `BusManager` 保证。
pub fn is_direct_debug_protocol(protocol: &str) -> bool {
    matches!(protocol, "iec104" | "opcua" | "s7comm" | "bacnet" | "mc")
}

fn direct_debug_gate() -> &'static Arc<Semaphore> {
    static GATE: OnceLock<Arc<Semaphore>> = OnceLock::new();
    GATE.get_or_init(|| Arc::new(Semaphore::new(1)))
}

/// 直连协议手动调试读闸门（B7）：
///
/// - 仅在 [`with_debug_read`] 作用域内生效；
/// - 同一时刻全局最多 1 笔直连调试读，避免多标签/批量调试并发占满连接；
/// - 获取前 `yield_now` 一拍，让已经排队的采集请求优先拿到采集器内部连接锁；
/// - 直连采集器均为单次请求，不额外重试。
///
/// 非直连协议或非调试读作用域返回 `None`，不产生任何等待。
pub async fn acquire_direct_debug_slot(protocol: &str) -> Option<OwnedSemaphorePermit> {
    if !in_debug_read() || !is_direct_debug_protocol(protocol) {
        return None;
    }
    tokio::task::yield_now().await;
    direct_debug_gate().clone().acquire_owned().await.ok()
}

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

    #[tokio::test]
    async fn direct_debug_gate_only_applies_in_debug_scope_and_direct_protocols() {
        // 非调试作用域不占闸门
        assert!(acquire_direct_debug_slot("iec104").await.is_none());
        // 总线型协议不占直连闸门
        with_debug_read(Duration::from_secs(1), async {
            assert!(acquire_direct_debug_slot("modbus").await.is_none());
            let permit = acquire_direct_debug_slot("iec104").await;
            assert!(permit.is_some(), "调试作用域内直连协议应获取单飞许可");
            drop(permit);
        })
        .await;
    }
}
