//! Web 校验报告（P4）：`POST /api/config/validate` 的唯一规则来源。
//!
//! 与 [`super::gate`] 的区别：门禁（`validate_all`）在启动/保存时 fail-fast，
//! 报告则做**只读**检查并把问题分为 error / warning / info 三级——前者阻断，
//! 后两者只提示。新增交叉规则只加在报告侧时，不会让历史配置无法启动。

use crate::config::point::RatioScope;
use crate::config::GatewayConfig;

mod issue;

pub use issue::ConfigValidationIssue;
use issue::{field_path_of, push_error, push_level};

/// 变比适用性与单位推荐清单告警（手工点位 / 模板展开点位共用）。
fn push_ratio_and_unit_warnings(
    points: &[crate::config::PointConfig],
    issues: &mut Vec<ConfigValidationIssue>,
) {
    for p in points {
        let scope = p.ratio_scope();
        let unit = p.unit.as_deref().unwrap_or("(空)");
        if let Some(ct) = p.ct_ratio {
            if !matches!(scope, RatioScope::Ct | RatioScope::Both) {
                push_level(
                    issues,
                    "warning",
                    "ratio_not_applicable",
                    format!("points[{}].ct_ratio", p.id),
                    format!(
                        "点位 {} 单位为 {unit}，不受 CT 变比影响（电压只受 PT 影响、功率因数两者都不受影响），当前 ct_ratio={ct} 不会生效",
                        p.id
                    ),
                );
            }
        }
        if let Some(pt) = p.pt_ratio {
            if !matches!(scope, RatioScope::Pt | RatioScope::Both) {
                push_level(
                    issues,
                    "warning",
                    "ratio_not_applicable",
                    format!("points[{}].pt_ratio", p.id),
                    format!(
                        "点位 {} 单位为 {unit}，不受 PT 变比影响（电流只受 CT 影响、功率因数两者都不受影响），当前 pt_ratio={pt} 不会生效",
                        p.id
                    ),
                );
            }
        }
        // 单位不在推荐清单：只告警不阻断。
        //
        // 前端下拉已限制为规范写法，但 CSV / JSON / API 仍可能写入历史写法
        // （kVar / m³ / KWH）。这类值不影响采集，但上行数据的量纲维度会按字面值
        // 分裂成多份（kVar 与 kvar 被当成两个量纲），看板统计对不上。
        // 存量配置不能硬拒（见 `config::unit`），所以只在这里提示。
        let Some(unit) = p.unit.as_deref() else {
            continue;
        };
        if unit.is_empty() || crate::config::is_recommended_unit(unit) {
            continue;
        }
        push_level(
            issues,
            "warning",
            "unit_not_recommended",
            format!("points[{}].unit", p.id),
            format!(
                "点位 {} 的单位为 {unit}，不在推荐清单内：采集不受影响，但上行维度会按字面值分组（如 kVar 与 kvar 会被当成两个量纲），建议改为规范写法",
                p.id
            ),
        );
    }
}

/// 单条重复寻址命中（同时记录首次出现项与重复项下标，供展开路径过滤重复上报）。
pub(super) struct PointDupHit {
    pub(super) code: &'static str,
    pub(super) field: String,
    pub(super) message: String,
    pub(super) first: usize,
    pub(super) dup: usize,
}

