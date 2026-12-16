//! 协议转换引擎（C1：通用值变换模板运行时）
//!
//! 挂在处理管道 **Lua 之后、实时广播/入队之前**（见 `pipeline/mod.rs`），
//! 对边缘过滤 + Lua 计算后的最终值执行三档免代码模板：
//!
//! - `raw`   ：直通——值不变换，仅记账命中（把点位纳入转换分组）。
//! - `linear`：`value = value * scale + offset`（结果非有限时降级 Uncertain，不落脏数据）。
//! - `enum`  ：数值命中 `enum_map.key` 时把文本写入 `DataPoint.value_text`（数值保留）。
//!
//! 匹配键唯一：`source_point_id == DataPoint.point_id`，且仅处理 `Quality::Good` 点。
//! `source_proto` / `target_proto` / `target_tag` / `name` 是管理元数据，不参与运行时。
//!
//! 热重载：`GatewayRuntime::reload_config` 检测 `convert_rules` 差异后调 `update_rules`
//! 原子替换规则集（ArcSwap），命中记账（hits）跨重载保留。

use std::collections::HashMap;
use std::sync::Arc;

use arc_swap::ArcSwap;
use parking_lot::{Mutex, RwLock};

use crate::config::ConvertRuleConfig;
use crate::engine::model::{DataPoint, Quality};

/// 单条规则的命中记账（API list 时合并进 DTO 展示「最近一次转换」）
#[derive(Debug, Clone)]
pub struct ConvertHit {
    /// 转换后的展示值（linear=换算后数值；enum=映射文本；raw=原值）
    pub last_value: String,
    /// 命中时刻（UTC 毫秒）
    pub last_converted_at_ms: i64,
}

/// 编译后的规则（运行态）：enum_map 预解析为 HashMap，transform 已收窄为枚举。
///
/// 配置合法性由 `ConvertRuleConfig::validate_rule` 在保存期保证（fail-closed）；
/// 此处编译是**防御深度**：配置被手工改坏并绕过校验直接落盘时，
/// 非法规则在编译期跳过 + warn，不进入运行态。
struct RuleCompiled {
    id: String,
    source_point_id: String,
    transform: Transform,
}

enum Transform {
    Raw,
    Linear { scale: f64, offset: f64 },
    Enum(HashMap<String, String>),
}

/// 编译后的规则集：全量有序列表 + 按 `source_point_id` 建的索引。
///
/// 运行期「按点位取规则」是热路径（每个上报点每批都要查一次）。原实现对每个点
/// 线性扫描**全部**规则判 `source_point_id == dp.point_id`，代价 O(点数 × 规则数)；
/// `north/mqtt` 的 enum 标签回查同样如此。规则数上百后，这块会成为每批的固定开销。
/// 建索引后命中代价降到 O(该点位的规则数)（通常 1 条），且 `enum_label_for` 也不再
/// 为无关点位做无谓的字符串比较。
///
/// 两个字段**必须同源同序**：`by_point` 的 Vec 严格按 `rules` 的原始顺序追加，
/// 这样「同一 point 配多条规则」时的应用顺序与优化前逐字一致
/// （例如 linear 先算、enum 后查表）。
struct RuleSet {
    rules: Vec<Arc<RuleCompiled>>,
    by_point: HashMap<String, Vec<Arc<RuleCompiled>>>,
}

impl RuleSet {
    /// 编译配置：非法规则跳过 + warn，同时把「未生效」原因回传给引擎（DD-15）。
    ///
    /// 与虚拟点位的口径对齐：配置仍保留在 `config.json` 里、界面照常展示，
    /// 但通过 `ConvertEngine::compile_issues()` 标注「这条规则不生效」，
    /// 不让它只消失在一条日志里。
    fn compile(configs: &[ConvertRuleConfig]) -> (Self, HashMap<String, String>) {
        let mut rules: Vec<Arc<RuleCompiled>> = Vec::with_capacity(configs.len());
        let mut by_point: HashMap<String, Vec<Arc<RuleCompiled>>> = HashMap::new();
        let mut issues: HashMap<String, String> = HashMap::new();
        for cfg in configs {
            match RuleCompiled::compile(cfg) {
                Ok(Some(c)) => {
                    let compiled = Arc::new(c);
                    by_point
                        .entry(compiled.source_point_id.clone())
                        .or_default()
                        .push(Arc::clone(&compiled));
                    rules.push(compiled);
                }
                Ok(None) => {}
                Err(reason) => {
                    tracing::warn!("convert rule {} 未生效: {}", cfg.id, reason);
                    issues.insert(cfg.id.clone(), reason);
                }
            }
        }
        (Self { rules, by_point }, issues)
    }

    fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    fn len(&self) -> usize {
        self.rules.len()
    }
}

impl RuleCompiled {
    /// `Ok(None)` = 规则停用（正常跳过，不算错误）；`Err` = 配置非法、运行时不生效。
    fn compile(rule: &ConvertRuleConfig) -> Result<Option<Self>, String> {
        if !rule.enabled {
            return Ok(None);
        }
        let transform = match rule.transform.as_str() {
            "raw" => Transform::Raw,
            "linear" => {
                let (Some(scale), Some(offset)) = (rule.scale, rule.offset) else {
                    return Err("linear 缺 scale/offset".to_string());
                };
                if !scale.is_finite() || !offset.is_finite() {
                    return Err("linear scale/offset 非有限数值".to_string());
                }
                Transform::Linear { scale, offset }
            }
            "enum" => {
                let map: HashMap<String, String> = rule
                    .enum_map
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .filter_map(|item| {
                        if item.label.is_empty() {
                            return None;
                        }
                        let v = item.key.trim().parse::<f64>().ok()?;
                        if !v.is_finite() {
                            return None;
                        }
                        // P1-13：按运行期同一归一化键入库（"1.0"/"01"/"+1"/"1e0" → "1"），
                        // 否则配置校验通过但永远匹配不到 format!("{}", value)。
                        Some((enum_key_for_value(v), item.label.clone()))
                    })
                    .collect();
                if map.is_empty() {
                    return Err("enum_map 为空或全部非法".to_string());
                }
                Transform::Enum(map)
            }
            other => {
                return Err(format!("未知 transform \"{other}\""));
            }
        };
        if rule.source_point_id.trim().is_empty() {
            return Err("source_point_id 为空".to_string());
        }
        Ok(Some(Self {
            id: rule.id.clone(),
            source_point_id: rule.source_point_id.clone(),
            transform,
        }))
    }
}

/// enum 数值键的归一化字符串：与 f64 Display 口径一致，并把 `-0.0` 统一成 `0`。
fn enum_key_for_value(value: f64) -> String {
    let normalized = if value == 0.0 { 0.0 } else { value };
    format!("{}", normalized)
}

/// 协议转换引擎（线程安全；apply 只读规则快照，热重载无锁切换）
pub struct ConvertEngine {
    rules: ArcSwap<RuleSet>,
    /// DD-15：运行时编译失败、当前不生效的规则（rule_id → 原因），供界面标注。
    issues: RwLock<HashMap<String, String>>,
    hits: Mutex<HashMap<String, ConvertHit>>,
}

impl ConvertEngine {
    /// 从配置构建引擎（非法规则跳过 + 记账，见 `RuleCompiled::compile`）
    pub fn new(rules: Vec<ConvertRuleConfig>) -> Arc<Self> {
        let (rule_set, issues) = RuleSet::compile(&rules);
        Arc::new(Self {
            rules: ArcSwap::from_pointee(rule_set),
            issues: RwLock::new(issues),
            hits: Mutex::new(HashMap::new()),
        })
    }

    /// 空引擎（测试/无配置场景；apply 早退零开销）
    pub fn empty() -> Arc<Self> {
        Self::new(Vec::new())
    }

    /// 热重载：原子替换规则集；命中记账保留（规则 id 不变则记账延续）
    pub fn update_rules(&self, rules: Vec<ConvertRuleConfig>) {
        let (rule_set, issues) = RuleSet::compile(&rules);
        self.rules.store(Arc::new(rule_set));
        *self.issues.write() = issues;
    }

    /// DD-15：当前运行时未生效的转换规则及原因（配置保留、界面可标注）。
    pub fn compile_issues(&self) -> HashMap<String, String> {
        self.issues.read().clone()
    }

    /// 规则数（编译后、仅启用的）
    pub fn rule_count(&self) -> usize {
        self.rules.load().len()
    }

