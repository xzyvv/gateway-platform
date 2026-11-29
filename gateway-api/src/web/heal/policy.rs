//! 自愈决策：纯逻辑（无 IO / 无时钟依赖），含防抖 / 冷却 / 限速 / 熔断。
//!
//! 从 `heal.rs` 拆出（C24 行数预算），行为不变。

use std::collections::{HashMap, HashSet, VecDeque};

use super::{HealAction, HealthSnapshot};

/// 自愈策略参数。P4 接入 `[self_heal]` 配置前使用 [`SelfHealSettings::default`]。
#[derive(Debug, Clone)]
pub struct SelfHealSettings {
    /// 是否启用自愈（默认关闭，opt-in）
    pub enabled: bool,
    /// 快照采集/评估周期（执行器循环间隔）
    pub check_interval_secs: u64,
    /// 连续异常达到该次数才触发动作（防抖）
    pub debounce_k: u32,
    /// 同一 target 两次动作的最小间隔（冷却）
    pub cooldown_secs: u64,
    /// 限速滚动窗口长度
    pub window_secs: u64,
    /// 滚动窗口内允许的最大动作数（限速）
    pub max_actions_per_window: u32,
    /// 连续恢复失败达到该次数则熔断该 target（停止自动动作）
    pub fail_streak_to_fuse: u32,
}

impl Default for SelfHealSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            check_interval_secs: 15,
            debounce_k: 3,
            cooldown_secs: 300,
            window_secs: 3600,
            max_actions_per_window: 10,
            fail_streak_to_fuse: 3,
        }
    }
}

/// 由 `[self_heal]` 配置节构造运行时决策参数（1:1 字段映射）。
impl From<gateway_core::config::SelfHealConfig> for SelfHealSettings {
    fn from(c: gateway_core::config::SelfHealConfig) -> Self {
        Self {
            enabled: c.enabled,
            check_interval_secs: c.check_interval_secs,
            debounce_k: c.debounce_k,
            cooldown_secs: c.cooldown_secs,
            window_secs: c.window_secs,
            max_actions_per_window: c.max_actions_per_window,
            fail_streak_to_fuse: c.fail_streak_to_fuse,
        }
    }
}

/// 决策输出：执行器据此执行动作并回报结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealDecision {
    pub action: HealAction,
    pub target: String,
    pub reason: String,
}

/// 设备连续失败达到该次数（进入退避）即视为其所在串口总线异常。
pub(crate) const SERIAL_FAIL_THRESHOLD: u32 = 3;

/// 派生「处于异常」的串口总线 target 集合：挂在串口总线上且已进入退避的设备，
/// 其所属总线记为一个异常目标（形如 `bus:/dev/ttyS1`）。同总线多设备自动去重。
pub(crate) fn bad_serial_buses(snap: &HealthSnapshot) -> HashSet<String> {
    let mut out = HashSet::new();
    for d in &snap.devices {
        if d.serial && d.consecutive_failures >= SERIAL_FAIL_THRESHOLD {
            out.insert(format!("bus:{}", d.bus));
        }
    }
    out
}

/// 自愈决策器（纯逻辑）。
///
/// 时间由入参传入，不读取系统时钟，便于完整单测；所有状态仅在本结构体内，
/// 不涉及任何 IO。执行器每周期调用 [`HealPolicy::evaluate`] 取决策，执行后
/// 调用 [`HealPolicy::record_outcome`] 回报成败以驱动熔断。
pub struct HealPolicy {
    settings: SelfHealSettings,
    /// target -> 连续异常次数
    bad_streak: HashMap<String, u32>,
    /// target -> 上次动作时间（秒）
    last_action_at: HashMap<String, u64>,
    /// 滚动窗口内的动作时间戳
    action_window: VecDeque<u64>,
    /// 已熔断的 target（连续恢复失败达阈值）
    fused: HashSet<String>,
    /// target -> 动作后连续失败次数
    fail_streak_after_action: HashMap<String, u32>,
    /// 已动作、但结果尚未被下轮快照确认「异常已消除」的 target 集合。
    ///
    /// 动作执行成功（`record_outcome(success=true)`）后**保留**：若下一轮该 target 仍异常，
    /// 说明上次恢复未奏效（如配置重载无法真正重启心跳僵死的任务循环），此时计入
    /// `fail_streak_after_action`。真正恢复时随 [`HealPolicy::update_streaks`] 清零。
    awaiting_resolution: HashSet<String>,
    /// target -> 连续正常快照帧数。与 `bad_streak` 的进入防抖对称：
    /// 只有连续 `debounce_k` 帧正常才认定「真正恢复」并清除熔断，
    /// 单帧抖动不再足以解除已熔断的 target（r40-HEAL3）。
    good_streak: HashMap<String, u32>,
}

