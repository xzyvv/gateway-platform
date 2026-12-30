//! 设备模板管理（§3.5 + §3.6）
//!
//! 模板唯一源在**仓库根** `templates/builtin/*.json` 与 `templates/custom/*.json`
//! （运行时再按 `GATEWAY_TEMPLATE_BUILTIN` / `/etc/gateway/templates` 等路径查找，
//! 见 `shared::paths`）。启动时加载所有模板，将 DeviceConfig 展开为等效的 PointConfig 列表。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use validator::Validate;

use super::point::{allowed_function_codes, parse_data_type};
use super::{
    uses_numeric_decode, validate_byte_order, validate_protocol, validate_ratio, DeviceConfig,
    PointConfig, ReportPolicy,
};
use crate::engine::error::{GatewayError, GatewayResult};

/// 设备模板（§3.6）
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, Validate)]
pub struct DeviceTemplate {
    /// 模板版本号（F-7：用于兼容升级和迁移）
    #[serde(default = "default_template_version")]
    pub version: u32,
    /// 模板名
    #[validate(length(min = 1, message = "template name cannot be empty"))]
    pub name: String,
    /// 品牌/厂商
    ///
    /// F-01：前端 4 个模板保存入口历史上都不提交该字段，缺省即整份反序列化失败。
    /// 加 `serde(default)` 后缺省为空串（向后兼容存量模板），语义上视为"未标注厂商"。
    #[serde(default)]
    pub vendor: String,
    /// 型号
    ///
    /// F-01：同 `vendor`，缺省为空串而非拒绝保存。
    #[serde(default)]
    pub model: String,
    /// 模板说明（备注）
    ///
    /// 模板是随文件分发的 JSON，说明写在这里能跟着文件走：适配的固件版本、
    /// 接线要求、变比是否需要现场调整等。纯文档字段，不参与采集与校验；
    /// `serde(default)` 保证存量模板文件照常加载（读出来是 `None`）。
    #[serde(default)]
    pub description: Option<String>,
    /// 协议
    #[validate(custom(function = "validate_protocol"))]
    pub protocol: String,
    /// 默认采集周期（秒）
    #[validate(range(min = 1, message = "default_interval must be >= 1"))]
    pub default_interval: u64,
    /// 默认字节序
    ///
    /// 不挂字段级校验：只对数值解码族有意义，字段级拿不到 `protocol` 会把
    /// iec104/s7comm/opcua 模板的历史遗留值误判为非法。校验见 [`validate_template`]。
    #[serde(default)]
    pub default_byte_order: Option<String>,
    /// 模板建议计量类型（电表 / 水表 / 热量表 / 气表 / 其它）。
    ///
    /// 仅「电表」会把模板级 PT / CT 变比作为默认值应用到展开点位，
    /// 与前端「非电表不乘变比」口径一致；缺省视为不指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meter_type: Option<String>,
    /// 模板级建议 PT 变比（None = 不启用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pt_ratio: Option<f64>,
    /// 模板级建议 CT 变比（None = 不启用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ct_ratio: Option<f64>,
    /// 模板点位列表（嵌套校验：每个点位的 name 非空）
    #[validate(nested)]
    pub points: Vec<PointTemplate>,
}

/// 单个模板允许的点位上限（Bug 114）。
///
/// 防止恶意/误操作模板含数万个点位撑爆前端渲染与调度循环内存；前端 onSave
/// 也有同样限制，但直接调 API 或手改模板文件必须由核心层兜底。
pub const MAX_TEMPLATE_POINTS: usize = 500;

/// 历史内置空模板名称到协议的映射。
///
/// 直配点位模式已改为 `device.template` 为空，不再依赖 `templates/builtin/empty_*.json`；
/// 这里保留名称识别，保证升级前已引用这些名称的存量设备仍按「空点位直配」展开。
pub fn legacy_empty_template_protocol(name: &str) -> Option<&'static str> {
    const LEGACY: [(&str, &str); 9] = [
        ("空模板_Modbus", "modbus"),
        ("空模板_DLT645", "dlt645"),
        ("空模板_CJT188", "cjt188"),
        ("空模板_IEC101", "iec101"),
        ("空模板_IEC104", "iec104"),
        ("空模板_BACNET", "bacnet"),
        ("空模板_S7COMM", "s7comm"),
        ("空模板_MC", "mc"),
        ("空模板_OPCUA", "opcua"),
    ];
    let trimmed = name.trim();
    LEGACY
        .iter()
        .find(|(legacy, _)| legacy.eq_ignore_ascii_case(trimmed))
        .map(|(_, proto)| *proto)
}

/// 是否为历史内置空模板名称（兼容存量配置用）。
pub fn is_legacy_empty_template_name(name: &str) -> bool {
    legacy_empty_template_protocol(name).is_some()
}

