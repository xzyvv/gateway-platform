//! DLT645/CJT188 数据标识（DI）唯一性的共享判定。
//!
//! `address` 对这类表计是设备通信地址，同一台表的多个数据项天然相同；
//! 真正区分数据项的是 `data_id`。本模块只提供寻址身份与计数比较，
//! 不把规则加入 `validate_all()`：历史重复 DI 仍可启动和体检告警，
//! 新写入由 Web 保存/批量入口按“重复数是否净增”拒绝。

use std::collections::{HashMap, HashSet};

use crate::config::PointConfig;

/// 结构化原因码，与配置体检及批量编辑回执保持一致。
pub const POINT_DATA_ID_DUP: &str = "point_data_id_dup";

/// 一个 DI 冲突的最小可读描述。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeterDataIdConflict {
    pub point_id: String,
    pub data_id: String,
    pub with_point_id: String,
}

impl MeterDataIdConflict {
    pub fn reason(&self) -> String {
        format!(
            "点位 '{}' 的数据标识 DI '{}' 与同设备/协议的点位 '{}' 重复；\
             请修改其中一个点位的 data_id（数据标识），不要修改设备通信地址 address",
            self.point_id, self.data_id, self.with_point_id
        )
    }
}

/// 与前端 `normalizeMeterDataId` 保持同一比较口径：去空白和 `0x` 前缀并转大写。
/// 空值返回 `None`，避免把历史缺失 DI 当成同一个空标识。
pub fn normalize_meter_data_id(raw: Option<&str>) -> Option<String> {
    let raw = raw.unwrap_or("").trim();
    let value = raw
        .strip_prefix("0x")
        .or_else(|| raw.strip_prefix("0X"))
        .unwrap_or(raw)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_ascii_uppercase();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

pub fn is_meter_protocol(protocol: &str) -> bool {
    crate::domain::is_meter_protocol(protocol)
}

/// CJT188 数据标识位数由总线方言决定：2004/2018 标准方言为 4 位 hex（2 字节 DI），
/// 内建 Vendor7 方言为 14 位 hex（7 字节 DI）。
pub fn cjt188_di_digits_len(variant: Option<&str>) -> usize {
    match variant
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "2004" | "2018" => 4,
        _ => 14,
    }
}

/// 表计数据标识格式校验（DLT645 8 位 hex；CJT188 4/14 位 hex，可按总线方言精确限定）。
/// `cjt_di_len=None` 表示不知道总线方言时接受 4 或 14 位。
pub fn meter_data_id_format_error(
    protocol: &str,
    raw: &str,
    cjt_di_len: Option<usize>,
) -> Option<String> {
    let Some(norm) = normalize_meter_data_id(Some(raw)) else {
        return Some(format!("data_id '{raw}' 格式非法：不能为空"));
    };
    if !norm.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(format!(
            "data_id '{raw}' 格式非法：只能包含十六进制字符 0-9/A-F"
        ));
    }
    match protocol.to_ascii_lowercase().as_str() {
        "dlt645" => {
            if norm.len() == 8 {
                None
            } else {
                Some(format!(
                    "data_id '{raw}' 格式非法：DLT645 数据标识必须为 8 位十六进制（当前 {} 位）",
                    norm.len()
                ))
            }
        }
        "cjt188" => {
            let ok = match cjt_di_len {
                Some(n) => norm.len() == n,
                None => norm.len() == 4 || norm.len() == 14,
            };
            if ok {
                None
            } else {
                match cjt_di_len {
                    Some(n) => Some(format!(
                        "data_id '{raw}' 格式非法：当前总线方言要求 CJT188 数据标识为 {n} 位十六进制（当前 {} 位）",
                        norm.len()
                    )),
                    None => Some(format!(
                        "data_id '{raw}' 格式非法：CJT188 数据标识必须为 4 位（2004/2018）或 14 位（内建方言）十六进制（当前 {} 位）",
                        norm.len()
                    )),
                }
            }
        }
        _ => None,
    }
}

/// 表计通信地址格式校验（设备与点位共用同一口径）。
///
/// 按运行期 `parse_bcd_address` 口径：纯 ASCII 数字，长度不超过 6 字节
/// （DLT645 12 位）/ 7 字节（CJT188 14 位），允许短地址前导补零。
/// 返回不含 `point 'id'` / `devices[i]` 前缀的纯规则文案，调用方按上下文加定位。
pub fn meter_address_format_error(protocol: &str, address: &str) -> Option<String> {
    let proto = protocol.to_ascii_lowercase();
    if !matches!(proto.as_str(), "dlt645" | "cjt188") {
        return None;
    }
    let max_addr_digits = if proto == "dlt645" { 12 } else { 14 };
    if address.is_empty() {
        Some(format!("address 不能为空：{} 需要表计通信地址", protocol))
    } else if !address.chars().all(|c| c.is_ascii_digit()) || address.len() > max_addr_digits {
        Some(format!(
            "address '{}' 格式非法：{} 通信地址必须是纯数字 BCD，且不超过 {} 位",
            address, protocol, max_addr_digits
        ))
    } else {
        None
    }
}

