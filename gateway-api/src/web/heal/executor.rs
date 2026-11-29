//! 自愈执行器：周期采样 → 决策 → 带超时执行 → 记录事件 → 回报结果。
//!
//! 从 `heal.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use crate::web::types::AppState;

use super::actions::{record_execution, reset_network, reset_serial, restart_service};
use super::{now_sec, HealAction, HealDecision, HealPolicy, HealthSnapshot, SelfHealSettings};

/// 单个自愈动作的执行超时：超时计为失败，避免动作自身卡死拖垮执行器循环。
pub(crate) const ACTION_TIMEOUT: Duration = Duration::from_secs(30);

/// 超时后仍在后台执行的恢复动作句柄。
///
/// [`run_action_with_timeout`] 超时只判定本轮失败、**不取消**动作（避免半更新），
/// 因此执行器必须持有该句柄：
/// 1. 上一动作未结束时**跳过本轮采样与决策**，防止第二个恢复动作叠加在仍在执行的
///    总线上（旧实现超时后立刻进入下一轮，15s 后可能对另一条总线再发一个动作，
///    两个恢复动作在同一进程/同一 `reload_lock` 上排队，最坏演化成重连风暴）；
/// 2. 停机（`cancel`）时等待其完成，兑现 [`spawn_executor`] 文档中
///    「先 cancel 再 await 句柄，确保在飞动作完成，避免半写」的契约。
#[derive(Default)]
pub(crate) struct InFlightAction {
    handle: Option<tokio::task::JoinHandle<Result<(), String>>>,
}

impl InFlightAction {
    /// 回收已结束的句柄；返回 `true` 表示仍有动作在后台执行。
    pub(crate) fn is_busy(&mut self) -> bool {
        if self.handle.as_ref().is_some_and(|h| h.is_finished()) {
            // 结果已在超时那一轮按失败记录，这里只需回收句柄。
            self.handle = None;
        }
        self.handle.is_some()
    }

    /// 把手柄交给执行器跟踪（动作仍在后台跑，超时轮已记失败）。
    fn track(&mut self, handle: tokio::task::JoinHandle<Result<(), String>>) {
        self.handle = Some(handle);
    }

    /// 停机时等待超时遗留的动作完成（最多 `grace`），避免半写。
    pub(crate) async fn drain(&mut self, grace: Duration) {
        let Some(handle) = self.handle.take() else {
            return;
        };
        match tokio::time::timeout(grace, handle).await {
            Ok(Ok(Ok(()))) => {
                tracing::debug!("self-heal: leftover action finished during shutdown")
            }
            Ok(Ok(Err(e))) => tracing::warn!("self-heal: leftover action failed: {}", e),
            Ok(Err(join_err)) => {
                tracing::warn!("self-heal: leftover action task failed: {}", join_err)
            }
            Err(_) => tracing::warn!(
                "self-heal: leftover action still running after {:?} on shutdown",
                grace
            ),
        }
    }
}

/// 启动自愈执行器后台任务，返回 `(停机信号, 任务句柄)`。
///
/// 仅当 `settings.enabled` 为真时由 bootstrap 调用（默认关闭，opt-in，存量部署零影响）。
/// 循环：采样健康快照 → [`HealPolicy::evaluate`] 决策 → 执行动作（带超时）→ 记录
/// [`super::HealEvent`] → [`HealPolicy::record_outcome`] 回报结果。
///
/// 任务用 `spawn_supervised` 包裹（panic 自动重启）；通过返回的 [`CancellationToken`]
/// 优雅退出：停机时 bootstrap 先 `cancel` 再 `await` 句柄，确保在飞动作
/// （如配置重载）完成，避免半写。执行器自身不新增恢复旁路，动作全部复用既有收敛路径。
pub fn spawn_executor(
    state: Arc<AppState>,
    settings: SelfHealSettings,
) -> (CancellationToken, tokio::task::JoinHandle<()>) {
    let cancel = CancellationToken::new();
    let cancel_for_task = cancel.clone();
    let interval_secs = settings.check_interval_secs.max(1);
    let handle = gateway_core::engine::supervision::spawn_supervised("self_heal", move || {
        let state = state.clone();
        let settings = settings.clone();
        let cancel = cancel_for_task.clone();
        async move {
            let mut policy = HealPolicy::new(settings);
            let mut in_flight = InFlightAction::default();
            let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs));
            // 采样本身耗时不长；若某一轮被拖长，用 Delay 跳过错过的 tick，避免补跑堆积。
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => {
                        tracing::info!("self-heal executor cancelled, exiting");
                        // 超时遗留的动作可能仍在后台跑（reload / 总线重建）：先等它收尾，
                        // 否则停机期间会留下「运行时已换、内存/磁盘未换」的半更新。
                        in_flight.drain(ACTION_TIMEOUT).await;
                        return;
                    }
                    _ = ticker.tick() => {}
                }
                run_once(&state, &mut policy, &mut in_flight).await;
            }
        }
    });
    (cancel, handle)
}