/// 模板点位
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, Validate)]
pub struct PointTemplate {
    /// 参数名
    #[validate(length(min = 1, message = "point name cannot be empty"))]
    pub name: String,
    /// 点位说明 / 备注（落盘并随模板展开写入 PointConfig.description）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// 单位
    #[serde(default)]
    pub unit: String,
    /// 数据类型
    #[serde(default)]
    pub data_type: Option<String>,
    /// Modbus 默认寄存器地址 / IEC101/104 信息对象地址 (IOA)
    #[serde(default)]
    pub default_address: Option<u16>,
    /// 原生协议（BACnet/IP、S7、MC、OPC UA）点位地址原文
    ///
    /// IEC101/104 的 IOA 仍存放在 `default_address`（数值），这里只承载无法用
    /// u16 表示的协议地址（如 `analog-input:1`、`DB1.DBD0`、`D100`、`ns=2;s=Temperature`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    /// DLT645/CJT188 数据标识
    #[serde(default)]
    pub data_id: Option<String>,
    /// Modbus 功能码
    #[serde(default)]
    pub function_code: Option<u8>,
    /// 寄存器数
    #[serde(default)]
    pub register_count: Option<u16>,
    /// 默认倍率
    #[serde(default = "default_scale")]
    pub scale: f64,
    /// 默认偏移
    #[serde(default)]
    pub offset: f64,
    /// CT 变比（模板级默认值，展开后可被设备侧覆盖；None=不启用）
    ///
    /// 与 `PointConfig::ct_ratio` 同义：一次侧 = 二次侧 × 变比，
    /// 仅电流/功率/电量类单位生效。模板里通常留空，由现场按铭牌填写。
    #[serde(default)]
    pub ct_ratio: Option<f64>,
    /// PT 变比（模板级默认值，None=不启用，仅电压/功率/电量类单位生效）
    #[serde(default)]
    pub pt_ratio: Option<f64>,
    /// 公式
    #[serde(default)]
    pub formula: Option<String>,
    /// 上报策略（None = 展开点位继承全局默认 `reporting.default_policy`）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_policy: Option<ReportPolicy>,
    /// Modbus 北向寄存器地址（显式指定，None=自动分配）
    #[serde(default)]
    pub modbus_register: Option<u16>,
}

fn default_scale() -> f64 {
    1.0
}

/// F-7: 模板默认版本号
fn default_template_version() -> u32 {
    1
}

use crate::config::modbus_display_address;

/// 把历史模板里的数据类型别名（`uint16` / `float` / `double` …）统一成规范名。
///
/// 只处理统一数值解码族（modbus / mc / dlt645 / cjt188）：`parse_data_type`
/// 本来就接受这些别名，采集结果不受影响，统一是为了让模板列表/表单与新下拉一致
/// （否则下拉里没有该值，用户以为配错了）。
/// IEC104 的 `float` / `single` / `normalized`、S7 的 `word` / `real` 是该协议自己的
/// 语义，不能改名。
///
/// 存量模板字段兜底（仅磁盘加载路径；保存路径仍严格拒绝）。
///
/// 与 `config::loader::sanitize_legacy_ratios` 同一政策：历史模板里的 0 / 负变比、
/// 聚合窗口 0 会让 `validate_template` 拒绝 → 模板被跳过 → 引用它的设备展开失败
/// → 整机起不来。加载时降级并留痕（运维可从日志定位后手工修正），新输入仍 fail-fast。
fn sanitize_legacy_template(t: &mut DeviceTemplate) {
    let tname = t.name.clone();
    // 模板级 byte_order 兜底：非法值会让 validate_template 拒绝整份模板。
    if uses_numeric_decode(&t.protocol) {
        let invalid_bo = t
            .default_byte_order
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|bo| validate_byte_order(bo).is_err());
        if invalid_bo {
            tracing::warn!(
                "template '{}' default_byte_order={:?} 非法，已按「未配置字节序」加载（默认 ABCD）；请手工修正",
                tname,
                t.default_byte_order
            );
            t.default_byte_order = None;
        }
    }
    for (label, slot) in [("ct_ratio", &mut t.ct_ratio), ("pt_ratio", &mut t.pt_ratio)] {
        if let Some(v) = *slot {
            if !v.is_finite() || v <= 0.0 {
                tracing::warn!(
                    "template '{}' {}={} 非法（变比必须 > 0），已按「未配置变比」加载；请留空或填写正确变比",
                    tname,
                    label,
                    v
                );
                *slot = None;
            }
        }
    }
    for pt in t.points.iter_mut() {
        for (label, slot) in [
            ("ct_ratio", &mut pt.ct_ratio),
            ("pt_ratio", &mut pt.pt_ratio),
        ] {
            if let Some(v) = *slot {
                if !v.is_finite() || v <= 0.0 {
                    tracing::warn!(
                        "template '{}' point '{}' {}={} 非法（变比必须 > 0），已按「未配置变比」加载；请留空或填写正确变比",
                        tname,
                        pt.name,
                        label,
                        v
                    );
                    *slot = None;
                }
            }
        }
        if let Some(policy) = pt.report_policy.as_mut() {
            let label = format!("template '{}' point '{}' report_policy", tname, pt.name);
            let errs = policy.semantic_errors(&label);
            if !errs.is_empty() {
                for msg in &errs {
                    tracing::warn!("{}；已按 full_detail 加载；请手工修正上报策略", msg);
                }
                *policy = ReportPolicy::full_detail();
            }
        }
        // 存量模板 data_type 非法：旧运行期按未知类型回退 U16，这里清空等价语义。
        if uses_numeric_decode(&t.protocol) {
            let invalid_dt = pt
                .data_type
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|dt| !super::point::is_valid_point_data_type(&t.protocol, dt));
            if invalid_dt {
                tracing::warn!(
                    "template '{}' point '{}' data_type={:?} 非法，已按「未配置数据类型」（默认 U16）加载；请手工修正",
                    tname,
                    pt.name,
                    pt.data_type
                );
                pt.data_type = None;
            }
        }
        // 存量模板 function_code 对协议非法：清空回默认功能码。
        if let Some(fc) = pt.function_code {
            if let Some(allowed) = allowed_function_codes(&t.protocol) {
                if !allowed.contains(&fc) {
                    tracing::warn!(
                        "template '{}' point '{}' function_code={} 对协议 {} 非法（允许 {:?}），已按「未配置」加载；请手工修正",
                        tname,
                        pt.name,
                        fc,
                        t.protocol,
                        allowed
                    );
                    pt.function_code = None;
                }
            }
        }
        // 存量模板 register_count 越界：清空由数据类型自动推断寄存器数。
        if t.protocol.eq_ignore_ascii_case("modbus") {
            if let Some(count) = pt.register_count {
                if count == 0 || count > 125 {
                    tracing::warn!(
                        "template '{}' point '{}' register_count={} 超出 Modbus 范围 [1, 125]，已按「自动推断」加载；请手工修正",
                        tname,
                        pt.name,
                        count
                    );
                    pt.register_count = None;
                }
            }
        }
        // 存量模板 scale=0 会让 validate_template 拒绝 → 模板被跳过 → 引用它的设备展开失败。
        // 与变比/聚合窗口同策略：加载时归一为 1.0 并留痕，新输入仍 fail-fast。
        if !pt.scale.is_finite() || pt.scale == 0.0 {
            tracing::warn!(
                "template '{}' point '{}' scale={} 非法（换算系数不能为 0），已按 1.0 加载；请手工修正",
                tname,
                pt.name,
                pt.scale
            );
            pt.scale = 1.0;
        }
        // 存量模板里若有语法非法的 formula：旧运行期会静默回退 scale*raw+offset，
        // 这里清空公式（语义完全一致）并留痕，避免升级后模板校验失败导致起不来。
        let invalid_formula = pt
            .formula
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|f| crate::engine::formula::validate_formula_syntax(f).is_err());
        if invalid_formula {
            tracing::warn!(
                "template '{}' point '{}' formula 语法非法，已按「未配置公式」加载（回退 scale*raw+offset）；请手工修正",
                tname,
                pt.name
            );
            pt.formula = None;
        }
    }
    // 存量 Modbus 模板缺失 default_address（历史上曾被 data_id 误放行）：
    // 展开后 address_num 为空必被 validate_expanded_points 拒绝，导致升级后
    // 引用它的设备展开失败、整机起不来。丢弃这些无法寻址的点位并留痕。
    if t.protocol.eq_ignore_ascii_case("modbus") {
        let bad: Vec<String> = t
            .points
            .iter()
            .filter(|p| p.default_address.is_none())
            .map(|p| p.name.clone())
            .collect();
        if !bad.is_empty() {
            tracing::warn!(
                "template '{}' 存在缺少 default_address 的 Modbus 点位 {:?}，已丢弃这些点位加载；请手工补全默认寄存器地址",
                tname,
                bad
            );
            t.points.retain(|p| p.default_address.is_some());
        }
    }
    // 存量表计模板点位 DI 缺失或格式非法：新校验会让整份模板被跳过、引用它的
    // 设备展开失败导致整机起不来；按 Modbus 坏点位同策略丢弃并留痕。
    if matches!(
        t.protocol.to_ascii_lowercase().as_str(),
        "dlt645" | "cjt188"
    ) {
        let is_valid_di = |p: &PointTemplate| -> bool {
            let raw = p.data_id.as_deref().unwrap_or("");
            crate::config::normalize_meter_data_id(Some(raw)).is_some()
                && crate::config::meter_data_id_format_error(&t.protocol, raw, None).is_none()
        };
        let bad: Vec<String> = t
            .points
            .iter()
            .filter(|p| !is_valid_di(p))
            .map(|p| p.name.clone())
            .collect();
        if !bad.is_empty() {
            tracing::warn!(
                "template '{}' 存在 data_id 缺失或格式非法的表计点位 {:?}，已丢弃这些点位加载；请手工补全数据标识 DI",
                tname,
                bad
            );
            t.points.retain(is_valid_di);
        }
    }
}