impl HealPolicy {
    pub fn new(settings: SelfHealSettings) -> Self {
        Self {
            settings,
            bad_streak: HashMap::new(),
            last_action_at: HashMap::new(),
            action_window: VecDeque::new(),
            fused: HashSet::new(),
            fail_streak_after_action: HashMap::new(),
            awaiting_resolution: HashSet::new(),
            good_streak: HashMap::new(),
        }
    }

    pub fn settings(&self) -> &SelfHealSettings {
        &self.settings
    }

    /// 评估一次快照，返回至多一条待执行决策（`None` 表示本次不动手）。
    ///
    /// 施加顺序：异常累计（防抖）→ 熔断 → 冷却 → 窗口限速。
    /// 多异常并存时只返回优先级最高者（心跳僵死 > 蜂窝掉线），
    /// 避免同一周期并发多个恢复动作叠加风险。
    pub fn evaluate(&mut self, snap: &HealthSnapshot, now: u64) -> Option<HealDecision> {
        if !self.settings.enabled {
            return None;
        }
        self.update_streaks(snap);
        for cand in self.candidates(snap) {
            if self.fused.contains(&cand.target) {
                continue;
            }
            let streak = self.bad_streak.get(&cand.target).copied().unwrap_or(0);
            if streak < self.settings.debounce_k {
                continue;
            }
            if self.in_cooldown(&cand.target, now) {
                continue;
            }
            self.prune_window(now);
            if self.action_window.len() as u32 >= self.settings.max_actions_per_window {
                continue;
            }
            // 上次动作已执行成功但本 target 至今仍异常：说明该动作并未真正消除异常
            // （例如配置重载无法重启心跳僵死的任务循环）。此时在本次动作前先计入一次
            // 「恢复失败」，达阈值即熔断并停止自动动作，避免每过冷却期就重复全量重载。
            if self.awaiting_resolution.contains(&cand.target) {
                let n = self
                    .fail_streak_after_action
                    .entry(cand.target.clone())
                    .or_insert(0);
                *n += 1;
                if *n >= self.settings.fail_streak_to_fuse {
                    self.fused.insert(cand.target.clone());
                    continue;
                }
            }
            self.last_action_at.insert(cand.target.clone(), now);
            self.action_window.push_back(now);
            self.awaiting_resolution.insert(cand.target.clone());
            return Some(cand);
        }
        None
    }

    /// 执行器回报动作结果。
    ///
    /// - 失败（命令本身报错 / 超时）：计入一次恢复失败，达阈值熔断该 target。
    /// - 成功：**不清零**失败计数——「命令返回成功」不等于「异常已消除」，是否真正恢复
    ///   由下一轮快照判定（见 [`HealPolicy::evaluate`]）：若下轮仍异常则继续累计，
    ///   直到熔断或真正恢复。真正恢复时由 [`HealPolicy::update_streaks`] 统一清零。
    pub fn record_outcome(&mut self, target: &str, success: bool) {
        if success {
            return;
        }
        self.awaiting_resolution.remove(target);
        let n = self
            .fail_streak_after_action
            .entry(target.to_string())
            .or_insert(0);
        *n += 1;
        if *n >= self.settings.fail_streak_to_fuse {
            self.fused.insert(target.to_string());
        }
    }

    pub fn is_fused(&self, target: &str) -> bool {
        self.fused.contains(target)
    }