/// 扫描一组点位的寻址重复（Modbus 按运行期等效从站/读功能码/寄存器；表计按归一化 DI；
/// 其它协议按地址）。`first` / `dup` 为在传入切片中的下标。
pub(super) fn point_dup_hits(points: &[crate::config::PointConfig]) -> Vec<PointDupHit> {
    let mut seen: std::collections::HashMap<String, (usize, &str)> =
        std::collections::HashMap::new();
    let mut hits = Vec::new();
    for (i, p) in points.iter().enumerate() {
        // 停用点位不进入采集调度（与周期冲突/快照校验同口径），不参与寻址重复判重。
        if !p.enabled {
            continue;
        }
        let is_meter = super::meter_di::is_meter_protocol(&p.protocol);
        let is_modbus = p.protocol.eq_ignore_ascii_case("modbus");
        // 缺少 address_num 的 Modbus 点位已由 validate_all 报错，这里不再按重复地址二次报错。
        if is_modbus && p.address_num.is_none() {
            continue;
        }
        let (code, field, key) = if is_meter {
            let Some(data_id) = crate::config::normalize_meter_data_id(p.data_id.as_deref()) else {
                continue;
            };
            (
                "point_data_id_dup",
                format!("points[{}].data_id", p.id),
                super::meter_di::meter_data_id_key(p, &data_id),
            )
        } else if is_modbus {
            // `is_modbus && address_num.is_none()` 已跳过
            let addr = p.address_num.unwrap_or(0);
            (
                "point_addr_dup",
                format!("points[{}].address_num", p.id),
                super::meter_di::modbus_addressing_key(
                    &p.bus,
                    &p.protocol,
                    p.slave_id,
                    p.function_code,
                    addr,
                ),
            )
        } else {
            (
                "point_addr_dup",
                format!("points[{}].address", p.id),
                format!(
                    "{}|{}|{}|{}|{}",
                    p.device_id.as_deref().unwrap_or(""),
                    p.bus.trim(),
                    p.protocol.to_ascii_lowercase(),
                    p.slave_id.map(|v| v.to_string()).unwrap_or_default(),
                    p.address.trim()
                ),
            )
        };
        if let Some((first, prev)) = seen.get(&key) {
            let message = if is_meter {
                format!("点位数据标识 DI 与已有点位 {prev} 重复（同一设备/协议）")
            } else if is_modbus {
                format!("点位地址与已有点位 {prev} 重复（同总线/从站/功能码/寄存器）")
            } else {
                format!("点位地址与已有点位 {prev} 重复")
            };
            hits.push(PointDupHit {
                code,
                field,
                message,
                first: *first,
                dup: i,
            });
        } else {
            seen.insert(key, (i, p.id.as_str()));
        }
    }
    hits
}

impl GatewayConfig {
    /// 生成完整校验报告（Web `POST /api/config/validate` 专用）。
    ///
    /// 规则只在这里维护一份：前端不再自行维护阈值/唯一性/引用规则，避免双源漂移。
    /// 本方法**只读检查**，不改变 `validate_all` 的启动期与保存期语义
    /// （启动期仍以 `validate_all` fail-fast，避免历史配置因新增交叉规则无法启动）。
    ///
    /// 无模板清单时退化为 `validate_report_with(&[])`（跳过模板存在性检查）。
    pub fn validate_report(&self) -> Vec<ConfigValidationIssue> {
        self.validate_report_with(&[])
    }