/// 返回被改写的点位数（0 表示无需迁移）。
fn normalize_data_types(t: &mut DeviceTemplate) -> usize {
    if !uses_numeric_decode(&t.protocol) {
        return 0;
    }
    let mut changed = 0;
    for p in &mut t.points {
        let Some(raw) = p.data_type.as_deref() else {
            continue;
        };
        let Some(canonical) = parse_data_type(raw).map(|dt| dt.canonical_name()) else {
            continue;
        };
        if raw != canonical {
            p.data_type = Some(canonical.to_string());
            changed += 1;
        }
    }
    changed
}

/// 模板管理器
pub struct TemplateManager {
    templates: Mutex<HashMap<String, DeviceTemplate>>,
    /// 从内置模板目录加载的模板名（用于区分内置模板；删除内置模板会写入持久化墓碑）。
    builtin_names: Mutex<HashSet<String>>,
    /// 已被用户删除的内置模板名（持久化在 custom 目录下，重启后继续跳过加载）。
    deleted_names: Mutex<HashSet<String>>,
    builtin_dir: PathBuf,
    custom_dir: PathBuf,
    /// 串行化模板文件写/删操作，保证「磁盘状态 ↔ 内存缓存 / 墓碑」一致，
    /// 并避免并发写同一模板时旧 fs::write 产生截断/交错内容。
    io_lock: Mutex<()>,
}

impl TemplateManager {
    /// 创建模板管理器并加载内置+自定义模板
    ///
    /// S1 修复：原实现 `let _ = mgr.load_all()` 会把加载失败完全吞掉，模板目录
    /// 解析错（cwd 相对路径）时表现为「模板全丢但一切正常」，直到设备展开阶段
    /// 才静默回退成 0 点位。现改为：加载失败落 `error!`，并无论如何都打印
    /// 实际使用的目录与加载到的模板数，便于现场一眼定位。
    pub fn new(builtin_dir: &str, custom_dir: &str) -> Self {
        let mgr = Self {
            templates: Mutex::new(HashMap::new()),
            builtin_names: Mutex::new(HashSet::new()),
            deleted_names: Mutex::new(HashSet::new()),
            builtin_dir: PathBuf::from(builtin_dir),
            custom_dir: PathBuf::from(custom_dir),
            io_lock: Mutex::new(()),
        };
        if let Err(e) = mgr.load_all() {
            tracing::error!(
                builtin = %mgr.builtin_dir.display(),
                custom = %mgr.custom_dir.display(),
                "load templates failed: {}",
                e
            );
        }
        let count = mgr.templates.lock().len();
        let names: Vec<String> = mgr.templates.lock().keys().cloned().collect();
        if count == 0 {
            // 0 个模板几乎必然意味着目录解析错误（cwd 相对路径 / 环境变量未设），
            // 用 error 级别提示，避免运维把它当成「还没建模板」的正常状态。
            tracing::error!(
                builtin = %mgr.builtin_dir.display(),
                custom = %mgr.custom_dir.display(),
                "no device template loaded — 请检查上述目录是否存在，或用 \
                 GATEWAY_TEMPLATE_BUILTIN / GATEWAY_TEMPLATE_CUSTOM 指定绝对路径"
            );
        } else {
            tracing::info!(
                builtin = %mgr.builtin_dir.display(),
                custom = %mgr.custom_dir.display(),
                count,
                "loaded {} device template(s): [{}]",
                count,
                names.join(", ")
            );
        }
        mgr
    }

