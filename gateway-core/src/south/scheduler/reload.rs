//! 点位热重载：两阶段（prepare / commit）与增量更新
//!
//! ROI-12：热重载「要么全生效、要么全不生效」。
//! - [`Scheduler::prepare_points_reload`] 只做**纯计算 + 校验**（分组差异、collector
//!   是否齐全），任何失败都发生在改动运行态之前；
//! - [`Scheduler::commit_points_reload`] 才真正停旧组、替换 points、起新组，不再返回错误。
//!
//! 生产配置写回路径（gateway-api `persist_then_apply`）按
//! 「prepare → 落盘 → commit」调用，磁盘与运行态不会出现一前一后的中间态。
//!
//! 从 scheduler/mod.rs 拆分。
//!
//! # 调度点位重载契约（输入 / 输出 / 不变量）
//!
//! 本文件是「调度点位重载」的唯一实现；它不读取 `GatewayConfig`、不写盘，
//! 只接受调用方已展开、已算好的点位与总线集合。全量配置重载（`runtime::gateway::reload`）
//! 必须通过本契约驱动点位热更新，不得绕过 `prepare/commit` 直接改 `points`。
//!
//! ## 输入契约
//! - `new_points`：**完整启用点位集**（含模板展开结果，且未按暂停总线过滤）；
//!   暂停过滤由本层内部完成，调用方不要预先剔除暂停总线点位。
//! - `force_buses`：collector / 串口已更换、必须强制重建采集组的总线集合；
//!   即使点位内容未变化，这些总线上的组也要重建。
//! - `available_buses`：本次重载后**可用的总线集合**（含未变更总线与待 commit
//!   打开的串口总线）。任一待建点位组引用的总线不在其中 → prepare 直接返回 `Err`。
//!
//! ## 输出契约
//! - [`Scheduler::prepare_points_reload`] → `Result<PointsReloadPlan, String>`：
//!   成功时计划包含 `new_points`、`alarm_points`、`to_rebuild`、`to_stop`、`skip`，
//!   并持有 reload 信号量直到 commit 或 Drop；失败时运行态零改动。
//! - [`PointsReloadPlan::alarm_points`] → `&[PointConfig]`：报警引擎阈值快照来源；
//!   存在暂停总线时必须返回**过滤前的全量点位**，否则暂停期间保存配置会清空
//!   暂停总线报警阈值（恢复后报警永久失效）。
//! - [`Scheduler::commit_points_reload`] → `()`：纯内存交换，不再返回错误。
//!
//! ## 不变量（由 `gateway-core/tests/reload_contract.rs` 与 `tests.rs` 锁定）
//! 1. `prepare` 失败零副作用：collectors / points / 采集组 / 暂停标记全部保持原样。
//! 2. 暂停总线保持暂停：任何点位重载都不得把 `paused_buses` 中的总线重新拉起；
//!    已不在 `available_buses` 中的过期暂停标记在 commit 时清理（prepare 零副作用）。
//! 3. 组键统一为 `protocol:bus`；仅当组新增、点位全字段变化或总线在 `force_buses`
//!    中时才重建该组，其余组保持运行不中断。
//! 4. `commit` 顺序固定：停旧组（按组独立信号并发等待）→ 替换 points → 裁剪
//!    device_states / 管线状态 / 熔断表 → 重建变更组；内部任务键
//!    `_policy_tick` / `_aggregation_flush` 永不被当作点位组停止。
//! 5. `skip = true` 时 commit 只替换 points，不触碰任何采集组。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use std::time::Duration;

use crate::config::PointConfig;

use super::{group_key_for_point, point_config_equal, Scheduler};