    /// 对一批数据点执行转换模板（仅 Good 点；空规则集早退）
    pub fn apply(&self, points: &mut [DataPoint]) {
        let rules = self.rules.load();
        if rules.is_empty() {
            return;
        }
        let now = DataPoint::now();
        for dp in points.iter_mut() {
            if dp.quality != Quality::Good {
                continue;
            }
            // 索引命中：只遍历该点位自己的规则（保序），跳过其余全部规则
            let Some(matched) = rules.by_point.get(dp.point_id.as_str()) else {
                continue;
            };
            for rule in matched.iter() {
                match &rule.transform {
                    Transform::Raw => {
                        self.record_hit(&rule.id, format!("{}", dp.value), now);
                    }
                    Transform::Linear { scale, offset } => {
                        let v = dp.value * scale + offset;
                        if v.is_finite() {
                            dp.value = v;
                            self.record_hit(&rule.id, format!("{}", v), now);
                        } else {
                            // 防御深度：换算结果 NaN/Inf 时降级，不让脏数据进北向/落库。
                            // 日志先打（此时 dp.value 仍是换算前的原始量纲值，便于定位配置）。
                            tracing::warn!(
                                "convert rule {}: linear({}*{}+{}) 非有限，点 {} 降级 Uncertain",
                                rule.id,
                                dp.value,
                                scale,
                                offset,
                                dp.point_id
                            );
                            // value 归零：`value` 字段的语义是「换算后的工程量」，换算失败时
                            // 保留未换算的原始量纲值会让下游（历史/报警/北向）把它当工程量误读；
                            // 归零与 `DataPoint::good` 的非有限口径一致（原始读数仍在 raw_value）。
                            dp.value = 0.0;
                            // 清空 value_text：同一 chain 里排在 linear 之前的 enum 规则可能已按
                            // 未换算值贴过标签，留着就是错误状态文本。
                            dp.value_text = None;
                            dp.quality = Quality::Uncertain;
                            dp.quality_reason = "convert:NON_FINITE".to_string();
                            // 该点位剩余规则（含 enum）一律不再执行：降级后继续查表只会按
                            // 未换算值贴错标签。
                            break;
                        }
                    }
                    Transform::Enum(map) => {
                        // Rust f64 Display 已归一化整数（1.0 → "1"），一次查找同时覆盖
                        // 精确匹配（1.5 → "1.5"）与整数匹配（1.0 命中 key "1"）。
                        let key = enum_key_for_value(dp.value);
                        if let Some(label) = map.get(&key) {
                            dp.value_text = Some(label.clone());
                            self.record_hit(&rule.id, label.clone(), now);
                        }
                    }
                }
            }
        }
    }

    /// 回查某点位某值在当前 enum 规则下的文本标签（北向 payload 构建期**兜底**补
    /// value_text 用）。
    ///
    /// 背景：enum 转换在 `apply` 时把标签写入 `DataPoint.value_text`，该标签随入队
    /// 落库到 `QueuedItem.value_text`。北向构建报文时**优先直接读**该字段（与历史表
    /// 同源、且不受规则热重载影响）；仅当该字段为空（批次 C 之前落库的历史行、
    /// NULL 列）时才调用本方法按当前规则集回查，避免老数据丢标签。
    ///
    /// 判定口径与 `apply` 的 enum 分支一致：`source_point_id == point_id`，且
    /// `format!("{}", value)`（Display 归一化：1.0 → "1"）命中 enum_map 的 key。
    ///
    /// 参数 `value` 必须是**转换后**的值（`DataPoint.value` / `QueuedItem.value`），
    /// 与 `apply` 用的是同一个字段；传 `raw_value` 会在「线性+枚举串联」等场景下
    /// 得到与 `apply` 不同的 key（Bug 169）。
    ///
    /// 不命中/无规则返回 None；只读不记账（不污染 hits）。
    pub fn enum_label_for(&self, point_id: &str, value: f64) -> Option<String> {
        let rules = self.rules.load();
        // 走索引：只在该点位自己的规则里找 enum，不再全表线性扫描
        let matched = rules.by_point.get(point_id)?;
        let key = enum_key_for_value(value);
        for rule in matched.iter() {
            if let Transform::Enum(map) = &rule.transform {
                if let Some(label) = map.get(&key) {
                    return Some(label.clone());
                }
            }
        }
        None
    }