    /// 加载所有模板
    fn load_all(&self) -> GatewayResult<()> {
        /* 先读删除墓碑：用户删除过的内置模板在重启后不再恢复 */
        *self.deleted_names.lock() = self.read_deleted_names();
        self.load_dir(&self.builtin_dir.clone(), true)?;
        self.load_dir(&self.custom_dir.clone(), false)?;
        Ok(())
    }

    /// 删除墓碑文件路径：放在 custom 目录下，但不以 `.json` 结尾，避免被模板加载器误当成模板。
    fn deleted_store_path(&self) -> PathBuf {
        self.custom_dir.join(".deleted_templates")
    }

    fn read_deleted_names(&self) -> HashSet<String> {
        let Ok(raw) = fs::read_to_string(self.deleted_store_path()) else {
            return HashSet::new();
        };
        serde_json::from_str::<Vec<String>>(raw.trim())
            .map(|list| list.into_iter().filter(|s| !s.trim().is_empty()).collect())
            .unwrap_or_default()
    }

    fn persist_deleted_names(&self) -> GatewayResult<()> {
        fs::create_dir_all(&self.custom_dir).map_err(|e| {
            GatewayError::Io(format!(
                "create template dir {:?} failed: {}",
                self.custom_dir, e
            ))
        })?;
        let mut names: Vec<String> = self.deleted_names.lock().iter().cloned().collect();
        names.sort();
        let json = serde_json::to_string_pretty(&names).map_err(|e| {
            GatewayError::Config(format!("serialize deleted templates failed: {}", e))
        })?;
        // 原子写：避免写到一半断电/崩溃留下截断 JSON，导致墓碑丢失、已删内置模板重启复活。
        super::loader::atomic_write(&self.deleted_store_path(), json.as_bytes())
    }