/// 点位热重载计划：`prepare` 的全部产出，尚未产生任何运行态副作用。
///
/// 持有调度器的 reload 信号量（`_permit`）：从 prepare 到 commit 期间独占重载；
/// 计划被丢弃（如落盘失败）时信号量随 Drop 自动释放，无需显式解锁。
pub(crate) struct PointsReloadPlan {
    #[allow(dead_code)]
    _permit: Option<tokio::sync::OwnedSemaphorePermit>,
    new_points: Vec<PointConfig>,
    /// 暂停总线点位被过滤前的全量点位（无暂停总线时为 None，复用 `new_points`）
    alarm_points: Option<Vec<PointConfig>>,
    /// 需要停止并重建的组：(组键, 总线名, 新点位)
    to_rebuild: Vec<(String, String, Vec<PointConfig>)>,
    /// 需要停止且不再重建的组键
    to_stop: Vec<String>,
    /// 已不在可用总线集合中的过期暂停标记，commit 时清理（prepare 零副作用）
    stale_paused_buses: Vec<String>,
    /// collector / 串口被更换的总线：commit 时重置这些总线上点位的失败退避与熔断状态
    force_buses: HashSet<String>,
    /// 无组变化：commit 只需替换 points
    skip: bool,
}

impl PointsReloadPlan {
    /// 报警引擎刷新阈值快照用的点位列表。
    ///
    /// 暂停总线只是暂停采集，点位仍在配置里；若把过滤后的 `new_points` 交给报警引擎，
    /// 暂停期间保存一次配置就会清掉该总线全部报警阈值，恢复总线后报警永久失效。
    pub(crate) fn alarm_points(&self) -> &[PointConfig] {
        self.alarm_points.as_deref().unwrap_or(&self.new_points)
    }

    /// 释放 prepare 阶段占用的 reload 信号量。
    ///
    /// 仅供**回滚路径**使用：总线交接失败后要按原配置重建采集组，
    /// 而重建入口会再次申请同一信号量，不先释放会自锁。
    pub(crate) fn release_permit(&mut self) {
        self._permit = None;
    }

    /// 契约测试观测：无组变化（commit 只替换 points）。
    #[cfg(test)]
    pub(crate) fn is_skip(&self) -> bool {
        self.skip
    }

    /// 契约测试观测：待重建组数量。
    #[cfg(test)]
    pub(crate) fn rebuild_count(&self) -> usize {
        self.to_rebuild.len()
    }

    /// 契约测试观测：待停止组数量。
    #[cfg(test)]
    pub(crate) fn stop_count(&self) -> usize {
        self.to_stop.len()
    }
}

impl Scheduler {
    /// 阶段 1：计算点位分组差异并校验，**零副作用**（只读快照 + 申请 reload 信号量）。
    ///
    /// `available_buses` 是本次重载后可用的总线集合（调用方在总线 prepare 阶段
    /// 已算好，含未变更总线）。若某组点位引用的总线没有 collector，直接返回 Err——
    /// 否则 commit 阶段 `spawn_collector_task` 只 warn 后整组静默消失。
    pub(crate) async fn prepare_points_reload(
        self: &Arc<Self>,
        new_points: Vec<PointConfig>,
        force_buses: &HashSet<String>,
        available_buses: &HashSet<String>,
    ) -> Result<PointsReloadPlan, String> {
        // Bug r09-RLO1 (fix): 入口加 Semaphore 串行化——防止并发 reload 互相覆盖。
        // acquire_owned 在 permit drop 时自动释放；permit 随计划一起进入 commit，
        // 保证「prepare 到 commit」之间不会被另一次重载插入。
        let permit = self
            .reload_lock
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| "scheduler reload lock closed".to_string())?;

        // Bug-R5 (fix) 测试夹具入口：单测可通过 `Scheduler::fail_reload_injector`
        // 强制让点位重载在 prepare 阶段返回 Err。注入发生在任何运行态改动之前，
        // 因此失败路径天然保持 collectors / points / 采集组全部原样。
        #[cfg(test)]
        if let Some(err) = self.fail_reload_injector.lock().clone() {
            tracing::warn!("Bug-R5 test fail-injector active, returning Err({})", err);
            return Err(err);
        }

        // E1/P1：暂停总线保持暂停——任何点位重载（配置保存、模板刷新、自愈重建）
        // 都不得把 paused_buses 中的总线重新拉起，否则会与占用总线的调试会话抢总线，
        // 且 paused_buses 仍显示“已暂停”，运行态与 API 状态分叉。
        // 已不在可用总线集合中的过期暂停标记（如总线已从配置删除）记录到计划中，
        // 等 commit 真正生效时再清理——prepare 失败（如后续校验/落盘失败）必须零副作用。
        let (paused_snapshot, stale_paused_buses) = {
            let paused = self.paused_buses.lock();
            let live: HashSet<String> = paused
                .iter()
                .filter(|bus| available_buses.contains(*bus))
                .cloned()
                .collect();
            let stale: Vec<String> = paused
                .iter()
                .filter(|bus| !available_buses.contains(*bus))
                .cloned()
                .collect();
            (live, stale)
        };
        let alarm_points = if paused_snapshot.is_empty() {
            None
        } else {
            Some(new_points.clone())
        };
        let new_points: Vec<PointConfig> = if paused_snapshot.is_empty() {
            new_points
        } else {
            new_points
                .into_iter()
                .filter(|p| !paused_snapshot.contains(&p.bus))
                .collect()
        };