    fn record_hit(&self, rule_id: &str, last_value: String, at_ms: i64) {
        self.hits.lock().insert(
            rule_id.to_string(),
            ConvertHit {
                last_value,
                last_converted_at_ms: at_ms,
            },
        );
    }

    /// 命中记账快照（rule_id → 最近一次转换），供 API list 合并展示
    pub fn hits_snapshot(&self) -> HashMap<String, ConvertHit> {
        self.hits.lock().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ConvertEnumItemConfig;

    fn rule(id: &str, point_id: &str, transform: &str) -> ConvertRuleConfig {
        ConvertRuleConfig {
            id: id.to_string(),
            name: id.to_string(),
            source_proto: "modbus-tcp".to_string(),
            source_point_id: point_id.to_string(),
            source_point_name: String::new(),
            target_proto: "mqtt".to_string(),
            target_tag: String::new(),
            transform: transform.to_string(),
            scale: None,
            offset: None,
            enum_map: None,
            enabled: true,
            created_at_ms: 0,
        }
    }

    fn dp(point_id: &str, value: f64) -> DataPoint {
        DataPoint::good(point_id, "dev1", value, value, "f32")
    }

    #[test]
    fn raw_rule_records_hit_without_changing_value() {
        let engine = ConvertEngine::new(vec![rule("cv1", "p1", "raw")]);
        let mut points = vec![dp("p1", 25.3)];
        engine.apply(&mut points);
        assert_eq!(points[0].value, 25.3);
        assert!(points[0].value_text.is_none());
        let hits = engine.hits_snapshot();
        assert_eq!(hits["cv1"].last_value, "25.3");
        assert!(hits["cv1"].last_converted_at_ms > 0);
    }

    #[test]
    fn linear_rule_scales_value() {
        let mut r = rule("cv2", "p1", "linear");
        r.scale = Some(100.0);
        r.offset = Some(1.5);
        let engine = ConvertEngine::new(vec![r]);
        let mut points = vec![dp("p1", 1.6)];
        engine.apply(&mut points);
        assert_eq!(points[0].value, 161.5);
        assert_eq!(engine.hits_snapshot()["cv2"].last_value, "161.5");
    }

    #[test]
    fn enum_rule_writes_value_text_and_keeps_numeric() {
        let mut r = rule("cv3", "p1", "enum");
        r.enum_map = Some(vec![
            ConvertEnumItemConfig {
                key: "0".to_string(),
                label: "停机".to_string(),
            },
            ConvertEnumItemConfig {
                key: "1".to_string(),
                label: "运行".to_string(),
            },
        ]);
        let engine = ConvertEngine::new(vec![r]);
        // 浮点 1.0 应命中 key "1"（Display 归一化）
        let mut points = vec![dp("p1", 1.0)];
        engine.apply(&mut points);
        assert_eq!(points[0].value, 1.0);
        assert_eq!(points[0].value_text.as_deref(), Some("运行"));
        assert_eq!(engine.hits_snapshot()["cv3"].last_value, "运行");

        // 非整数精确匹配
        let mut r2 = rule("cv4", "p2", "enum");
        r2.enum_map = Some(vec![ConvertEnumItemConfig {
            key: "1.5".to_string(),
            label: "半速".to_string(),
        }]);
        let engine2 = ConvertEngine::new(vec![r2]);
        let mut points2 = vec![dp("p2", 1.5)];
        engine2.apply(&mut points2);
        assert_eq!(points2[0].value_text.as_deref(), Some("半速"));

        // 未命中不写 value_text、不更新记账（上次命中保留）
        let mut points3 = vec![dp("p2", 9.0)];
        engine2.apply(&mut points3);
        assert!(points3[0].value_text.is_none());
        assert_eq!(engine2.hits_snapshot()["cv4"].last_value, "半速");
    }

    /// P1-13：enum_map 的数值 key 必须按运行期归一化口径匹配。
    #[test]
    fn enum_keys_are_normalized_to_runtime_format() {
        let mut r = rule("cv-norm", "p1", "enum");
        r.enum_map = Some(vec![
            ConvertEnumItemConfig {
                key: "1.0".to_string(),
                label: "运行".to_string(),
            },
            ConvertEnumItemConfig {
                key: "0.50".to_string(),
                label: "半速".to_string(),
            },
            ConvertEnumItemConfig {
                key: "02".to_string(),
                label: "二".to_string(),
            },
            ConvertEnumItemConfig {
                key: "1e1".to_string(),
                label: "十".to_string(),
            },
        ]);
        let engine = ConvertEngine::new(vec![r]);
        assert_eq!(engine.compile_issues().len(), 0, "合法数值 key 不应报错");
        for (value, expect) in [(1.0, "运行"), (0.5, "半速"), (2.0, "二"), (10.0, "十")] {
            let mut pts = vec![dp("p1", value)];
            engine.apply(&mut pts);
            assert_eq!(
                pts[0].value_text.as_deref(),
                Some(expect),
                "value={value} 应命中归一化后的 enum key"
            );
        }
        assert_eq!(engine.enum_label_for("p1", 5.0), None);
        assert_eq!(engine.enum_label_for("p1", 0.5).as_deref(), Some("半速"));
    }

    /// 回归（性能优化 #5）：按 `point_id` 建索引后，同一 point 的多条规则
    /// 必须**仍按配置顺序**应用，且不被其它 point 的规则干扰。
    ///
    /// 配置顺序刻意交错（p1 linear → 无关点 p2 enum → p1 enum）：若索引把同 point
    /// 的规则重排或去重，linear 就不会先于 enum 生效，enum 也查不到换算后的 "10"。
    #[test]
    fn apply_keeps_rule_order_per_point_with_index() {
        let mut linear = rule("cv-lin", "p1", "linear");
        linear.scale = Some(10.0);
        linear.offset = Some(0.0);

        let mut other = rule("cv-other", "p2", "enum");
        other.enum_map = Some(vec![ConvertEnumItemConfig {
            key: "1".to_string(),
            label: "运行".to_string(),
        }]);

        let mut en = rule("cv-enum", "p1", "enum");
        en.enum_map = Some(vec![ConvertEnumItemConfig {
            key: "10".to_string(),
            label: "十".to_string(),
        }]);

        let engine = ConvertEngine::new(vec![linear, other, en]);
        assert_eq!(
            engine.rule_count(),
            3,
            "同一 point 的多条规则都必须计入（索引不得去重）"
        );

        let mut points = vec![dp("p1", 1.0)];
        engine.apply(&mut points);
        assert_eq!(points[0].value, 10.0, "linear 必须先于 enum 生效");
        assert_eq!(
            points[0].value_text.as_deref(),
            Some("十"),
            "enum 应命中 linear 换算后的 key \"10\""
        );
        assert!(
            !engine.hits_snapshot().contains_key("cv-other"),
            "其它 point 的规则不应被应用到 p1"
        );
    }

    /// 回归（性能优化 #5）：`enum_label_for` 走索引，只在目标点位的规则里查，
    /// 无关点位（此处 50 条噪音规则）不影响命中与未命中判定。
    #[test]
    fn enum_label_for_uses_point_index() {
        let mut rules: Vec<ConvertRuleConfig> = (0..50)
            .map(|i| {
                let mut r = rule(&format!("cv-noise-{i}"), &format!("noise-{i}"), "enum");
                r.enum_map = Some(vec![ConvertEnumItemConfig {
                    key: "1".to_string(),
                    label: format!("噪音{i}"),
                }]);
                r
            })
            .collect();
        let mut target = rule("cv-target", "p1", "enum");
        target.enum_map = Some(vec![ConvertEnumItemConfig {
            key: "1".to_string(),
            label: "运行".to_string(),
        }]);
        rules.push(target);

        let engine = ConvertEngine::new(rules);
        assert_eq!(
            engine.enum_label_for("p1", 1.0).as_deref(),
            Some("运行"),
            "应命中目标点位的标签，而非噪音点位"
        );
        assert!(
            engine.enum_label_for("p_unknown", 1.0).is_none(),
            "无规则点位应返回 None"
        );
        assert!(
            ConvertEngine::empty().enum_label_for("p1", 1.0).is_none(),
            "空引擎应返回 None"
        );
    }

    #[test]
    fn only_good_points_and_matching_id_are_converted() {
        let mut r = rule("cv5", "p1", "linear");
        r.scale = Some(10.0);
        r.offset = Some(0.0);
        let engine = ConvertEngine::new(vec![r]);
        let mut bad = dp("p1", 5.0);
        bad.quality = Quality::Bad;
        let mut other = dp("p_other", 5.0);
        let mut points = vec![bad.clone(), other.clone()];
        engine.apply(&mut points);
        assert_eq!(points[0].value, 5.0); // Bad 点直通
        assert_eq!(points[1].value, 5.0); // point_id 不匹配
        assert!(engine.hits_snapshot().is_empty());
        // 引用保持，消除未使用告警
        let _ = (&mut bad, &mut other);
    }

    #[test]
    fn invalid_rules_are_skipped_at_compile() {
        // linear 缺 scale/offset → 跳过
        let engine = ConvertEngine::new(vec![rule("bad1", "p1", "linear")]);
        assert_eq!(engine.rule_count(), 0);
        // 未知 transform → 跳过
        let engine = ConvertEngine::new(vec![rule("bad2", "p1", "wat")]);
        assert_eq!(engine.rule_count(), 0);
        // enum_map 空 → 跳过
        let engine = ConvertEngine::new(vec![rule("bad3", "p1", "enum")]);
        assert_eq!(engine.rule_count(), 0);
        // 禁用 → 跳过
        let mut disabled = rule("bad4", "p1", "raw");
        disabled.enabled = false;
        let engine = ConvertEngine::new(vec![disabled]);
        assert_eq!(engine.rule_count(), 0);
    }

    #[test]
    fn update_rules_swaps_atomically_and_keeps_hits() {
        let engine = ConvertEngine::new(vec![rule("cv6", "p1", "raw")]);
        let mut points = vec![dp("p1", 1.0)];
        engine.apply(&mut points);
        assert_eq!(engine.rule_count(), 1);

        // 热重载：换成 linear；同 id 记账保留
        let mut r = rule("cv6", "p1", "linear");
        r.scale = Some(2.0);
        r.offset = Some(0.0);
        engine.update_rules(vec![r]);
        assert_eq!(engine.rule_count(), 1);
        let mut points = vec![dp("p1", 3.0)];
        engine.apply(&mut points);
        assert_eq!(points[0].value, 6.0);
        assert_eq!(engine.hits_snapshot()["cv6"].last_value, "6");

        // 清空规则集后早退
        engine.update_rules(vec![]);
        assert_eq!(engine.rule_count(), 0);
        let mut points = vec![dp("p1", 3.0)];
        engine.apply(&mut points);
        assert_eq!(points[0].value, 3.0);
    }

    #[test]
    fn enum_label_for_matches_current_rules() {
        let mut r = rule("cv8", "p1", "enum");
        r.enum_map = Some(vec![
            ConvertEnumItemConfig {
                key: "0".to_string(),
                label: "停机".to_string(),
            },
            ConvertEnumItemConfig {
                key: "1".to_string(),
                label: "运行".to_string(),
            },
        ]);
        let engine = ConvertEngine::new(vec![r]);

        // 命中：整数 Display 归一化（1.0 命中 key "1"）
        assert_eq!(engine.enum_label_for("p1", 1.0).as_deref(), Some("运行"));
        assert_eq!(engine.enum_label_for("p1", 0.0).as_deref(), Some("停机"));
        // 未命中：值不在映射表 / point_id 不匹配 / 非 enum 规则点位
        assert!(engine.enum_label_for("p1", 9.0).is_none());
        assert!(engine.enum_label_for("p_other", 1.0).is_none());
        // 空引擎
        assert!(ConvertEngine::empty().enum_label_for("p1", 1.0).is_none());

        // 热重载后读当前规则（不是构建期快照）
        let mut r2 = rule("cv8", "p1", "enum");
        r2.enum_map = Some(vec![ConvertEnumItemConfig {
            key: "1".to_string(),
            label: "运转".to_string(),
        }]);
        engine.update_rules(vec![r2]);
        assert_eq!(engine.enum_label_for("p1", 1.0).as_deref(), Some("运转"));
    }

    #[test]
    fn linear_non_finite_result_degrades_to_uncertain() {
        let mut r = rule("cv7", "p1", "linear");
        r.scale = Some(f64::MAX);
        r.offset = Some(0.0);
        let engine = ConvertEngine::new(vec![r]);
        let mut points = vec![dp("p1", f64::MAX)];
        engine.apply(&mut points);
        assert_eq!(points[0].quality, Quality::Uncertain);
        assert_eq!(points[0].quality_reason, "convert:NON_FINITE");
    }
}