    /// 依据快照更新各 target 的连续异常计数；**连续** `debounce_k` 帧正常才
    /// 认定真正恢复并清除熔断（r40-HEAL3）。
    ///
    /// 原实现只要单帧快照里 target 消失就立刻 `fused.remove` —— 心跳抖动、
    /// 采集线程一次调度延迟都会让已熔断的 target 瞬间"恢复"，下一帧异常
    /// 又重新动作，形成「熔断—解除—重载—再熔断」循环，熔断形同虚设。
    /// 现在与异常进入的 `bad_streak` 对称，恢复也要求同样的确认帧数。
    fn update_streaks(&mut self, snap: &HealthSnapshot) {
        let mut present: HashSet<String> = HashSet::new();
        for name in &snap.stale_loops {
            present.insert(format!("loop:{name}"));
        }
        if let Some(c) = &snap.cellular {
            if c.link_down || c.dial_failed {
                present.insert("cellular".to_string());
            }
        }
        // 串口总线异常：任一设备进入退避（连续失败达阈值）即视为该总线异常。
        present.extend(bad_serial_buses(snap));
        for t in &present {
            *self.bad_streak.entry(t.clone()).or_insert(0) += 1;
            // 异常帧立刻打断恢复确认，避免"好-坏-好"两帧拼出连续恢复。
            self.good_streak.remove(t);
        }

        // bad_streak 保持原语义：单帧正常立即清零。若把它也纳入"连续确认"，
        // 「坏-好-坏」会把旧计数带回来，瞬态抖动反而触发动作（破坏
        // transient_blip_does_not_trigger 的契约）。
        let stale_bad: Vec<String> = self
            .bad_streak
            .keys()
            .filter(|k| !present.contains(*k))
            .cloned()
            .collect();
        for k in stale_bad {
            self.bad_streak.remove(&k);
        }

        // 只有熔断相关状态要求连续 debounce_k 帧正常才清除；
        // 正常且从未异常的 target 无需计数。
        let known: HashSet<String> = self
            .fused
            .iter()
            .chain(self.fail_streak_after_action.keys())
            .chain(self.awaiting_resolution.iter())
            .cloned()
            .collect();
        let confirm_frames = self.settings.debounce_k.max(1);
        let mut recovered = Vec::new();
        for k in known {
            if present.contains(&k) {
                continue;
            }
            let n = self.good_streak.entry(k.clone()).or_insert(0);
            *n += 1;
            if *n >= confirm_frames {
                recovered.push(k);
            }
        }
        for k in recovered {
            self.bad_streak.remove(&k);
            self.fused.remove(&k);
            self.fail_streak_after_action.remove(&k);
            self.awaiting_resolution.remove(&k);
            self.good_streak.remove(&k);
        }
    }

    /// 按优先级派生候选决策。
    ///
    /// 当前覆盖：心跳僵死 → `RestartService`、蜂窝掉线 → `ResetNetwork`、
    /// 串口总线设备持续采集失败 → `ResetSerial`。多异常并存时只返回优先级最高者
    /// （心跳僵死 > 蜂窝掉线 > 串口总线），避免同一周期并发多个恢复动作叠加风险。
    pub(crate) fn candidates(&self, snap: &HealthSnapshot) -> Vec<HealDecision> {
        let mut out = Vec::new();
        for name in &snap.stale_loops {
            out.push(HealDecision {
                action: HealAction::RestartService,
                target: format!("loop:{name}"),
                reason: format!("task loop '{name}' heartbeat stale"),
            });
        }
        if let Some(c) = &snap.cellular {
            if c.link_down || c.dial_failed {
                out.push(HealDecision {
                    action: HealAction::ResetNetwork,
                    target: "cellular".to_string(),
                    reason: "cellular link down / dial failed".to_string(),
                });
            }
        }
        // 每条异常串口总线一条候选（按总线名去重，避免同总线多设备重复触发）。
        let mut buses: Vec<String> = bad_serial_buses(snap).into_iter().collect();
        buses.sort();
        for target in buses {
            out.push(HealDecision {
                action: HealAction::ResetSerial,
                target: target.clone(),
                reason: format!("serial bus '{}' devices persistently failing", target),
            });
        }
        out
    }

    fn in_cooldown(&self, target: &str, now: u64) -> bool {
        self.last_action_at
            .get(target)
            .is_some_and(|&t| now.saturating_sub(t) < self.settings.cooldown_secs)
    }

    fn prune_window(&mut self, now: u64) {
        let cutoff = now.saturating_sub(self.settings.window_secs);
        while let Some(&front) = self.action_window.front() {
            if front < cutoff {
                self.action_window.pop_front();
            } else {
                break;
            }
        }
    }
}