        let started_at = std::time::Instant::now();
        let old_points = self.points.lock().clone();
        tracing::info!(
            "prepare_points_reload: {} -> {} points",
            old_points.len(),
            new_points.len()
        );

        // 1. 按组键分组新点位（与 start() 分组逻辑一致）
        let mut new_groups: HashMap<String, (String, Vec<PointConfig>)> = HashMap::new();
        let mut by_bus: HashMap<String, Vec<PointConfig>> = HashMap::new();
        for p in &new_points {
            by_bus.entry(p.bus.clone()).or_default().push(p.clone());
        }
        for (bus_name, bus_points) in &by_bus {
            // 统一按 protocol 分组
            let mut by_proto: HashMap<String, Vec<PointConfig>> = HashMap::new();
            for p in bus_points {
                by_proto
                    .entry(p.protocol.clone())
                    .or_default()
                    .push(p.clone());
            }
            for (proto, pts) in by_proto {
                // #13: 与 spawn_collector_task 共用同一 group_key，避免口径漂移
                let key = super::group_key(&proto, bus_name);
                new_groups.insert(key, (bus_name.clone(), pts));
            }
        }

        // 1.1 校验：每组点位引用的总线都必须有 collector 可用。
        //     旧实现到 spawn 阶段才 `warn!("no collector for bus")` 后 return，
        //     组会被静默丢弃（配置已新、运行态少一组），正是 ROI-12 要消除的中间态。
        for (key, (bus_name, _)) in &new_groups {
            if !available_buses.contains(bus_name) {
                return Err(format!(
                    "采集组 {} 引用的总线 {} 没有可用 collector，热重载已中止",
                    key, bus_name
                ));
            }
        }

        // 2. 对比旧组（从当前 handles 键 + 旧 points 推断），决定哪些需要重建
        let old_keys: HashSet<String> = self.handles.lock().keys().cloned().collect();
        let new_keys: HashSet<String> = new_groups.keys().cloned().collect();

        // 需要重建的组：新增的 或 点位内容变化的
        let mut to_rebuild: Vec<(String, String, Vec<PointConfig>)> = Vec::new();
        for (key, (bus_name, pts)) in &new_groups {
            if !old_keys.contains(key) {
                to_rebuild.push((key.clone(), bus_name.clone(), pts.clone()));
            } else {
                // 点位内容是否变化（按 id 集合 + 关键字段对比）
                let old_in_group: Vec<&PointConfig> = old_points
                    .iter()
                    .filter(|p| group_key_for_point(p) == *key)
                    .collect();
                // 点位内容变化 或 总线被强制重建（collector/串口更换）
                let changed = old_in_group.len() != pts.len()
                    || force_buses.contains(bus_name)
                    || old_in_group.iter().any(|op| {
                        !pts.iter()
                            .any(|np| np.id == op.id && point_config_equal(op, np))
                    });
                if changed {
                    to_rebuild.push((key.clone(), bus_name.clone(), pts.clone()));
                }
            }
        }

        // 需要停止的组：旧组中不在新组里的
        // Bug C7: handles 里除点位分组键外还有内部任务键（如 "_aggregation_flush"），
        // 它们不在 new_keys 中，若一并 stop 会让聚合刷新任务被永久停掉
        // （reload 只重建点位分组、不会重建它）。此处显式排除内部键。
        let to_stop: Vec<String> = old_keys
            .difference(&new_keys)
            .filter(|k| k.as_str() != "_policy_tick" && k.as_str() != "_aggregation_flush")
            .cloned()
            .collect();