/// 执行一轮：采样 → 决策 → 执行 → 记录事件 → 回报结果。
///
/// 每个周期至多执行一个决策（见 [`HealPolicy::evaluate`] 的多异常优先级说明），
/// 避免同一周期并发多个恢复动作叠加风险。上一轮超时后仍在后台执行的动作未结束时，
/// **整轮跳过**（不采样、不决策），防止第二个动作叠加。
async fn run_once(state: &Arc<AppState>, policy: &mut HealPolicy, in_flight: &mut InFlightAction) {
    if in_flight.is_busy() {
        tracing::warn!("self-heal: previous action still in flight, skipping this cycle");
        return;
    }
    let now = now_sec();
    let snap = HealthSnapshot::sample(state).await;
    let Some(decision) = policy.evaluate(&snap, now) else {
        return;
    };
    let outcome = execute_action(state, &decision, in_flight).await;
    record_execution(state, &decision, &outcome);
    policy.record_outcome(&decision.target, outcome.is_ok());
}

/// 执行决策对应的动作（带超时保护，但**超时不取消在飞动作**）。
async fn execute_action(
    state: &Arc<AppState>,
    decision: &HealDecision,
    in_flight: &mut InFlightAction,
) -> Result<(), String> {
    match decision.action {
        HealAction::ResetNetwork => {
            let st = state.clone();
            run_action_with_timeout(
                ACTION_TIMEOUT,
                "reset network",
                async move { reset_network(&st).await },
                in_flight,
            )
            .await
        }
        HealAction::RestartService => {
            let st = state.clone();
            let target = decision.target.clone();
            run_action_with_timeout(
                ACTION_TIMEOUT,
                "restart service",
                async move { restart_service(&st, &target).await },
                in_flight,
            )
            .await
        }
        HealAction::ResetSerial => {
            let st = state.clone();
            let target = decision.target.clone();
            run_action_with_timeout(
                ACTION_TIMEOUT,
                "reset serial",
                async move { reset_serial(&st, &target).await },
                in_flight,
            )
            .await
        }
    }
}

/// 在后台任务中执行动作，仅对「等待其完成」施加超时——**超时只判定本轮失败，不取消动作**。
///
/// 旧实现直接 `timeout(fut)` 包裹动作，超时会 drop 掉在飞的 future。而
/// `RestartService`（reload → store → save 的 A5 原子序列）与 `ResetSerial`（重建总线）
/// 被中途取消会留下「运行时已换、内存/磁盘未换」的半更新，与 [`reload_services`] 文档
/// 「返回 Err 时运行时未产生半更新」的保证相矛盾，也与执行器停机语义
/// （`spawn_executor` 注释：先 cancel 再 await 句柄「确保在飞动作完成，避免半写」）自相矛盾。
///
/// 改为 `spawn` 后只对 JoinHandle 计时：超时仅把本轮记为失败，动作仍在后台跑完，
/// 从而保证原子序列不被撕裂。超时值以参数传入，便于用短超时做回归测试。
pub(crate) async fn run_action_with_timeout<F>(
    timeout: Duration,
    action: &str,
    fut: F,
    in_flight: &mut InFlightAction,
) -> Result<(), String>
where
    F: std::future::Future<Output = Result<(), String>> + Send + 'static,
{
    let mut handle = tokio::spawn(fut);
    match tokio::time::timeout(timeout, &mut handle).await {
        Ok(Ok(r)) => r,
        Ok(Err(join_err)) => Err(format!("{} task failed: {}", action, join_err)),
        Err(_) => {
            // 动作仍在后台执行：交给执行器跟踪。下一轮据此跳过决策，停机时等待收尾。
            in_flight.track(handle);
            Err(format!(
                "{} timed out after {:?} (action continues in background to avoid half-update)",
                action, timeout
            ))
        }
    }
}