/// 表计点位寻址错误（不含 `point 'id'` 前缀，供点位规则聚合器统一包装）。
pub fn meter_point_addressing_messages(p: &PointConfig, cjt_di_len: Option<usize>) -> Vec<String> {
    let proto = p.protocol.to_ascii_lowercase();
    if !matches!(proto.as_str(), "dlt645" | "cjt188") {
        return Vec::new();
    }
    let mut errs = Vec::new();
    if let Some(msg) = meter_address_format_error(&p.protocol, &p.address) {
        errs.push(msg);
    }
    let di_exempt = match proto.as_str() {
        "dlt645" => matches!(p.function_code, Some(0x0C) | Some(0x0F)),
        "cjt188" => matches!(p.function_code, Some(0x15)),
        _ => false,
    };
    if di_exempt {
        return errs;
    }
    let raw = p.data_id.as_deref().unwrap_or("");
    if normalize_meter_data_id(Some(raw)).is_none() {
        errs.push(format!("缺少 data_id：{} 需要数据标识寻址", p.protocol));
    } else if let Some(msg) = meter_data_id_format_error(&p.protocol, raw, cjt_di_len) {
        errs.push(msg);
    }
    errs
}

/// 手工/展开表计点位的 DI 与通信地址门禁。
///
/// - 通信地址按运行期 `parse_bcd_address` 口径：纯 ASCII 数字，长度不超过
///   6 字节（DLT645 12 位）/ 7 字节（CJT188 14 位），允许短地址前导补零；
/// - 读/写数据点必须配置 data_id 且符合协议十六进制格式；写通信地址/密码命令
///   （DLT645 0x0C/0x0F、CJT188 0x15）不需要 DI，仅校验地址。
pub fn meter_point_addressing_errors(p: &PointConfig, cjt_di_len: Option<usize>) -> Vec<String> {
    meter_point_addressing_messages(p, cjt_di_len)
        .into_iter()
        .map(|msg| format!("point '{}' {msg}", p.id))
        .collect()
}

/// Modbus 运行期等效读功能码：写功能码/未知值在轮询读路径会归一化
/// （FC5/15→1、FC6/16→3、未知→3，见 `south::protocol::modbus::batch::read_function_code`）。
pub fn modbus_read_function_code(fc: Option<u8>) -> u8 {
    match fc.unwrap_or(3) {
        1 | 5 | 15 => 1,
        2 => 2,
        4 => 4,
        3 | 6 | 16 => 3,
        _ => 3,
    }
}

/// Modbus 物理寻址身份键：与运行期分组口径一致。
///
/// - `slave_id=None` 在运行期按 `1` 处理（`south::protocol::modbus` 采集/合并批次）；
/// - 功能码按等效读功能码归一化；
/// - 总线 trim、协议小写；不含 `device_id`（同一总线同从站同功能码同寄存器
///   无论挂在几台设备下，实际读的都是同一物理寄存器）。
pub fn modbus_addressing_key(
    bus: &str,
    protocol: &str,
    slave_id: Option<u8>,
    function_code: Option<u8>,
    address_num: u16,
) -> String {
    format!(
        "modbus|{}|{}|{}|{}|{}",
        bus.trim(),
        protocol.to_ascii_lowercase(),
        slave_id.unwrap_or(1),
        modbus_read_function_code(function_code),
        address_num
    )
}

/// 物理设备范围：优先使用稳定的 device_id；未绑定设备的历史点位退回通信地址。
fn device_scope(point: &PointConfig) -> String {
    point
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| format!("id:{id}"))
        .unwrap_or_else(|| format!("addr:{}", point.address.trim()))
}

/// 同设备、同总线、同协议下的 DI 身份键。
///
/// 协议必须参与比较：DLT645 与 CJT188 的 DI 长度和语义不同；
/// 总线也参与，避免不同总线上通信地址相同的未绑定表计被误判为同一台。
pub fn meter_data_id_key(point: &PointConfig, data_id: &str) -> String {
    format!(
        "{}|{}|{}|data_id|{}",
        device_scope(point),
        point.bus.trim(),
        point.protocol.to_ascii_lowercase(),
        data_id
    )
}