    /// 带模板库清单的完整校验报告。
    ///
    /// `template_names` 为空表示模板库不可用（拉取失败），此时跳过模板存在性检查——
    /// 与旧前端「模板库为空则不做模板类检查」的降级行为一致。
    ///
    /// 本方法是 Web 体检/保存前置校验的**唯一规则来源**：完整性、模板存在性、
    /// 重名、重复地址、悬空引用、超时越界、性能建议全部在这里判定；
    /// 前端只负责按 `code` 映射中文类别与修复建议（展示层职责）。
    pub fn validate_report_with(&self, template_names: &[String]) -> Vec<ConfigValidationIssue> {
        let mut issues: Vec<ConfigValidationIssue> = Vec::new();
        if let Err(errs) = self.validate_all() {
            for e in errs {
                issues.push(ConfigValidationIssue {
                    level: "error",
                    code: "field_invalid",
                    field: field_path_of(&e),
                    message: e,
                });
            }
        }

        let mut seen: std::collections::HashSet<String> = issues
            .iter()
            .map(|i| i.field.clone())
            .filter(|f| !f.is_empty())
            .collect();

        // ---- 交叉项错误（validator / validate_all 无法表达的「多条之间」约束）----

        // 总线端口重复：运行时按 port_name 作 HashMap key，重复会被静默覆盖。
        let mut first_seen: std::collections::HashMap<&str, usize> =
            std::collections::HashMap::new();
        for (i, b) in self.buses.iter().enumerate() {
            let key = b.port_name.trim();
            if key.is_empty() {
                continue;
            }
            if let Some(&first) = first_seen.get(key) {
                push_error(
                    &mut issues,
                    &mut seen,
                    "bus_port_dup",
                    format!("buses[{i}].port_name"),
                    format!(
                        "总线端口 \"{key}\" 重复（与 buses[{first}] 相同）；运行时后端会按 HashMap 覆盖其中一条，请修改端口名"
                    ),
                );
            } else {
                first_seen.insert(key, i);
            }
        }

        let devices = self.devices.as_deref().unwrap_or(&[]);

        // 设备地址唯一性：同一总线 + 协议下地址重复会命中错误设备。
        // Modbus 的运行期寻址字段是 slave_id（缺省按 1）而非展示用 address；
        // 其它协议按通信地址去重。总线/协议统一 trim + 小写归一，避免仅空白/大小写
        // 不同就绕过判重。
        let mut dev_seen: std::collections::HashMap<String, &str> =
            std::collections::HashMap::new();
        for (i, d) in devices.iter().enumerate() {
            let key = if d.protocol.eq_ignore_ascii_case("modbus") {
                format!(
                    "modbus|{}|{}|{}",
                    d.bus.trim(),
                    d.protocol.to_ascii_lowercase(),
                    d.slave_id.unwrap_or(1)
                )
            } else {
                format!(
                    "{}|{}|{}",
                    d.bus.trim(),
                    d.protocol.to_ascii_lowercase(),
                    d.address.trim()
                )
            };
            if let Some(prev) = dev_seen.get(&key) {
                push_error(
                    &mut issues,
                    &mut seen,
                    "device_addr_dup",
                    format!("devices[{i}].address"),
                    format!("设备 {} 与 {prev} 在同一总线+协议下地址重复", d.name),
                );
            } else {
                dev_seen.insert(key, d.name.as_str());
            }
        }

        // 设备重名：点位展开要求设备名全局唯一，重名会让整批展开失败（界面表现为全站 0 点位）。
        let mut name_first: std::collections::HashMap<&str, usize> =
            std::collections::HashMap::new();
        for (i, d) in devices.iter().enumerate() {
            let name = d.name.trim();
            if name.is_empty() {
                continue;
            }
            if let Some(&first) = name_first.get(name) {
                push_error(
                    &mut issues,
                    &mut seen,
                    "device_dup_name",
                    format!("devices[{i}].name"),
                    format!(
                        "设备名「{name}」与 devices[{first}] 重复；设备名参与点位 ID 生成，重名会让整批展开失败并回退 0 点位"
                    ),
                );
            } else {
                name_first.insert(name, i);
            }
        }

        // 设备 ID 重复：删除按 ID 全量匹配，同 ID 的另一台设备会被连带删除。
        let mut id_first: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for (i, d) in devices.iter().enumerate() {
            let id = d.id.trim();
            if id.is_empty() {
                continue;
            }
            if let Some(&first) = id_first.get(id) {
                push_error(
                    &mut issues,
                    &mut seen,
                    "device_dup_id",
                    format!("devices[{i}].id"),
                    format!(
                        "设备 ID「{id}」与 devices[{first}] 重复；删除其中一台会连带删除其余同 ID 设备及其点位"
                    ),
                );
            } else {
                id_first.insert(id, i);
            }
        }

        // 模板存在性：模板名拼错时展开阶段失败并回退 0 点位，界面上却一切正常。
        if !template_names.is_empty() {
            for (i, d) in devices.iter().enumerate() {
                let tpl = d.template.trim();
                if tpl.is_empty() {
                    continue;
                }
                if !template_names.iter().any(|t| t.trim() == tpl) {
                    push_error(
                        &mut issues,
                        &mut seen,
                        "tpl_missing",
                        format!("devices[{i}].template"),
                        format!(
                            "设备 {} 引用的模板「{tpl}」在模板库中不存在，展开后将采不到任何点位",
                            d.name
                        ),
                    );
                }
            }
        }

        // 点位寻址重复（手工点位；模板展开点位在 validate_report_with_expanded 补查）。
        for hit in point_dup_hits(&self.points) {
            push_error(&mut issues, &mut seen, hit.code, hit.field, hit.message);
        }

        // 引用存在性：悬空引用会让采集器启动期静默跳过该点。
        let bus_names: std::collections::HashSet<&str> =
            self.buses.iter().map(|b| b.port_name.trim()).collect();
        let device_ids: std::collections::HashSet<&str> = devices
            .iter()
            .map(|d| d.id.as_str())
            .filter(|id| !id.is_empty())
            .collect();
        for p in &self.points {
            if let Some(dev) = p.device_id.as_deref().filter(|s| !s.is_empty()) {
                if !device_ids.contains(dev) {
                    push_error(
                        &mut issues,
                        &mut seen,
                        "point_device_missing",
                        format!("points[{}].device_id", p.id),
                        format!("引用的设备 {dev} 不存在"),
                    );
                }
            }
            if !bus_names.contains(p.bus.trim()) {
                push_error(
                    &mut issues,
                    &mut seen,
                    "point_bus_missing",
                    format!("points[{}].bus", p.id),
                    format!("引用的总线 {} 不存在", p.bus),
                );
            }
        }
        for (i, d) in devices.iter().enumerate() {
            if !bus_names.contains(d.bus.trim()) {
                push_error(
                    &mut issues,
                    &mut seen,
                    "device_bus_missing",
                    format!("devices[{i}].bus"),
                    format!("设备 {} 引用的总线 {} 不存在", d.name, d.bus),
                );
            }
        }

        // ---- 建议性警告（不阻断保存）----

        // 设备协议与总线协议不一致（大小写不敏感：用户可能输入 Modbus/MODBUS）。
        let bus_proto: std::collections::HashMap<&str, &str> = self
            .buses
            .iter()
            .map(|b| (b.port_name.trim(), b.protocol.as_str()))
            .collect();
        for (i, d) in devices.iter().enumerate() {
            if let Some(bp) = bus_proto.get(d.bus.trim()) {
                if !bp.is_empty() && !d.protocol.is_empty() && !bp.eq_ignore_ascii_case(&d.protocol)
                {
                    push_level(
                        &mut issues,
                        "warning",
                        "device_protocol_mismatch",
                        format!("devices[{i}].protocol"),
                        format!(
                            "设备 {} 协议({})与总线 {} 协议({})不一致",
                            d.name, d.protocol, d.bus, bp
                        ),
                    );
                }
            }
        }

        // 手工点位协议与总线协议不一致（设备协议不一致已在上方告警）。
        for p in &self.points {
            if let Some(bp) = bus_proto.get(p.bus.trim()) {
                if !bp.is_empty() && !p.protocol.is_empty() && !bp.eq_ignore_ascii_case(&p.protocol)
                {
                    push_level(
                        &mut issues,
                        "warning",
                        "point_protocol_mismatch",
                        format!("points[{}].protocol", p.id),
                        format!(
                            "点位 {} 协议({})与总线 {} 协议({})不一致，可能按错误协议采集",
                            p.id, p.protocol, p.bus, bp
                        ),
                    );
                }
            }
        }

        // CT/PT 变比与单位不匹配：配了也不会生效。
        //
        // 变比生效范围由单位决定（电压只吃 PT、电流只吃 CT、功率/电量两者都吃、
        // 功率因数都不吃），与解码侧共用 `point::ratio_scope`。错配不报错，
        // 只会让现场「填了变比但读数没放大」，属最典型的静默失效。
        push_ratio_and_unit_warnings(&self.points, &mut issues);

        // 遥测采样率推荐范围（0.0~1.0）。
        if let Some(t) = &self.telemetry {
            if t.enabled && !(0.0..=1.0).contains(&t.sample_ratio) {
                push_level(
                    &mut issues,
                    "warning",
                    "telemetry_sample_ratio",
                    "telemetry.sample_ratio".to_string(),
                    format!("遥测采样率 {} 超出 0.0~1.0 推荐范围", t.sample_ratio),
                );
            }
        }

        // 总线无设备：配了一条总线却没有任何设备，通常意味着接入只做了一半。
        // 历史「总线直挂点位」配置没有设备但能正常采集，不能误报为空总线。
        let bus_dev_names: std::collections::HashSet<&str> =
            devices.iter().map(|d| d.bus.trim()).collect();
        let bus_point_names: std::collections::HashSet<&str> =
            self.points.iter().map(|p| p.bus.trim()).collect();
        for (i, b) in self.buses.iter().enumerate() {
            let port = b.port_name.trim();
            if !bus_dev_names.contains(port) && !bus_point_names.contains(port) {
                push_level(
                    &mut issues,
                    "warning",
                    "bus_empty",
                    format!("buses[{i}].port_name"),
                    format!("总线 {} 未配置任何设备", b.port_name),
                );
            }
        }

        // 空设备：设备既没有显式点位也没有模板。模板设备的点位来自模板展开、
        // 不在 `points` 里，不能按显式点位为空就误报。
        let point_dev_ids: std::collections::HashSet<&str> = self
            .points
            .iter()
            .filter_map(|p| p.device_id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        for (i, d) in devices.iter().enumerate() {
            let id = d.id.trim();
            if id.is_empty() {
                continue;
            }
            if d.template.trim().is_empty() && !point_dev_ids.contains(id) {
                push_level(
                    &mut issues,
                    "warning",
                    "device_empty",
                    format!("devices[{i}].id"),
                    format!("设备 {} 未配置任何点位", d.name),
                );
            }
        }

        // 点位未绑定设备：历史「总线直挂点位」配置仍被运行时接受（采集与北向都正常），
        // 但 Web 端点位管理按设备分组展示，这些点位不会出现在管理页。给 warning 而不是
        // error，既保留兼容，又避免运维在总览看到有点位、管理页却是 0 时误判为丢点。
        let unbound_points: Vec<&str> = self
            .points
            .iter()
            .filter(|p| p.device_id.as_deref().is_none_or(|s| s.trim().is_empty()))
            .map(|p| p.id.as_str())
            .collect();
        if !unbound_points.is_empty() {
            let sample: Vec<&str> = unbound_points.iter().take(5).copied().collect();
            let ellipsis = if unbound_points.len() > sample.len() {
                "…"
            } else {
                ""
            };
            push_level(
                &mut issues,
                "warning",
                "point_no_device",
                "points".to_string(),
                format!(
                    "{} 个点位未绑定设备（{}{}）：运行时可正常采集，但 Web 端点位管理按设备分组，这些点位不会出现在管理页；建议改用设备模板建站",
                    unbound_points.len(),
                    sample.join("、"),
                    ellipsis
                ),
            );
        }

        // 总线超时超过 1000ms：慢总线会把整轮轮询拖长，最终表现为数据滞后。
        for (i, b) in self.buses.iter().enumerate() {
            if b.timeout_ms > 1000 {
                push_level(
                    &mut issues,
                    "warning",
                    "bus_timeout",
                    format!("buses[{i}].timeout_ms"),
                    format!(
                        "总线 {} 超时 {}ms 超过建议值 1000ms",
                        b.port_name, b.timeout_ms
                    ),
                );
            }
        }

        // ---- 提示（不阻断保存，仅影响体检评分）----

        // 完整性：原体检只校验「已有条目之间的合理性」，空配置也能拿满分；
        // 这里把关键环节缺失计入，让半空配置同样掉分。
        if self.buses.is_empty() {
            push_level(
                &mut issues,
                "info",
                "cfg_no_bus",
                String::new(),
                "尚未配置任何总线，网关不会采集任何数据".to_string(),
            );
        }
        if devices.is_empty() {
            push_level(
                &mut issues,
                "info",
                "cfg_no_device",
                String::new(),
                "尚未添加任何设备，总线上不会产生任何轮询".to_string(),
            );
        }
        if !devices.is_empty() && self.points.is_empty() {
            push_level(
                &mut issues,
                "info",
                "cfg_no_point",
                String::new(),
                "设备已配置但没有显式点位，若未通过模板展开则不会采集任何数据".to_string(),
            );
        }

        // 性能建议：同一总线上设备过多时轮询会互相排队。
        let mut bus_dev_count: std::collections::HashMap<&str, usize> =
            std::collections::HashMap::new();
        for d in devices {
            let bus = d.bus.trim();
            if !bus.is_empty() {
                *bus_dev_count.entry(bus).or_insert(0) += 1;
            }
        }
        for (i, b) in self.buses.iter().enumerate() {
            if let Some(&count) = bus_dev_count.get(b.port_name.trim()) {
                if count >= 4 {
                    push_level(
                        &mut issues,
                        "info",
                        "bus_busy",
                        format!("buses[{i}].port_name"),
                        format!(
                            "{} 总线上挂了 {} 台设备，建议采集周期错开",
                            b.port_name, count
                        ),
                    );
                }
            }
        }

        issues
    }

    /// 在 [`Self::validate_report_with`] 基础上补「模板展开后点位」的跨源校验。
    ///
    /// `validate_report_with` 只看 `cfg.points` 与模板名清单，看不到展开口径；
    /// 而保存路径（`config_apply`）会用 `validate_expanded_points` 拒绝跨源撞名、
    /// 模板周期 >= 北向上报周期、snapshot 聚合窗口 < 上报周期。报告不补这一步会
    /// 出现「体检满分、保存被拒」。`expanded` 由调用方基于模板库展开 devices 得到
    ///（空表示无设备或模板库不可用，此时跳过）。
    pub fn validate_report_with_expanded(
        &self,
        template_names: &[String],
        expanded: &[crate::config::PointConfig],
    ) -> Vec<ConfigValidationIssue> {
        let mut issues = self.validate_report_with(template_names);
        let mut all = self.points.clone();
        all.extend_from_slice(expanded);
        if !expanded.is_empty() {
            let mut seen: std::collections::HashSet<String> = issues
                .iter()
                .map(|i| i.field.clone())
                .filter(|f| !f.is_empty())
                .collect();
            for e in crate::config::validate_expanded_points(
                &all,
                self.points.len(),
                &self.mqtt,
                &self.buses,
            ) {
                push_error(
                    &mut issues,
                    &mut seen,
                    "expanded_point_invalid",
                    field_path_of(&e),
                    e,
                );
            }
        }
        // 模板展开点位的重复寻址：与手工点位同口径（Modbus 等效从站/读功能码/寄存器、
        // 表计归一化 DI、其它协议地址），并覆盖手工↔展开跨源重复。仅手工↔手动的重复
        // 已在上方 validate_report_with 里报过，这里跳过避免重复。
        if !expanded.is_empty() {
            let manual_count = self.points.len();
            let mut seen: std::collections::HashSet<String> = issues
                .iter()
                .map(|i| i.field.clone())
                .filter(|f| !f.is_empty())
                .collect();
            for hit in point_dup_hits(&all) {
                if hit.first < manual_count && hit.dup < manual_count {
                    continue;
                }
                push_error(&mut issues, &mut seen, hit.code, hit.field, hit.message);
            }
        }
        // 模板展开点位的变比适用范围与单位推荐清单告警（手工点位已在上方覆盖）。
        if !expanded.is_empty() {
            push_ratio_and_unit_warnings(expanded, &mut issues);
        }
        // 虚拟点位与模板展开点位撞名（手工点位撞名已在 validate_all 里报过）。
        if let Some(vps) = &self.virtual_points {
            if !expanded.is_empty() {
                let mut seen: std::collections::HashSet<String> = issues
                    .iter()
                    .map(|i| i.field.clone())
                    .filter(|f| !f.is_empty())
                    .collect();
                for e in crate::config::validate_virtual_point_id_collisions(vps, expanded) {
                    push_error(
                        &mut issues,
                        &mut seen,
                        "virtual_point_id_dup",
                        field_path_of(&e),
                        e,
                    );
                }
            }
        }
        self.alarm_reference_issues(&all, &mut issues);
        issues
    }

    /// 报警规则 `dev` / `pt` 引用存在性：改名/删点后规则仍保留且界面显示启用，
    /// 但引擎编译后 `point_ids` 为空、永远不会触发——只给 warning 不阻断历史配置。
    fn alarm_reference_issues(
        &self,
        all_points: &[crate::config::PointConfig],
        issues: &mut Vec<ConfigValidationIssue>,
    ) {
        let devices = self.devices.as_deref().unwrap_or(&[]);
        for (i, r) in self.alarm_rules.iter().enumerate() {
            if r.dev.trim().is_empty() {
                continue;
            }
            let dev = r.dev.trim();
            let mut device_ids: Vec<&str> = vec![dev];
            let mut dev_found = false;
            for d in devices {
                if d.id == dev || d.name == dev {
                    dev_found = true;
                    if !d.id.is_empty() {
                        device_ids.push(d.id.as_str());
                    }
                    if !d.name.is_empty() {
                        device_ids.push(d.name.as_str());
                    }
                }
            }
            let is_unbound = dev.starts_with("__unbound__");
            if r.cond.trim() == "offline" {
                if !dev_found && !is_unbound {
                    push_level(
                        issues,
                        "warning",
                        "alarm_rule_device_missing",
                        format!("alarm_rules[{i}].dev"),
                        format!(
                            "报警规则「{}」引用的设备 {} 不存在或已改名，离线规则不会触发",
                            r.name, dev
                        ),
                    );
                }
                continue;
            }
            if r.pt.trim().is_empty() {
                continue;
            }
            let pt = r.pt.trim();
            let matched = all_points.iter().any(|p| {
                if p.name.as_deref() != Some(pt) {
                    return false;
                }
                let by_device = p.device_id.as_deref() == Some(dev)
                    || p.device_id
                        .as_deref()
                        .is_some_and(|id| device_ids.contains(&id));
                let by_unbound = p.device_id.as_deref().map(str::is_empty).unwrap_or(true)
                    && dev
                        .strip_prefix("__unbound__")
                        .is_some_and(|bus| p.bus == bus);
                by_device || by_unbound
            });
            if !matched {
                let message = if !dev_found && !is_unbound {
                    format!(
                        "报警规则「{}」引用的设备 {} 不存在或已改名，规则不会触发",
                        r.name, dev
                    )
                } else {
                    format!(
                        "报警规则「{}」引用的测点 {}（设备 {}）不存在或已改名（模板展开点位已计入），规则不会触发",
                        r.name, pt, dev
                    )
                };
                push_level(
                    issues,
                    "warning",
                    "alarm_ref_missing",
                    format!("alarm_rules[{i}].pt"),
                    message,
                );
            }
        }
    }
}

#[cfg(test)]
mod report_tests;