        let skip = to_rebuild.is_empty() && to_stop.is_empty();
        if skip {
            tracing::info!(
                "prepare_points_reload: no group changes ({} ms)",
                started_at.elapsed().as_millis()
            );
        } else {
            tracing::info!(
                "prepare_points_reload: rebuild {} groups, stop {} groups ({} ms)",
                to_rebuild.len(),
                to_stop.len(),
                started_at.elapsed().as_millis()
            );
        }

        Ok(PointsReloadPlan {
            _permit: Some(permit),
            new_points,
            alarm_points,
            to_rebuild,
            to_stop,
            stale_paused_buses,
            force_buses: force_buses.clone(),
            skip,
        })
    }

    /// 阶段 2：提交点位热重载（纯内存交换，不再返回错误）。
    ///
    /// 调用方必须已完成落盘；本阶段停旧组、替换 points、起新组。
    /// 单组优雅退出超时（3s）后 abort 属于受控降级，不影响「其余组按新配置运行」。
    pub(crate) async fn commit_points_reload(self: &Arc<Self>, plan: PointsReloadPlan) {
        let PointsReloadPlan {
            _permit,
            new_points,
            alarm_points: _,
            to_rebuild,
            to_stop,
            stale_paused_buses,
            force_buses,
            skip,
        } = plan;

        // 清理已不在可用总线集合中的过期暂停标记（只在 commit 生效时执行）。
        if !stale_paused_buses.is_empty() {
            let mut paused = self.paused_buses.lock();
            for bus in stale_paused_buses {
                paused.remove(&bus);
            }
        }

        if skip {
            *self.points.lock() = new_points;
            return;
        }

        let started_at = std::time::Instant::now();
        tracing::info!(
            "commit_points_reload: rebuild {} groups, stop {} groups",
            to_rebuild.len(),
            to_stop.len()
        );

        // 3. 停止需要重建和移除的组
        //    注意：不能在持有 MutexGuard 时 await（MutexGuard 不是 Send），
        //    否则整个 reload 链的 future 会变成 !Send，导致 web handler 无法注册。
        let shutdown_timeout = Duration::from_secs(3);
        let mut to_shutdown: Vec<(String, tokio::task::JoinHandle<()>)> = Vec::new();
        {
            let mut handles = self.handles.lock();
            for key in to_stop.iter().chain(to_rebuild.iter().map(|(k, _, _)| k)) {
                if let Some(h) = handles.remove(key) {
                    to_shutdown.push((key.clone(), h));
                }
            }
        } // MutexGuard 在此释放
          // 修复(审查#B1)：先逐组发送**本组独立**停止信号（取出 sender 即解除登记），
          // 让目标组在当前 tick 结束后优雅退出。原实现只能依赖全局 shutdown，而全局
          // 信号会连带停掉所有组，于是每组都只能空等满 3s 超时后被 abort。
        for (key, _) in &to_shutdown {
            if let Some(tx) = self.group_stops.lock().remove(key) {
                let _ = tx.send(true);
            }
        }
        // 修复(审查#B1)：并发等待全部目标组退出并共享同一次总超时预算。
        // 原实现逐组串行 `timeout(3s, &mut h)`，20 组将阻塞 API 达 60s。
        let joins = to_shutdown.into_iter().map(|(key, mut h)| async move {
            match tokio::time::timeout(shutdown_timeout, &mut h).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => tracing::warn!("group {} task panicked: {}", key, e),
                Err(_) => {
                    tracing::warn!("group {} task did not exit, aborting", key);
                    h.abort();
                }
            }
        });
        futures::future::join_all(joins).await;

        // 4. 更新 points
        *self.points.lock() = new_points;

        // 5. 清理已移除点位的 device_states，并按新配置刷新采集间隔
        let new_ids: HashSet<String> = self.points.lock().iter().map(|p| p.id.clone()).collect();
        // collector / 串口被更换的总线：旧链路累计的失败退避与熔断状态不再适用，
        // 必须重置，否则修好串口参数后仍会被旧退避（最高 60x）或熔断冷却挡住。
        let forced_ids: HashSet<String> = self
            .points
            .lock()
            .iter()
            .filter(|p| force_buses.contains(&p.bus))
            .map(|p| p.id.clone())
            .collect();
        let forced_breakers: HashSet<String> = self
            .points
            .lock()
            .iter()
            .filter(|p| force_buses.contains(&p.bus))
            .map(|p| super::spawning::breaker_key(&super::group_key_for_point(p), p))
            .collect();
        // ROI-08：同步裁剪已移除设备的在线状态，避免 `gateway_device_online` 残留。
        let active_devices: HashSet<String> = self
            .points
            .lock()
            .iter()
            .filter_map(|p| p.device_id.clone())
            .collect();
        self.metrics.scoped.retain_devices(&active_devices);
        // 修复(审查#A1)：DeviceState 只在**首次采集**时按 point.interval 创建
        // （results.rs 的 `or_insert_with`），而本函数用 `retain` 保留旧条目 →
        // 改完配置里的 interval 触发热重载后，组虽然被重建，interval_fn 仍读到
        // 旧的 current_interval（spawning.rs 只读 current_interval），采集间隔
        // 永远不生效——现场表现为「改了配置但采集频率没变」。
        // 此处先取值再锁 states，避免 states→points 反向加锁造成死锁。
        let new_intervals: HashMap<String, Duration> = self
            .points
            .lock()
            .iter()
            .map(|p| (p.id.clone(), Duration::from_secs(p.interval.max(1))))
            .collect();
        {
            let mut states = self.device_states.lock();
            states.retain(|id, _| new_ids.contains(id));
            for (id, base) in &new_intervals {
                if let Some(s) = states.get_mut(id) {
                    if forced_ids.contains(id) {
                        s.base_interval = *base;
                        s.reset_backoff();
                    } else if s.base_interval != *base {
                        s.base_interval = *base;
                        // 未处于退避时立即生效；退避中的条目在下次 record_success /
                        // record_failure 时会基于新 base_interval 重算 current_interval
                        if s.consecutive_failures == 0 {
                            s.current_interval = *base;
                        }
                    }
                }
            }
        }

        // DD-16：设备状态清理后，同步淘汰管线内部的死区/变化上传基线与质量边沿；
        // 否则点位删除后这些表只增不减，长期运行内存缓慢上升。
        self.pipeline.prune_state(&new_ids);

        // 熔断表按活跃 `breaker_key` 淘汰：设备/总线删除或改名后旧条目原本永久
        // 驻留内存；更隐蔽的是同名旧熔断状态（如设备改名前的失效冷却）会让
        // 新配置的首轮采集被直接跳过。此处与 device_states / 管线状态同批裁剪。
        let active_breakers: HashSet<String> = self
            .points
            .lock()
            .iter()
            .map(|p| super::spawning::breaker_key(&super::group_key_for_point(p), p))
            .collect();
        self.breakers
            .lock()
            .retain(|key, _| active_breakers.contains(key) && !forced_breakers.contains(key));

        // 6. 重建变更组
        // 注：`config_reload_total` 的唯一写入点保留在 `config_apply.rs`（与
        // succeeded / rejected 配套）。此处再 +1 会让一次成功保存计 2 次，
        // 看板「热更次数」虚增一倍、成功率恒低于 100%。
        tracing::info!(
            "commit_points_reload: rebuilding {} groups, stopped {} groups ({} ms into reload)",
            to_rebuild.len(),
            to_stop.len(),
            started_at.elapsed().as_millis()
        );
        for (key, bus_name, pts) in to_rebuild {
            // 所有协议统一走 spawn_collector_task；组键由计划显式传入，
            // 不再让 spawn 按 points.first() 重新推导（DD-08）。
            self.spawn_collector_task(&key, &bus_name, pts);
        }
    }

    /// 兼容入口：prepare + commit（自愈 / 测试 / 暂停恢复等单飞场景）。
    ///
    /// 生产配置写回路径不再直接调用本函数，而是由 runtime 把 prepare 与 commit
    /// 插入「落盘」两侧，实现磁盘与运行态的原子切换。
    pub(crate) async fn reload_points_incremental(
        self: &Arc<Self>,
        new_points: Vec<PointConfig>,
        force_buses: &HashSet<String>,
    ) -> Result<(), String> {
        let available_buses: HashSet<String> = self.collectors.lock().keys().cloned().collect();
        let plan = self
            .prepare_points_reload(new_points, force_buses, &available_buses)
            .await?;
        self.commit_points_reload(plan).await;
        Ok(())
    }
}