fn duplicate_counts(points: &[PointConfig]) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for point in points {
        // 停用点位不进采集调度，不占用 DI；与周期冲突/报告重复校验口径一致。
        if !point.enabled || !is_meter_protocol(&point.protocol) {
            continue;
        }
        let Some(data_id) = normalize_meter_data_id(point.data_id.as_deref()) else {
            continue;
        };
        *counts
            .entry(meter_data_id_key(point, &data_id))
            .or_insert(0) += 1;
    }
    counts.retain(|_, count| *count > 1);
    counts
}

/// 返回 `candidate` 与 `points` 中另一点位的冲突；`ignore_id` 用于更新时排除自身。
///
/// 调用方若在可变副本上逐条更新，可先写入候选再把自身 id 放进 `ignore_id`。
/// 同一点位 id 在 `points` 中应至多出现一次；重复 id 由全局 point.id 门禁负责。
pub fn find_data_id_conflict(
    points: &[PointConfig],
    candidate: &PointConfig,
    ignore_id: Option<&str>,
) -> Option<MeterDataIdConflict> {
    if !candidate.enabled || !is_meter_protocol(&candidate.protocol) {
        return None;
    }
    let data_id = normalize_meter_data_id(candidate.data_id.as_deref())?;
    let key = meter_data_id_key(candidate, &data_id);
    points
        .iter()
        .filter(|other| Some(other.id.as_str()) != ignore_id)
        .find(|other| {
            if !other.enabled || !is_meter_protocol(&other.protocol) {
                return false;
            }
            normalize_meter_data_id(other.data_id.as_deref())
                .is_some_and(|other_di| meter_data_id_key(other, &other_di) == key)
        })
        .map(|other| MeterDataIdConflict {
            point_id: candidate.id.clone(),
            data_id,
            with_point_id: other.id.clone(),
        })
}

/// 比较保存前后的重复计数，只拒绝“新增/加剧”的 DI 冲突。
///
/// - 新建重复 DI：计数 1 → 2，拒绝；
/// - 在已有重复组中再加一条：2 → 3，拒绝；
/// - 修改无关字段、删除重复项、把 DI 改唯一：重复数不净增，允许保存；
/// - 历史重复仍保留时，不阻断本次无关修改，也不阻止网关启动。
///
/// 比较的是每个冲突组的“超出首条的重复条数”之和。仅把某个已有重复组
/// 整体迁移到另一个设备/总线会表现为旧组减少、新组增加，仍会被拒绝，
/// 因为新物理范围内确实新增了重复占用。
pub fn increased_data_id_keys(before: &[PointConfig], after: &[PointConfig]) -> HashSet<String> {
    let old_counts = duplicate_counts(before);
    let new_counts = duplicate_counts(after);
    let mut increased_keys = HashSet::new();
    for (key, new_count) in &new_counts {
        let old_count = old_counts.get(key).copied().unwrap_or(1);
        if *new_count > old_count {
            increased_keys.insert(key.clone());
        }
    }
    increased_keys
}

/// 判断一次更新是否改变了表计 DI 的物理寻址身份。
/// 只改名称、换算、告警等字段的条目不应被当作冲突制造者撤销。
pub fn meter_addressing_changed(before: &PointConfig, after: &PointConfig) -> bool {
    if is_meter_protocol(&before.protocol) != is_meter_protocol(&after.protocol) {
        return true;
    }
    if !is_meter_protocol(&after.protocol) {
        return false;
    }
    let before_di = normalize_meter_data_id(before.data_id.as_deref());
    let after_di = normalize_meter_data_id(after.data_id.as_deref());
    before_di != after_di
        || before.device_id.as_deref().map(str::trim) != after.device_id.as_deref().map(str::trim)
        || before.bus.trim() != after.bus.trim()
        || !before.protocol.eq_ignore_ascii_case(&after.protocol)
        || (before.device_id.as_deref().unwrap_or("").trim().is_empty()
            && before.address.trim() != after.address.trim())
}

