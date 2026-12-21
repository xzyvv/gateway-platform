//! 报警规则配置（`/api/alarm-rules` 与报警引擎共用模型）
//!
//! 字段与前端「报警配置」页规则对象保持同形（`hi/lo/hold/en` 用字符串），
//! 便于前端整表读写；数值语义在保存与引擎编译阶段统一校验 / 解析。

use serde::{Deserialize, Serialize};

pub const ALARM_LEVELS: &[&str] = &["error", "warn", "info"];
pub const ALARM_CONDS: &[&str] = &["gt", "lt", "out", "change", "offline"];
pub const ALARM_ACTIONS: &[&str] = &["log", "log+ui"];
/// 报警持续时间上限（秒，30 天）：防止 `hold * 1000` 在运行期溢出。
pub const MAX_ALARM_HOLD_SECS: u64 = 2_592_000;

fn default_level() -> String {
    "warn".to_string()
}
fn default_cond() -> String {
    "gt".to_string()
}
fn default_action() -> String {
    "log".to_string()
}
fn default_hold() -> String {
    "0".to_string()
}
fn default_en() -> String {
    "1".to_string()
}

/// 单条报警规则
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct AlarmRuleConfig {
    /// 规则 ID（全局唯一）
    pub id: String,
    /// 规则名称
    #[serde(default)]
    pub name: String,
    /// 级别：error / warn / info
    #[serde(default = "default_level")]
    pub level: String,
    /// 设备 ID（前端 deviceMeta key；离线规则按设备匹配）
    #[serde(default)]
    pub dev: String,
    /// 测点名（offline 规则可为空）
    #[serde(default)]
    pub pt: String,
    /// 条件：gt / lt / out / change / offline
    #[serde(default = "default_cond")]
    pub cond: String,
    /// 上限 / 变化率阈值（%/min）
    #[serde(default)]
    pub hi: String,
    /// 下限
    #[serde(default)]
    pub lo: String,
    /// 持续时间（秒，0 = 立即触发）
    #[serde(default = "default_hold")]
    pub hold: String,
    /// 动作：log / log+ui
    #[serde(default = "default_action")]
    pub action: String,
    /// 启用："1" 启用 / "0" 停用
    #[serde(default = "default_en")]
    pub en: String,
}

impl Default for AlarmRuleConfig {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            level: default_level(),
            dev: String::new(),
            pt: String::new(),
            cond: default_cond(),
            hi: String::new(),
            lo: String::new(),
            hold: default_hold(),
            action: default_action(),
            en: default_en(),
        }
    }
}

fn parse_num(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    t.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// 校验并规范化一组报警规则（返回错误文案列表；空列表表示合法）。
pub fn validate_alarm_rules(rules: &[AlarmRuleConfig]) -> Vec<String> {
    let mut errors = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (i, r) in rules.iter().enumerate() {
        let tag = if r.id.trim().is_empty() {
            format!("alarm_rules[{i}]")
        } else {
            format!("alarm_rules[{i}] ({})", r.id)
        };
        if r.id.trim().is_empty() {
            errors.push(format!("{tag}.id 不能为空"));
        } else if !seen.insert(r.id.trim().to_string()) {
            errors.push(format!("{tag}.id 重复：规则 id 必须唯一"));
        }
        if r.name.trim().is_empty() {
            errors.push(format!("{tag}.name 不能为空"));
        }
        let level = r.level.trim();
        if !ALARM_LEVELS.contains(&level) {
            errors.push(format!(
                "{tag}.level 必须是 {} 之一，当前 \"{}\"",
                ALARM_LEVELS.join(" / "),
                r.level
            ));
        }
        let cond = r.cond.trim();
        if !ALARM_CONDS.contains(&cond) {
            errors.push(format!(
                "{tag}.cond 必须是 {} 之一，当前 \"{}\"",
                ALARM_CONDS.join(" / "),
                r.cond
            ));
        }
        let action = r.action.trim();
        if !ALARM_ACTIONS.contains(&action) {
            errors.push(format!(
                "{tag}.action 必须是 {} 之一，当前 \"{}\"",
                ALARM_ACTIONS.join(" / "),
                r.action
            ));
        }
        const EN_VALUES: &[&str] = &["0", "1"];
        if !EN_VALUES.contains(&r.en.trim()) {
            errors.push(format!("{tag}.en 必须是 \"0\" 或 \"1\""));
        }
        let hold = r.hold.trim();
        if !hold.is_empty() {
            if !hold.chars().all(|c| c.is_ascii_digit()) {
                errors.push(format!("{tag}.hold 必须是非负整数秒"));
            } else {
                match hold.parse::<u64>() {
                    Ok(v) if v > MAX_ALARM_HOLD_SECS => errors.push(format!(
                        "{tag}.hold {v} 秒超出上限 {MAX_ALARM_HOLD_SECS} 秒（30 天）"
                    )),
                    Ok(_) => {}
                    Err(_) => errors.push(format!(
                        "{tag}.hold 数值过大，超出可表示范围（上限 {MAX_ALARM_HOLD_SECS} 秒）"
                    )),
                }
            }
        }
        if r.dev.trim().is_empty() {
            errors.push(format!("{tag}.dev 不能为空"));
        }
        match cond {
            "offline" => {}
            "gt" | "change" => {
                if parse_num(&r.hi).is_none() {
                    errors.push(format!("{tag}.hi 必须是一个数字"));
                }
                if r.pt.trim().is_empty() {
                    errors.push(format!("{tag}.pt 不能为空"));
                }
            }
            "lt" => {
                if parse_num(&r.lo).is_none() {
                    errors.push(format!("{tag}.lo 必须是一个数字"));
                }
                if r.pt.trim().is_empty() {
                    errors.push(format!("{tag}.pt 不能为空"));
                }
            }
            "out" => {
                let hi = parse_num(&r.hi);
                let lo = parse_num(&r.lo);
                if hi.is_none() || lo.is_none() {
                    errors.push(format!("{tag}.hi 与 {tag}.lo 必须都是数字"));
                } else if let (Some(hi), Some(lo)) = (hi, lo) {
                    if lo >= hi {
                        errors.push(format!("{tag}.lo 必须小于 {tag}.hi"));
                    }
                }
                if r.pt.trim().is_empty() {
                    errors.push(format!("{tag}.pt 不能为空"));
                }
            }
            _ => {}
        }
    }
    errors
}