    fn load_dir(&self, dir: &Path, is_builtin: bool) -> GatewayResult<()> {
        if !dir.exists() {
            // S1：目录不存在此前静默跳过，是「模板全丢却毫无提示」的根源之一。
            tracing::debug!(dir = %dir.display(), "template dir not found, skipped");
            return Ok(());
        }
        // 按文件名排序后再加载：同一模板名出现在多个文件时，覆盖顺序确定（后者按排序覆盖），
        // 不随文件系统 read_dir 返回顺序漂移。
        let mut entries: Vec<std::fs::DirEntry> = fs::read_dir(dir)
            .map_err(|e| GatewayError::Io(format!("read dir failed: {}", e)))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| GatewayError::Io(format!("read entry failed: {}", e)))?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json") {
                match self.load_template(&path) {
                    Ok(t) => {
                        /* 内置目录中被用户删除的模板：跳过加载（自定义同名模板仍可覆盖加载） */
                        if is_builtin && self.deleted_names.lock().contains(&t.name) {
                            continue;
                        }
                        if is_builtin {
                            self.builtin_names.lock().insert(t.name.clone());
                        } else {
                            // 同名自定义模板覆盖内置模板后不再算内置：删除它时只删
                            // 自定义文件，不得给内置模板写删除墓碑（否则重启后内置版
                            // 本也被永久隐藏）。
                            self.builtin_names.lock().remove(&t.name);
                        }
                        self.templates.lock().insert(t.name.clone(), t);
                    }
                    Err(e) => {
                        tracing::warn!("load template {:?} failed: {}", path, e);
                    }
                }
            }
        }
        Ok(())
    }

    fn load_template(&self, path: &Path) -> GatewayResult<DeviceTemplate> {
        let content = fs::read_to_string(path)
            .map_err(|e| GatewayError::Io(format!("read template failed: {}", e)))?;
        // 容忍 UTF-8 BOM：现场常用 Windows 记事本编辑模板，保存后带 BOM（EF BB BF），
        // serde_json 会在 line 1 column 1 报 "expected value"——对运维毫无指引性。
        let content = content.strip_prefix('\u{feff}').unwrap_or(&content);
        let mut value: serde_json::Value = serde_json::from_str(content)
            .map_err(|e| GatewayError::Config(format!("parse template failed: {}", e)))?;
        super::legacy_reporting::migrate_template_value(&mut value);
        let mut t: DeviceTemplate = serde_json::from_value(value)
            .map_err(|e| GatewayError::Config(format!("parse template failed: {}", e)))?;
        // 历史模板里的 uint16 / float / double 等别名统一成规范名（仅 Modbus）
        let normalized = normalize_data_types(&mut t);
        if normalized > 0 {
            tracing::info!(
                template = %t.name,
                points = normalized,
                "历史数据类型写法已按规范名加载（如 float→f32），保存该模板后落盘生效"
            );
        }
        sanitize_legacy_template(&mut t);
        validate_template(&t)?;
        Ok(t)
    }

    /// F-7/F-8: 模板验证——字段校验 + 重复点名检测 + 版本兼容
    // Bug 114: validate 包含点位上限检查（默认 500）——防止恶意模板含
    // 数万个点位撑爆前端渲染 + 调度循环内存。前端也在 onSave 中限制。
    pub fn validate(&self, t: &DeviceTemplate) -> GatewayResult<()> {
        validate_template(t)
    }

    /// 是否为内置模板
    pub fn is_builtin(&self, name: &str) -> bool {
        self.builtin_names.lock().contains(name)
    }

    /// 获取模板
    pub fn get(&self, name: &str) -> Option<DeviceTemplate> {
        self.templates.lock().get(name).cloned()
    }

    /// 删除模板（同时删除磁盘文件 / 内存缓存；内置模板写入持久化删除墓碑，重启后不再恢复）。
    ///
    /// 内置目录可能只读、也不归用户直接编辑，因此删除内置模板时不改内置文件，而是把模板名
    /// 记入 custom 目录下的删除墓碑文件；加载时跳过墓碑里的内置模板，保证删除跨刷新 / 重启生效。
    pub fn delete(&self, name: &str) -> GatewayResult<()> {
        let _guard = self.io_lock.lock();
        let was_builtin = self.is_builtin(name);
        // 内置模板先持久化删除墓碑：墓碑写失败时不动文件和内存，保持状态一致。
        if was_builtin {
            self.deleted_names.lock().insert(name.to_string());
            if let Err(e) = self.persist_deleted_names() {
                self.deleted_names.lock().remove(name);
                return Err(e);
            }
        }
        // 清理新编码文件；旧 sanitize 命名的遗留文件只有在「内容确实属于当前模板」时
        // 才删除——否则 A/B 的 legacy 路径 A_B.json 可能是另一个模板 A_B 的真实文件。
        let new_path = self.template_file_path(name);
        if new_path.exists() {
            if let Err(e) = fs::remove_file(&new_path) {
                if was_builtin {
                    self.deleted_names.lock().remove(name);
                    let _ = self.persist_deleted_names();
                }
                return Err(GatewayError::Io(format!("delete template failed: {}", e)));
            }
        }
        let legacy_path = self.legacy_template_file_path(name);
        if legacy_path != new_path && self.legacy_file_is(&legacy_path, name) {
            if let Err(e) = fs::remove_file(&legacy_path) {
                tracing::warn!(
                    "remove legacy template file {:?} failed: {}",
                    legacy_path,
                    e
                );
            }
        }
        self.templates.lock().remove(name);
        if was_builtin {
            self.builtin_names.lock().remove(name);
        }
        Ok(())
    }

    /// 模板文件路径（P2-11：无碰撞编码，不同 name 不会映射到同一文件）。
    fn template_file_path(&self, name: &str) -> PathBuf {
        self.custom_dir
            .join(format!("{}.json", encode_template_filename(name)))
    }

    /// 旧版本按 `sanitize_filename` 落盘的路径（仅用于删除/清理历史遗留文件）。
    fn legacy_template_file_path(&self, name: &str) -> PathBuf {
        self.custom_dir
            .join(format!("{}.json", sanitize_filename(name)))
    }

    /// 判断旧命名文件内容是否确实属于 `name`（避免清理时误删同 legacy 路径的其它模板）。
    fn legacy_file_is(&self, path: &Path, name: &str) -> bool {
        let Ok(content) = fs::read_to_string(path) else {
            return false;
        };
        let content = content.strip_prefix('\u{feff}').unwrap_or(&content);
        serde_json::from_str::<DeviceTemplate>(content)
            .map(|t| t.name == name)
            .unwrap_or(false)
    }

    /// 列出所有模板（带元信息）
    pub fn list(&self) -> Vec<DeviceTemplate> {
        self.templates.lock().values().cloned().collect()
    }

    /// 保存自定义模板
    pub fn save_custom(&self, mut template: DeviceTemplate) -> GatewayResult<()> {
        // 模板名统一 trim：避免保存出带首尾空白、设备引用/体检 trim 后匹配不一致的名字。
        template.name = template.name.trim().to_string();
        // 与加载侧同一条规范化：避免别名再次写回磁盘
        normalize_data_types(&mut template);
        validate_template(&template)?;
        let _guard = self.io_lock.lock();
        // P3: 目录创建失败此前被静默忽略，会让后续 fs::write 报出误导性的
        // "写文件失败"，看不出真因（权限 / 磁盘 / 路径），改为直接上抛。
        fs::create_dir_all(&self.custom_dir).map_err(|e| {
            GatewayError::Io(format!(
                "create template dir {:?} failed: {}",
                self.custom_dir, e
            ))
        })?;
        let path = self.template_file_path(&template.name);
        let json = serde_json::to_string_pretty(&template)
            .map_err(|e| GatewayError::Config(format!("serialize template failed: {}", e)))?;
        // 原子写（tmp + fsync + rename）：并发保存/中途崩溃不会留下截断模板文件。
        super::loader::atomic_write(&path, json.as_bytes())?;
        // 迁移清理：若旧命名文件（sanitize_filename）与新编码路径不同且内容确属当前模板，
        // 删除旧文件，避免重启加载同一模板的两份文件（且不得误删 legacy 路径可能撞名的
        // 其它模板，例如 A/B 的 legacy 路径与模板 A_B 的文件同为 A_B.json）。
        let legacy_path = self.legacy_template_file_path(&template.name);
        if legacy_path != path && self.legacy_file_is(&legacy_path, &template.name) {
            if let Err(e) = fs::remove_file(&legacy_path) {
                tracing::warn!(
                    "remove legacy template file {:?} failed: {}",
                    legacy_path,
                    e
                );
            }
        }
        /* 重新创建同名模板时撤销删除墓碑，保证本次创建能落盘并在重启后保留 */
        let cleared_tombstone = {
            let mut deleted = self.deleted_names.lock();
            deleted.remove(&template.name)
        };
        if cleared_tombstone {
            self.persist_deleted_names()?;
        }
        // 保存的同名自定义模板覆盖内置模板后，该名称不再标记为内置，
        // 避免后续删除时误写内置墓碑。
        self.builtin_names.lock().remove(&template.name);
        self.templates
            .lock()
            .insert(template.name.clone(), template);
        Ok(())
    }

    // Bug 113: 单设备点位展开。当前模板只引用内置 JSON 文件（无嵌套），
    // 但保留 MAX_TEMPLATE_DEPTH 常量供未来 template 引用 template 时使用，
    // 防止恶意构造的循环引用导致栈溢出。
    pub fn expand_device(&self, device: &DeviceConfig) -> GatewayResult<Vec<PointConfig>> {
        let template_name = device.template.trim();
        // 直配点位模式：template 为空表示不套用模板，设备下点位由用户逐点配置。
        if template_name.is_empty() {
            return Ok(Vec::new());
        }
        // 与体检/保存口径一致：设备模板名允许首尾空白但按 trim 后名称查找；
        // 兼容存量带空白的模板名时再回退精确匹配。
        let template = self
            .get(template_name)
            .or_else(|| self.get(&device.template));
        let Some(template) = template else {
            // 历史内置空模板文件已移除：存量设备仍引用「空模板_<协议>」时按直配点位兼容，
            // 但保留原有协议一致性校验，避免把错协议的历史引用静默放行。
            if let Some(legacy_proto) = legacy_empty_template_protocol(template_name) {
                if !device.protocol.eq_ignore_ascii_case(legacy_proto) {
                    return Err(GatewayError::Config(format!(
                        "device '{}' protocol '{}' 与模板 '{}' 协议 '{}' 不一致：请重新选择匹配协议的模板",
                        device.name, device.protocol, device.template, legacy_proto
                    )));
                }
                return Ok(Vec::new());
            }
            return Err(GatewayError::NotFound(format!(
                "template not found: {}",
                device.template
            )));
        };
        self.expand_device_with_template(device, &template)
    }

    /// 使用指定模板内容展开设备（不查管理器缓存），供保存前候选模板严格校验使用。
    pub fn expand_device_with_template(
        &self,
        device: &DeviceConfig,
        template: &DeviceTemplate,
    ) -> GatewayResult<Vec<PointConfig>> {
        // 模板展开点位使用 device.protocol，而模板点位的寻址字段（Modbus default_address /
        // 表计 data_id / data_type）是按 template.protocol 定义的。协议不一致时展开点位会
        // 缺少本协议必需字段（如 Modbus 的 address_num 为空 → 静默读 0 号寄存器）。
        if !device.protocol.eq_ignore_ascii_case(&template.protocol) {
            return Err(GatewayError::Config(format!(
                "device '{}' protocol '{}' 与模板 '{}' 协议 '{}' 不一致：请重新选择匹配协议的模板",
                device.name, device.protocol, template.name, template.protocol
            )));
        }

        let mut points = Vec::new();
        let interval = device.interval.unwrap_or(template.default_interval);
        // G3：设备级 byte_order 只覆盖**模板展开点位**，优先级高于模板默认；
        // 缺省（None）时保持旧行为，仍取模板 `default_byte_order`。
        let byte_order = device
            .byte_order
            .clone()
            .or_else(|| template.default_byte_order.clone());
        /* 设备级变比优先于模板级建议；只有电表才应用变比，非电表沿用点位自身值 */
        let device_is_meter = device.meter_type.as_deref() == Some("电表");
        let template_is_meter = template.meter_type.as_deref() == Some("电表");
        let fallback_ct = if device_is_meter {
            device
                .ct_ratio
                .or_else(|| template_is_meter.then_some(template.ct_ratio).flatten())
        } else {
            None
        };
        let fallback_pt = if device_is_meter {
            device
                .pt_ratio
                .or_else(|| template_is_meter.then_some(template.pt_ratio).flatten())
        } else {
            None
        };

        for pt in template.points.iter() {
            let point_id = format!("{}_{}", device.name, pt.name);

            // 地址覆盖
            let address_num = device
                .address_map
                .as_ref()
                .and_then(|m| m.get(&pt.name).copied())
                .or(pt.default_address);

            // IEC104 以点位 IOA 寻址，设备地址只表示公共地址；模板展开时必须用
            // 每个点位自己的 IOA（default_address / address_map），否则同一设备的
            // 所有点位会挤在同一个 IOA 上，采集值互相覆盖。
            //
            // Modbus 实际按 `address_num`（0 基偏移）+ 功能码寻址，`address` 只是给
            // 人看的 5 位展示串。此前统一写 `device.address`（从站地址），列表里
            // 同一设备的点位全显示成同一个从站地址，现场按界面排查会走偏。
            let native_address = pt
                .address
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let address = if device.protocol.eq_ignore_ascii_case("modbus") {
                modbus_display_address(pt.function_code, address_num).unwrap_or_else(|| {
                    // 偏移超出 5 位串表达范围（> 9998）：退回偏移数字，至少不丢信息
                    address_num
                        .map(|a| a.to_string())
                        .unwrap_or_else(|| device.address.clone())
                })
            } else if device.protocol.eq_ignore_ascii_case("iec104")
                || device.protocol.eq_ignore_ascii_case("iec101")
            {
                // IEC101 与 IEC104 一样以点位 IOA 寻址，设备地址只表示公共地址；
                // 模板展开必须用每个点位自己的 IOA（default_address / address_map）。
                address_num
                    .map(|a| a.to_string())
                    .unwrap_or_else(|| device.address.clone())
            } else if let Some(addr) = native_address {
                // BACnet / S7 / MC / OPC UA：点位级协议地址优先，缺省才回落到设备地址
                addr.to_string()
            } else {
                device.address.clone()
            };

            let point = PointConfig {
                id: point_id,
                name: Some(pt.name.clone()),
                bus: device.bus.clone(),
                protocol: device.protocol.clone(),
                address,
                slave_id: device.slave_id,
                address_num,
                data_id: pt.data_id.clone(),
                function_code: pt.function_code,
                data_type: pt.data_type.clone(),
                byte_order: byte_order.clone(),
                register_count: pt.register_count,
                interval,
                timeout_ms: None,
                scale: pt.scale,
                offset: pt.offset,
                formula: pt.formula.clone(),
                ct_ratio: pt.ct_ratio.or(fallback_ct),
                pt_ratio: pt.pt_ratio.or(fallback_pt),
                // 上报策略统一由北向「目标与参数」写入 reporting.default_policy；
                // 模板里的 report_policy 仅兼容旧配置读取，展开点位不再携带点位级覆盖。
                report_policy: None,
                unit: if pt.unit.is_empty() {
                    None
                } else {
                    Some(pt.unit.clone())
                },
                modbus_register: pt.modbus_register,
                alarm_high: None,
                alarm_low: None,
                // 修正：模板展开的点位必须记录所属设备 ID。此前固定为 None，
                // 导致下游（南向上报报文、Web API 按设备聚合）无法区分
                // 「点位属于哪台设备」，只能退化成按总线名归类。
                // 未配置 id 的设备仍保持 None（由下游回退到 bus 名）。
                device_id: Some(device.id.clone()).filter(|s| !s.is_empty()),
                writable: false,
                write_only: false,
                // ROI-06：模板展开不预设写入范围，由现场按需补充
                write_min: None,
                write_max: None,
                verify_readback: false,
                // 模板展开点位默认启用；描述来自模板点位 description
                description: pt.description.clone().filter(|s| !s.is_empty()),
                enabled: true,
            };
            points.push(point);
        }

        Ok(points)
    }

    /// 展开所有设备配置
    ///
    /// r26-TPL1（修复）：fail-fast 校验两种重复——
    ///   1. **device.name 重复**：两份配置 name 相同 → 展开出来的点位 ID 完全相同，
    ///      scheduler/realtime_bus 用 point_id 作 key 会被第二次插入覆盖，运行期静默丢数据。
    ///   2. **展开后 point_id 重复**：理论上只要 device.name 不重复就不会撞，但模板可被
    ///      二次展开或设备名拼接 alias（侧路配置）时仍可能撞，统一兜底。
    ///
    /// 任一冲突立即返回 Err，附带冲突设备名/点位 ID，便于运维定位。
    pub fn expand_devices(&self, devices: &[DeviceConfig]) -> GatewayResult<Vec<PointConfig>> {
        let mut seen_devices: HashSet<&str> = HashSet::with_capacity(devices.len());
        let mut seen_points: HashSet<String> = HashSet::new();
        let mut all = Vec::new();
        for dev in devices {
            // 1) device.name 全局唯一
            if !seen_devices.insert(dev.name.as_str()) {
                return Err(GatewayError::Config(format!(
                    "duplicate device name '{}': \
                     展开后的点位 ID 会冲突并被 scheduler 静默覆盖，请改名后重试",
                    dev.name
                )));
            }
            // 2) 该 device 展开后 point_id 唯一
            let pts = self.expand_device(dev)?;
            for p in &pts {
                if !seen_points.insert(p.id.clone()) {
                    return Err(GatewayError::Config(format!(
                        "duplicate point_id '{}' after expand (device='{}'): \
                         请检查设备配置中是否有重名或模板点位 ID 与设备名拼接冲突",
                        p.id, dev.name
                    )));
                }
            }
            all.extend(pts);
        }
        Ok(all)
    }
}