pub fn find_increased_data_id_conflicts(
    before: &[PointConfig],
    after: &[PointConfig],
) -> Vec<MeterDataIdConflict> {
    let increased_keys = increased_data_id_keys(before, after);
    if increased_keys.is_empty() {
        return Vec::new();
    }

    let before_by_id: HashMap<&str, &PointConfig> =
        before.iter().map(|p| (p.id.as_str(), p)).collect();
    let mut conflicts = Vec::new();
    for point in after {
        if !point.enabled || !is_meter_protocol(&point.protocol) {
            continue;
        }
        let Some(data_id) = normalize_meter_data_id(point.data_id.as_deref()) else {
            continue;
        };
        let key = meter_data_id_key(point, &data_id);
        if !increased_keys.contains(&key) {
            continue;
        }
        let contributed = before_by_id
            .get(point.id.as_str())
            .is_none_or(|old| meter_addressing_changed(old, point));
        if !contributed {
            continue;
        }
        let Some(other) = after.iter().find(|other| {
            other.id != point.id
                && other.enabled
                && is_meter_protocol(&other.protocol)
                && normalize_meter_data_id(other.data_id.as_deref())
                    .is_some_and(|di| meter_data_id_key(other, &di) == key)
        }) else {
            continue;
        };
        conflicts.push(MeterDataIdConflict {
            point_id: point.id.clone(),
            data_id,
            with_point_id: other.id.clone(),
        });
    }
    conflicts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(id: &str, device: &str, di: Option<&str>) -> PointConfig {
        PointConfig {
            id: id.to_string(),
            device_id: Some(device.to_string()),
            bus: "bus0".to_string(),
            protocol: "dlt645".to_string(),
            address: "123456789012".to_string(),
            data_id: di.map(str::to_string),
            ..PointConfig::default()
        }
    }

    #[test]
    fn normalized_identity_matches_health_report() {
        let a = point("a", "d1", Some("0x00 01 AB cd"));
        let b = point("b", "d1", Some("0001ABCD"));
        assert!(find_data_id_conflict(&[a], &b, None).is_some());
        assert_eq!(normalize_meter_data_id(Some("  ")), None);
    }

    #[test]
    fn update_can_keep_its_own_di_but_not_steal_another_points_di() {
        let a = point("a", "d1", Some("0001"));
        let b = point("b", "d1", Some("0002"));
        assert!(find_data_id_conflict(std::slice::from_ref(&a), &a, Some("a")).is_none());
        assert!(find_data_id_conflict(&[a.clone(), b.clone()], &b, Some("b")).is_none());

        let changed_b = point("b", "d1", Some("0001"));
        let conflict = find_data_id_conflict(&[a, b], &changed_b, Some("b")).expect("应冲突");
        assert_eq!(conflict.with_point_id, "a");
    }

    #[test]
    fn only_net_new_duplication_is_rejected() {
        let a = point("a", "d1", Some("0001"));
        let b = point("b", "d1", Some("0001"));
        let before = vec![a.clone(), b.clone()];

        // 历史重复组中的无关修改不会增加计数。
        let mut renamed_b = b.clone();
        renamed_b.name = Some("新名称".into());
        assert!(find_increased_data_id_conflicts(&before, &[a.clone(), renamed_b]).is_empty());

        // 再加一条同 DI 会加剧已有冲突。
        let c = point("c", "d1", Some("0001"));
        let conflicts = find_increased_data_id_conflicts(&before, &[a.clone(), b.clone(), c]);
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].point_id, "c");

        // 删除一条是在治理冲突，不因剩余重复而被拦截。
        assert!(find_increased_data_id_conflicts(&before, &[a]).is_empty());

        // 新建重复组必须拦截。
        let unique = point("u", "d1", Some("0002"));
        let duplicate = point("n", "d1", Some("0002"));
        let conflicts = find_increased_data_id_conflicts(
            std::slice::from_ref(&unique),
            &[unique.clone(), duplicate],
        );
        assert_eq!(conflicts[0].with_point_id, "u");
    }

    #[test]
    fn different_device_protocol_or_bus_is_not_same_physical_scope() {
        let a = point("a", "d1", Some("0001"));
        let mut b = point("b", "d2", Some("0001"));
        assert!(find_data_id_conflict(std::slice::from_ref(&a), &b, None).is_none());
        b.device_id = Some("d1".into());
        b.protocol = "cjt188".into();
        assert!(find_data_id_conflict(std::slice::from_ref(&a), &b, None).is_none());
        b.protocol = "dlt645".into();
        b.bus = "bus1".into();
        assert!(find_data_id_conflict(&[a], &b, None).is_none());
    }

    /// 停用点位不参与采集，不应占用 DI、不应触发新增冲突门禁。
    #[test]
    fn disabled_points_do_not_count_for_data_id_conflicts() {
        let mut disabled = point("old", "d1", Some("0001"));
        disabled.enabled = false;
        let active = point("new", "d1", Some("0001"));

        // 先停用旧点再建同 DI 新点：允许保存
        assert!(
            find_increased_data_id_conflicts(
                std::slice::from_ref(&disabled),
                &[disabled.clone(), active.clone()]
            )
            .is_empty(),
            "停用点不应与新点构成 DI 冲突"
        );
        assert!(
            find_data_id_conflict(std::slice::from_ref(&disabled), &active, None).is_none(),
            "停用点不应被判为冲突对端"
        );

        // 两个都启用才拦截
        let mut enabled = disabled.clone();
        enabled.enabled = true;
        assert!(
            !find_increased_data_id_conflicts(
                std::slice::from_ref(&enabled),
                &[enabled.clone(), active]
            )
            .is_empty(),
            "启用点重复 DI 仍须拦截"
        );
    }
}