fn sanitize_filename(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// P2-11：模板文件名无碰撞编码。
///
/// `sanitize_filename` 把一切非法字符都替换成 `_`，因此 `A/B` 与 `A_B` 会映射到
/// 同一文件：后保存的覆盖前者的磁盘内容，重启后丢失一份。这里改为百分号编码
/// （保留 ASCII 字母数字/`_`/`-`，其余 UTF-8 字节编码为 `%XX`），映射是单射，
/// 且合法名称与旧文件名保持一致（无需数据迁移；旧非安全名称文件由 delete/save 清理）。
fn encode_template_filename(name: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(name.len());
    for &b in name.as_bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            let _ = write!(out, "%{:02X}", b);
        }
    }
    out
}

/// F-7/F-8: 统一模板验证
fn validate_template(t: &DeviceTemplate) -> GatewayResult<()> {
    use validator::Validate;
    // 空白模板名能绕过 `length(min=1)`，但会映射成空文件名 / 无法被设备引用。
    if t.name.trim().is_empty() {
        return Err(GatewayError::Config(
            "template name 不能为空（也不能全为空白字符）".to_string(),
        ));
    }
    // Bug 114：点位数量上限。此前注释声称有 500 上限但函数内并无判断，
    // 直接调 API / 手改模板文件可写入数万点位，展开后撑爆调度与前端渲染。
    if t.points.len() > MAX_TEMPLATE_POINTS {
        return Err(GatewayError::Config(format!(
            "template '{}' 点位数 {} 超过上限 {}（单模板最多 {} 个点位）",
            t.name,
            t.points.len(),
            MAX_TEMPLATE_POINTS,
            MAX_TEMPLATE_POINTS
        )));
    }
    // 基础字段校验
    t.validate()
        .map_err(|e| GatewayError::Config(format!("template '{}' invalid: {}", t.name, e)))?;

    // 默认采集周期与点位侧 interval 同范围 [1, 86400]（validator 只有下限）
    if let Some(msg) = crate::config::point_interval_error(t.default_interval) {
        return Err(GatewayError::Config(format!(
            "template '{}': default_{}",
            t.name, msg
        )));
    }

    // 重复点名检测
    let mut seen = HashSet::new();
    for pt in &t.points {
        if pt.name.trim().is_empty() {
            return Err(GatewayError::Config(format!(
                "template '{}': point name 不能为空（也不能全为空白字符）",
                t.name
            )));
        }
        if !seen.insert(&pt.name) {
            return Err(GatewayError::Config(format!(
                "template '{}' has duplicate point name '{}'",
                t.name, pt.name
            )));
        }
    }

    // 模板内寻址重复检测：同一模板展开到同一设备后，重复寻址会导致
    // 重复轮询同一寄存器 / 同一 DI 被两个点位争用（写入路径互相覆盖）。
    // Modbus 按运行期等效 (slave, 读功能码, 寄存器) 口径；表计按归一化 DI。
    {
        let proto_lc = t.protocol.to_ascii_lowercase();
        let mut modbus_seen: HashMap<String, &str> = HashMap::new();
        let mut di_seen: HashMap<String, &str> = HashMap::new();
        let mut ioa_seen: HashMap<u16, &str> = HashMap::new();
        let mut native_addr_seen: HashMap<String, &str> = HashMap::new();
        for pt in &t.points {
            if proto_lc == "modbus" {
                if let Some(addr) = pt.default_address {
                    let key = crate::config::modbus_addressing_key(
                        "",
                        &t.protocol,
                        None,
                        pt.function_code,
                        addr,
                    );
                    if let Some(prev) = modbus_seen.insert(key, pt.name.as_str()) {
                        return Err(GatewayError::Config(format!(
                            "template '{}' point '{}': default_address/function_code 与 point '{}' 重复（同从站同功能码同寄存器）",
                            t.name, pt.name, prev
                        )));
                    }
                }
            } else if proto_lc == "dlt645" || proto_lc == "cjt188" {
                if let Some(di) = crate::config::normalize_meter_data_id(pt.data_id.as_deref()) {
                    if let Some(prev) = di_seen.insert(di.clone(), pt.name.as_str()) {
                        return Err(GatewayError::Config(format!(
                            "template '{}' point '{}': data_id '{}' 与 point '{}' 重复（同一设备/协议）",
                            t.name, pt.name, di, prev
                        )));
                    }
                }
            } else if proto_lc == "iec101" || proto_lc == "iec104" {
                if let Some(addr) = pt.default_address {
                    if let Some(prev) = ioa_seen.insert(addr, pt.name.as_str()) {
                        return Err(GatewayError::Config(format!(
                            "template '{}' point '{}': default_address {} 与 point '{}' 重复（同 IOA）",
                            t.name, pt.name, addr, prev
                        )));
                    }
                }
            } else if matches!(proto_lc.as_str(), "bacnet" | "s7comm" | "mc" | "opcua") {
                if let Some(addr) = pt
                    .address
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let key = addr.to_ascii_lowercase();
                    if let Some(prev) = native_addr_seen.insert(key, pt.name.as_str()) {
                        return Err(GatewayError::Config(format!(
                            "template '{}' point '{}': address '{}' 与 point '{}' 重复（同协议地址）",
                            t.name, pt.name, addr, prev
                        )));
                    }
                }
            }
        }
    }

    // 模板级变比同样必须 > 0（与点位级同一规则）
    for (label, ratio) in [("ct_ratio", t.ct_ratio), ("pt_ratio", t.pt_ratio)] {
        if let Some(v) = ratio {
            validate_ratio(v).map_err(|e| {
                GatewayError::Config(format!(
                    "template '{}': {} {}",
                    t.name,
                    label,
                    e.message.unwrap_or(e.code)
                ))
            })?;
        }
    }

    // 协议与字段一致性检查
    let proto = t.protocol.to_ascii_lowercase();

    // default_byte_order 只对数值解码族有意义：非数值协议（iec104/s7comm/opcua）
    // 的历史遗留值不应阻断模板加载/保存。
    if uses_numeric_decode(&t.protocol) {
        if let Some(bo) = t
            .default_byte_order
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            validate_byte_order(bo).map_err(|e| {
                GatewayError::Config(format!(
                    "template '{}': default_byte_order {}",
                    t.name,
                    e.message.unwrap_or(e.code)
                ))
            })?;
        }
    }
    for pt in &t.points {
        // Modbus 寻址只认 default_address（/ address_map），传 data_id 不能当作
        // 寄存器地址：否则模板校验通过，但展开点位 address_num 为空会被
        // validate_expanded_points 拒绝，形成「模板可保存、一挂设备就失败」。
        // IEC101/IEC104 同理：点位 IOA 只来自 default_address / address_map，
        // 缺失时会退回设备公共地址，导致整台设备所有点位挤在同一个 IOA 上。
        if matches!(proto.as_str(), "modbus" | "iec101" | "iec104") && pt.default_address.is_none()
        {
            return Err(GatewayError::Config(format!(
                "template '{}' point '{}': {} requires default_address",
                t.name, pt.name, proto
            )));
        }

        // 模板点位与手工/展开/API 点位共用同一套语义规则（单一来源）。
        // 模板点位没有通信地址与采集周期，用占位合法值 + 模板默认周期构造校验视图。
        let view = PointConfig {
            id: pt.name.clone(),
            bus: String::new(),
            protocol: t.protocol.clone(),
            address: pt
                .address
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("1")
                .to_string(),
            address_num: pt.default_address,
            data_id: pt.data_id.clone(),
            function_code: pt.function_code,
            data_type: pt.data_type.clone(),
            byte_order: None,
            register_count: pt.register_count,
            interval: t.default_interval,
            timeout_ms: None,
            scale: pt.scale,
            offset: pt.offset,
            formula: pt.formula.clone(),
            ct_ratio: pt.ct_ratio,
            pt_ratio: pt.pt_ratio,
            report_policy: pt.report_policy.clone(),
            unit: if pt.unit.is_empty() {
                None
            } else {
                Some(pt.unit.clone())
            },
            enabled: true,
            ..Default::default()
        };
        if let Some(msg) =
            crate::config::point_semantic_errors(&view, &crate::config::PointRuleContext::default())
                .into_iter()
                .next()
        {
            return Err(GatewayError::Config(format!(
                "template '{}' point '{}': {}",
                t.name, pt.name, msg
            )));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests;
