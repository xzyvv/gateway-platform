//! 配置加载器：加载 / 保存 / 校验配置文件
//! Q18: 新增 reload() 方法用于热重载入口。
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::GatewayConfig;
use crate::engine::error::{GatewayError, GatewayResult};

/// Bug T13: 同进程内 tmp 文件名唯一性计数器。
///
/// 原实现仅用 `<pid>.<nanos>` 区分 tmp 文件，但 `SystemTime::now()` 的分辨率受限
/// （Windows 系统时钟粒度约 100ns 甚至更粗），并发 `save()` 完全可能取到相同纳秒，
/// 导致 tmp 路径冲突：线程 A 先 rename 走该 tmp，线程 B 随后 rename 同一路径即失败
/// （`save()` 返回 Err）；且 Windows 下 `remove_file` 对已打开文件的删除还会因共享
/// 冲突失败，残留 tmp 文件。附加单调递增计数器后，进程内 tmp 名必不重复。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 配置加载器。
#[derive(Clone)]
pub struct ConfigLoader {
    path: PathBuf,
}

impl ConfigLoader {
    pub fn new<P: Into<PathBuf>>(path: P) -> Self {
        Self { path: path.into() }
    }

    /// 返回配置文件路径（供 bootstrap 持有 path 用于热重载）
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// 清理配置目录中历史残留的临时文件（`<file>.tmp.<pid>.<nanos>.<seq>`）。
    ///
    /// 只在 [`Self::load`] 启动路径调用：正常写入要么 rename 成正式文件，
    /// 要么在失败分支删除 tmp；只有进程被 kill/断电才会留下残骸。
    /// 按固定前缀匹配，不清扫目录里的其它文件。
    fn cleanup_stale_tmp_files(&self) {
        let (Some(parent), Some(file_name)) = (
            self.path.parent(),
            self.path.file_name().and_then(|n| n.to_str()),
        ) else {
            return;
        };
        let prefix = format!("{}.tmp.", file_name);
        let Ok(entries) = std::fs::read_dir(parent) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with(&prefix) {
                continue;
            }
            match std::fs::remove_file(entry.path()) {
                Ok(()) => tracing::warn!("清理残留临时配置 {}（上次异常退出）", name),
                Err(e) => tracing::warn!("清理残留临时配置 {} 失败: {}", name, e),
            }
        }
    }

    /// 加载配置（含 校验流程）
    pub fn load(&self) -> GatewayResult<GatewayConfig> {
        // 启动加载时清扫上次异常退出（写 tmp 后、rename 前被 kill/断电）
        // 留下的 `<file>.tmp.*`。此刻本进程尚未开始写入，删除是安全的；
        // 正常写入路径在 rename / 失败分支里已自行清理，无需周期扫描。
        self.cleanup_stale_tmp_files();
        match self.try_load() {
            Ok(cfg) => Ok(cfg),
            Err(e) => {
                if !self.path.exists() {
                    tracing::warn!("config file not found, generating default: {}", e);
                    let cfg = GatewayConfig::default();
                    // Bug 66 修复：原代码 `let _ = self.save(&cfg)` 静默忽略保存错误。
                    // 若磁盘满 / 权限不足，文件仍未生成，下次启动再次进入 fallback 分支。
                    // 改为检查返回值：保存失败时返回 Err，让运维知晓首次配置未落盘。
                    if let Err(save_err) = self.save(&cfg) {
                        tracing::error!(
                            "config: failed to write default config to {}: {}",
                            self.path.display(),
                            save_err
                        );
                        return Err(save_err);
                    }
                    return Ok(cfg);
                }
                tracing::error!("config file invalid, load failed: {}", e);
                let bak = self.path.with_extension("json.bak");
                // Bug 115: 仅在 bak 不存在时复制——保留历史失败现场便于回溯。
                // 原实现 `let _ = fs::copy(...)` 每次启动失败都覆盖 bak。
                // 导致连续失败时只能看到最后一次状态。
                if !bak.exists() {
                    if let Err(copy_err) = fs::copy(&self.path, &bak) {
                        tracing::warn!("config: backup copy failed: {}", copy_err);
                    } else {
                        tracing::info!("config: original config backed up to {}", bak.display());
                    }
                } else {
                    tracing::warn!(
                        "config: backup {} already exists, keeping historical failure",
                        bak.display()
                    );
                }
                Err(e)
            }
        }
    }

    /// 配置加载与热重载共用的唯一管线。
    ///
    /// 顺序：展开 include 分片 → schema 校验 → 反序列化 → 迁移 → 解密 secrets →
    /// 北向目标映射 → 遗留字段兜底（5 步）→ 最终 `validate_all`。
    /// `error_prefix` 仅用于区分调用来源（`"reload "`），保证历史错误文案不变。
    fn load_pipeline(&self, error_prefix: &str) -> GatewayResult<GatewayConfig> {
        let prefix = |message: String| format!("{error_prefix}{message}");
        // 配置分片：展开 include 引用，合并为单个 JSON Value。
        // expand_includes 内部处理文件读取、JSON 解析、递归 include 展开。
        // 返回的 Value 已移除 include 字段，可直接做 schema 校验 + 反序列化。
        let mut value = super::shard::expand_includes(&self.path).map_err(|e| {
            GatewayError::Config(prefix(format!("expand config includes failed: {}", e)))
        })?;
        // 旧上报字段（deadband/on_change/aggregation/report_mode）在反序列化前迁移为
        // 统一 ReportPolicy；旧字段本身从 Value 中移除，新结构由 schema/serde 正常校验。
        super::legacy_reporting::migrate_gateway_value(&mut value);
        if let Err(errs) = super::schema::validate_value(&value) {
            return Err(GatewayError::Config(prefix(format!(
                "schema validate config failed: {}",
                errs.join("; ")
            ))));
        }
        let mut cfg: GatewayConfig = serde_json::from_value(value).map_err(|e| {
            GatewayError::Config(prefix(format!("deserialize config failed: {}", e)))
        })?;
        // Bug 177: migrate 现在返回 Result，未来版本写出的未知版本配置会报错并阻断加载。
        cfg.migrate().map_err(GatewayError::Config)?;
        // C-3: 解密失败直接阻断启动。旧实现仅 warn 保留原文 `enc:xxx`。
        // 下游模块（如 MQTT 客户端）拿到字面串当凭据用，导致"启动看似正常
        // 但链路失败且无任何告警。现在解密错误透传到顶层 load() 错误路径。
        crate::crypto::decrypt_config_secrets(&mut cfg).map_err(|e| {
            GatewayError::Config(prefix(format!("decrypt config secrets failed: {}", e)))
        })?;
        // 存量配置里旧界面可选、但当前未接入的 TLS 标签（如 HTTPS 跳过校验）
        // 加载时归一到已接入标签，避免升级后 validate_all 直接拒绝启动。
        sanitize_legacy_north_tls_labels(&mut cfg);
        sanitize_legacy_north_gateway_id(&mut cfg);
        // 北向目标与 mqtt/webhook 双源配置：磁盘加载时若存在启用的目标，按与
        // API 保存同一规则映射到运行配置节，避免手改/恢复 config.json 后不生效。
        // 全为 off 的存量目标列表不触发映射（保持 mqtt/webhook 分节原状）。
        let prev_publish_interval = cfg.mqtt.publish_interval;
        if cfg.north_targets.iter().any(|t| t.on) {
            super::apply_effective_north_targets(&mut cfg);
        }
        sanitize_legacy_north_cycle(&mut cfg, prev_publish_interval);
        sanitize_legacy_ratios(&mut cfg);
        sanitize_legacy_point_scale_and_formula(&mut cfg);
        sanitize_legacy_strict_fields(&mut cfg);
        cfg.validate_all().map_err(|errs| {
            GatewayError::Config(prefix(format!(
                "validate config failed: {}",
                errs.join("; ")
            )))
        })?;
        Ok(cfg)
    }

    fn try_load(&self) -> GatewayResult<GatewayConfig> {
        if !self.path.exists() {
            return Err(GatewayError::Config("config file not found".to_string()));
        }
        self.load_pipeline("")
    }

    /// 原子保存配置到文件。
    ///
    /// 流程：先写到 `<path>.tmp.<pid>.<nanos>.<seq>` → `sync_all` 刷盘 → `rename` 原子替换。
    /// 失败时清理 tmp。任一步骤失败都不会损坏现有 config.json，旧文件保持不变。
    ///
    /// 修复 Bug 116：原实现 `fs::write` 直接覆盖目标文件，写一半断电/磁盘满会损坏
    /// 现有配置。本实现保证要么写入完整新文件，要么旧文件完全不动。
    ///
    /// 并发安全：
    /// - 同进程多个 `save()` 并发：每个调用使用独立 tmp 文件名（pid + nanos + seq），
    ///   最后一个 rename 成功的版本生效。
    /// - 跨进程：依赖文件系统的 rename 原子性（POSIX 保证；Windows 同卷 NTFS 也保证）。
    pub fn save(&self, cfg: &GatewayConfig) -> GatewayResult<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                GatewayError::Config(format!(
                    "create config parent dir {} failed: {}",
                    parent.display(),
                    e
                ))
            })?;
        }
        // Bug C5: 内存中的 cfg 是 load()/reload() 解密后的明文，直接序列化会把
        // api_token / password 明文写回磁盘，`enc:` 保护在首次在线保存后即失效。
        // 在副本上重新加密后再落盘；加密失败则 fail-closed 拒绝写入，避免明文外泄。
        let mut to_write = cfg.clone();
        crate::crypto::encrypt_config_secrets(&mut to_write).map_err(|e| {
            GatewayError::Config(format!("encrypt config secrets before save failed: {}", e))
        })?;
        let json = serde_json::to_string_pretty(&to_write)
            .map_err(|e| GatewayError::Config(format!("serialize config failed: {}", e)))?;

        atomic_write(&self.path, json.as_bytes())
    }

    /// 字节级回滚：把此前从磁盘读到的原始字节原样写回。
    ///
    /// 只用于「落盘成功、但热重载被拒」的补偿路径（`rollback_saved_config`）。
    /// 不能改用 `save(old)` 代替：`save` 会重新序列化并重新加密 secrets，
    /// 即使语义完全等价，磁盘内容也必然与失败前不同（同一明文 token 每次加密
    /// 的密文不同），无法满足「本次未保存 = 磁盘逐字节不变」的原子性承诺。
    ///
    /// 写入仍走 `atomic_write`（tmp + fsync + rename），不会留下半个文件。
    pub fn restore_raw(&self, bytes: &[u8]) -> GatewayResult<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                GatewayError::Config(format!(
                    "create config parent dir {} failed: {}",
                    parent.display(),
                    e
                ))
            })?;
        }
        atomic_write(&self.path, bytes)
    }

    /// Q18: reload 从磁盘重新读取配置并校验，返回最新的 GatewayConfig。
    ///
    /// 与 `load()` 的区别：
    /// - `load()` 在文件不存在时会自动生成默认配置并保存。
    /// - `reload()` 假设文件已存在（首次启动后），更严格：
    ///   - 文件不存在 -> 返回 Err
    ///   - 解析/校验失败 -> 返回 Err（不静默回退）。
    ///
    /// Bug 185 (N08): `reload` 现在返回 `Result` 已经 fail-closed，但调用方（API
    /// 端点）在 reload 失败时只把错误透传出去，没有任何指引/审计。
    /// 现场运维需要：
    ///   1. 知道 reload 失败次数 —— `Metrics::config_reload_rejected_total`（增量）
    ///   2. reload 失败时能回退 —— 调用方应保证磁盘与内存仍持有旧配置
    ///      （见 config_apply.rs / API handler）。
    ///
    /// 本函数本身只做校验与装载；不直接访问 metrics（保持 ConfigLoader 不依赖
    /// 全局状态），指标与审计由调用方集中处理。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self)))]
    pub fn reload(&self) -> GatewayResult<GatewayConfig> {
        if !self.path.exists() {
            return Err(GatewayError::Config(format!(
                "reload failed: config file not found at {}",
                self.path.display()
            )));
        }
        // 与启动加载共用唯一管线，只以 "reload " 前缀区分错误文案。
        self.load_pipeline("reload ")
    }
}

/// 存量配置的变比兜底：把「非正 / 非有限」变比归一化为「未配置」。
///
/// `validate_ratio` 是 fail-fast 的字段级校验。历史配置里若存有
/// `ct_ratio: 0`（旧界面常用 0 表示"无变比"），新增校验后会在
/// `validate_all()` 处直接阻断加载 —— 现场表现为**升级后网关起不来**。
/// 因此在校验之前把这类值降级为 `None`（语义等同「未配置变比」）并逐点留痕：
/// 网关照常启动，运维可从日志定位具体点位后手工修正。
///
/// 只作用于磁盘加载 / 热重载路径；Web 保存路径仍由 API 层严格拒绝 0 与负数，
/// 避免新配置继续写入非法值（fail-fast 只对"新输入"生效，不对"存量"判死刑）。
fn sanitize_legacy_ratios(cfg: &mut GatewayConfig) {
    for p in cfg.points.iter_mut() {
        for (name, slot) in [("ct_ratio", &mut p.ct_ratio), ("pt_ratio", &mut p.pt_ratio)] {
            if let Some(v) = *slot {
                if !v.is_finite() || v <= 0.0 {
                    tracing::warn!(
                        "point '{}' {}={} 非法（变比必须 > 0），已按「未配置变比」加载；请留空或填写正确变比",
                        p.id,
                        name,
                        v
                    );
                    *slot = None;
                }
            }
        }
    }
    // 设备级变比同样走 `validate_ratio`：只兜底点位会漏掉 devices 上的存量 0，
    // 导致升级后 validate_all 失败、整机起不来（与点位同策略降级并留痕）。
    if let Some(devices) = cfg.devices.as_mut() {
        for d in devices.iter_mut() {
            for (name, slot) in [("ct_ratio", &mut d.ct_ratio), ("pt_ratio", &mut d.pt_ratio)] {
                if let Some(v) = *slot {
                    if !v.is_finite() || v <= 0.0 {
                        tracing::warn!(
                            "device '{}' {}={} 非法（变比必须 > 0），已按「未配置变比」加载；请留空或填写正确变比",
                            d.name,
                            name,
                            v
                        );
                        *slot = None;
                    }
                }
            }
        }
    }
}

/// 存量配置的点位换算兜底：`scale=0`/非有限值归一为 1.0；语法非法的 `formula` 清空。
///
/// 与变比/聚合窗口同策略：旧运行期对非法公式就是静默回退 `scale*raw+offset`，
/// 加载时清空公式语义完全一致并留痕，避免新校验让存量配置升级后起不来；
/// 新输入仍在 `validate_all` fail-fast。
fn sanitize_legacy_point_scale_and_formula(cfg: &mut GatewayConfig) {
    for p in cfg.points.iter_mut() {
        if !p.scale.is_finite() || p.scale == 0.0 {
            tracing::warn!(
                "point '{}' scale={} 非法（换算系数不能为 0），已按 1.0 加载；请手工修正",
                p.id,
                p.scale
            );
            p.scale = 1.0;
        }
        let invalid_formula = p
            .formula
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|f| crate::engine::formula::validate_formula_syntax(f).is_err());
        if invalid_formula {
            tracing::warn!(
                "point '{}' formula 语法非法，已按「未配置公式」加载（回退 scale*raw+offset）；请手工修正",
                p.id
            );
            p.formula = None;
        }
    }
}

/// 存量配置的严格字段兜底：`data_type` / `byte_order` / `function_code` /
/// `register_count` / `aggregation.window`。
///
/// 与变比、`scale`、公式同策略：新输入由 `validate_all` fail-fast，磁盘加载/热重载
/// 路径对历史脏值降级并留痕，避免升级后网关起不来：
/// - 非法 `data_type` 清空（旧运行期未知类型回退 U16）；
/// - 非法 `byte_order` 清空（旧运行期回退 ABCD）；
/// - 非法 `function_code` 清空（旧运行期走默认功能码）；
/// - Modbus `register_count` 超出 1..=125 清空（旧运行期由数据类型自动推断）；
/// - `aggregation.window` 为 0 或超过上限时钳到 `[1, MAX_AGGREGATION_WINDOW_SECS]`。
fn sanitize_legacy_strict_fields(cfg: &mut GatewayConfig) {
    for p in cfg.points.iter_mut() {
        if crate::config::uses_numeric_decode(&p.protocol) {
            let invalid_dt = p
                .data_type
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|dt| !crate::config::point::is_valid_point_data_type(&p.protocol, dt));
            if invalid_dt {
                tracing::warn!(
                    "point '{}' data_type={:?} 非法，已按「未配置数据类型」（默认 U16）加载；请手工修正",
                    p.id,
                    p.data_type
                );
                p.data_type = None;
            }
            let invalid_bo = p
                .byte_order
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|bo| crate::config::point::parse_byte_order(bo).is_none());
            if invalid_bo {
                tracing::warn!(
                    "point '{}' byte_order={:?} 非法，已按「未配置字节序」（默认 ABCD）加载；请手工修正",
                    p.id,
                    p.byte_order
                );
                p.byte_order = None;
            }
        }
        if let Some(fc) = p.function_code {
            if let Some(allowed) = crate::config::allowed_function_codes(&p.protocol) {
                if !allowed.contains(&fc) {
                    tracing::warn!(
                        "point '{}' function_code={} 对协议 {} 非法（允许 {:?}），已按「未配置」加载；请手工修正",
                        p.id,
                        fc,
                        p.protocol,
                        allowed
                    );
                    p.function_code = None;
                }
            }
        }
        if p.protocol.eq_ignore_ascii_case("modbus") {
            if let Some(count) = p.register_count {
                if count == 0 || count > 125 {
                    tracing::warn!(
                        "point '{}' register_count={} 超出 Modbus 范围 [1, 125]，已按「自动推断」加载；请手工修正",
                        p.id,
                        count
                    );
                    p.register_count = None;
                }
            }
        }
        if let Some(policy) = p.report_policy.as_mut() {
            for msg in policy.semantic_errors(&format!("point '{}' report_policy", p.id)) {
                tracing::warn!("{}；已按 full_detail 加载；请手工修正上报策略", msg);
            }
            if !policy
                .semantic_errors(&format!("point '{}' report_policy", p.id))
                .is_empty()
            {
                *policy = crate::config::ReportPolicy::full_detail();
            }
        }
    }
    // 存量表计手工点位：缺 DI / 地址非数字 / DI 格式非法在新门禁下会阻断整机启动
    // （旧运行期仅该点位轮询报错，其余点位照常采集）。这里降级为停用并留痕，
    // 新输入仍由 validate_all 严格拒绝，用户修正后可重新启用。
    let cjt_variants: std::collections::HashMap<String, Option<String>> = cfg
        .buses
        .iter()
        .map(|b| (b.port_name.trim().to_string(), b.variant.clone()))
        .collect();
    for p in cfg.points.iter_mut() {
        if !p.enabled || !super::validate::is_meter_protocol(&p.protocol) {
            continue;
        }
        let cjt_len = if p.protocol.eq_ignore_ascii_case("cjt188") {
            Some(super::validate::cjt188_di_digits_len(
                cjt_variants.get(p.bus.trim()).and_then(|v| v.as_deref()),
            ))
        } else {
            None
        };
        if let Some(first) = super::validate::meter_point_addressing_errors(p, cjt_len)
            .into_iter()
            .next()
        {
            tracing::warn!(
                "point '{}' 存量表计寻址配置非法（{}），已停用该点位加载；请手工修正后重新启用",
                p.id,
                first
            );
            p.enabled = false;
        }
    }
    if let Some(devices) = cfg.devices.as_mut() {
        for d in devices.iter_mut() {
            if crate::config::uses_numeric_decode(&d.protocol) {
                let invalid_bo = d
                    .byte_order
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_some_and(|bo| crate::config::point::parse_byte_order(bo).is_none());
                if invalid_bo {
                    tracing::warn!(
                        "device '{}' byte_order={:?} 非法，已按「未配置字节序」（默认 ABCD）加载；请手工修正",
                        d.name,
                        d.byte_order
                    );
                    d.byte_order = None;
                }
            }
        }
    }
}

/// 存量北向 TLS 标签迁移：旧别名按语义归一为已接入标签，避免升级后 validate_all
/// 拒绝启动；同时防止旧标签被前端误判为未知而重置成明文（安全降级）。
/// 仅「HTTPS · 跳过校验」按系统证书校验处理并告警；保存路径仍严格校验。
fn sanitize_north_tls_opts(name: &str, opts: &mut serde_json::Value) {
    let Some(obj) = opts.as_object_mut() else {
        return;
    };
    if let Some(mqtt) = obj.get_mut("MQTT").and_then(|v| v.as_object_mut()) {
        /* 旧「证书」认证拆成「TLS 双向 + 匿名」，与前端 normFwProtoOpts 迁移口径一致；
        否则后端 validate_all 会把 auth="证书" 判为非法，导致存量配置升级后无法加载 */
        if mqtt.get("auth").and_then(|v| v.as_str()) == Some("证书") {
            mqtt.insert(
                "auth".to_string(),
                serde_json::Value::String("匿名".to_string()),
            );
            mqtt.insert(
                "tls".to_string(),
                serde_json::Value::String("TLS 双向".to_string()),
            );
            tracing::debug!(
                target = %name,
                old_auth = "证书",
                new_auth = "匿名",
                new_tls = "TLS 双向",
                "北向目标 MQTT 旧认证标签「证书」加载时迁移为 TLS 双向 + 匿名"
            );
        }
        if let Some(serde_json::Value::String(auth)) = mqtt.get_mut("auth") {
            let mapped = match auth.as_str() {
                "" | "不认证" => Some("匿名"),
                _ => None,
            };
            if let Some(new_auth) = mapped {
                let old = auth.clone();
                *auth = new_auth.to_string();
                tracing::debug!(
                    target = %name,
                    old_auth = %old,
                    new_auth = %new_auth,
                    "北向目标 MQTT 旧认证标签加载时归一"
                );
            }
        }
        if let Some(serde_json::Value::String(label)) = mqtt.get_mut("tls") {
            let mapped = match label.as_str() {
                "TLS" => Some("TLS 单向"),
                "" | "关闭" => Some("不加密"),
                _ => None,
            };
            if let Some(new_label) = mapped {
                let old = label.clone();
                *label = new_label.to_string();
                tracing::debug!(
                    target = %name,
                    old_tls = %old,
                    new_tls = %new_label,
                    "北向目标 MQTT 旧 TLS 标签加载时归一"
                );
            }
        }
    }
    if let Some(webhook) = obj.get_mut("Webhook").and_then(|v| v.as_object_mut()) {
        if let Some(serde_json::Value::String(auth)) = webhook.get_mut("auth") {
            let mapped = match auth.as_str() {
                "" | "无认证" | "不认证" => Some("匿名"),
                _ => None,
            };
            if let Some(new_auth) = mapped {
                let old = auth.clone();
                *auth = new_auth.to_string();
                tracing::debug!(
                    target = %name,
                    old_auth = %old,
                    new_auth = %new_auth,
                    "北向目标 Webhook 旧认证标签加载时归一"
                );
            }
        }
        if let Some(serde_json::Value::String(label)) = webhook.get_mut("tls") {
            let old = label.clone();
            let mapped = match label.as_str() {
                "HTTPS" => Some("HTTPS · 校验证书"),
                "HTTPS · 跳过校验" => Some("HTTPS · 校验证书"),
                "HTTP" | "关闭" | "不加密" => Some("HTTP（不加密）"),
                _ => None,
            };
            if let Some(new_label) = mapped {
                *label = new_label.to_string();
                if old == "HTTPS · 跳过校验" {
                    tracing::warn!(
                        target = %name,
                        old_tls = %old,
                        "北向目标 Webhook TLS 选项不支持跳过校验，加载时按 HTTPS 系统证书校验处理"
                    );
                } else {
                    tracing::debug!(
                        target = %name,
                        old_tls = %old,
                        new_tls = %new_label,
                        "北向目标 Webhook 旧 TLS 标签加载时归一"
                    );
                }
            }
        }
    }
}

fn sanitize_legacy_north_tls_labels(cfg: &mut GatewayConfig) {
    for t in cfg.north_targets.iter_mut() {
        let name = t.name.clone();
        sanitize_north_tls_opts(&name, &mut t.opts);
    }
    for p in cfg.north_presets.iter_mut() {
        let name = p.name.clone();
        sanitize_north_tls_opts(&name, &mut p.opts);
    }
}

/// 存量仅启用 Webhook 目标的配置若目标 `clientId` 留空，旧版本运行时会沿用遗留的
/// `mqtt.gateway_id` 作为 gwId；新映射只在存在启用 MQTT 目标时继承，加载时把旧值
/// 回填到首个启用 Webhook 目标的 `clientId`，避免升级后 gwId 静默变成 `gateway`。
fn sanitize_legacy_north_gateway_id(cfg: &mut GatewayConfig) {
    if cfg.north_targets.iter().any(|t| t.on && t.proto == "MQTT") {
        return;
    }
    let legacy = cfg.mqtt.gateway_id.trim().to_string();
    if legacy.is_empty() {
        return;
    }
    let Some(idx) = cfg
        .north_targets
        .iter()
        .position(|t| t.on && t.proto == "Webhook")
    else {
        return;
    };
    let target = &mut cfg.north_targets[idx];
    let Some(opts) = target.opts.as_object_mut() else {
        return;
    };
    if !opts.contains_key("Webhook") {
        opts.insert("Webhook".to_string(), serde_json::json!({}));
    }
    let Some(webhook) = opts.get_mut("Webhook").and_then(|v| v.as_object_mut()) else {
        return;
    };
    let explicit = webhook
        .get("clientId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if !explicit.is_empty() {
        return;
    }
    webhook.insert(
        "clientId".to_string(),
        serde_json::Value::String(legacy.clone()),
    );
    tracing::info!(
        target = %target.name,
        legacy_gateway_id = %legacy,
        "存量 Webhook 网关标识回填到目标 clientId，避免升级后 gwId 变化"
    );
}

/// 存量北向目标的批量上送周期兜底：新版本开始把 `north_targets[].send.ptCycle`
/// 映射到 `mqtt.publish_interval`，但旧界面保存的 `ptCycle`（常见默认 5s）此前从未生效，
/// 可能与现有点位/设备采集周期冲突。磁盘加载 / 热重载时若映射后触发周期冲突，保留
/// 原有 `mqtt.publish_interval` 并告警，避免升级后因 legacy 字段直接起不来；
/// Web 保存路径仍由 `validate_all` 严格拒绝冲突配置。
fn sanitize_legacy_north_cycle(cfg: &mut GatewayConfig, prev_interval: u64) {
    if !cfg.north_publish_enabled() || cfg.mqtt.publish_interval == prev_interval {
        return;
    }
    if cfg.validate_cycle_conflict().is_err() {
        tracing::warn!(
            "north target send.ptCycle={}s 与点位/设备采集周期冲突，加载时保留原 mqtt.publish_interval={}s；请在北向配置页调大「批量上送周期」",
            cfg.mqtt.publish_interval,
            prev_interval
        );
        cfg.mqtt.publish_interval = prev_interval;
    }
}

/// 原子写入：tmp + fsync + rename，失败清理。
///
/// 设计要点：
/// - 临时文件名带 nanos 时间戳 + pid，避免同进程并发保存冲突。
/// - 写入完成后 `sync_all()` 强制刷盘，保证 rename 后文件内容已落盘（防断电丢数据）。
/// - rename 在同一文件系统上是原子的（POSIX/NTFS），读者要么看到旧版本，要么看到完整新版本。
/// - Windows 上目标文件被并发读取 / 杀毒 / 索引器短暂持有句柄时，替换会返回
///   `ERROR_ACCESS_DENIED` / `ERROR_SHARING_VIOLATION`；这是瞬时失败，短暂重试即可（见 `rename_replace`）。
/// - rename 失败时清理 tmp（best-effort，清理失败仅 warn 不影响返回错误）。
pub(super) fn atomic_write(target: &Path, data: &[u8]) -> GatewayResult<()> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let parent = target.parent().ok_or_else(|| {
        GatewayError::Config(format!(
            "config target path has no parent: {}",
            target.display()
        ))
    })?;

    // 构造唯一 tmp 文件名：<target_filename>.tmp.<pid>.<nanos>.<seq>
    //
    // Bug T13: 追加进程内单调递增序号。仅 `<pid>.<nanos>` 在并发 `save()` 下可能
    // 碰撞（见 TMP_SEQ 注释），导致 tmp 路径冲突、rename 失败或残留 tmp 文件。
    let file_name = target.file_name().and_then(|n| n.to_str()).ok_or_else(|| {
        GatewayError::Config(format!(
            "config target has invalid filename: {}",
            target.display()
        ))
    })?;
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!("{}.tmp.{}.{}.{}", file_name, pid, nanos, seq));

    // 1. 写入 tmp（写 + fsync 一起，任何步骤失败都清理 tmp）。
    let write_result: std::io::Result<()> = (|| {
        // Bug C5: config.json 含（加密后的）凭据，必须 0600。
        // r15-CFG1: 原实现 `File::create` 先以默认 0644 建档再 chmod 0600，
        // 两者之间存在竞态窗口（同机其它用户可短暂读到含凭据的临时文件）。
        // 改为**创建时即指定 0600**（OpenOptions::mode），窗口消失。
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path)?;
        f.write_all(data)?;
        // fsync：确保数据落盘再 rename，防止断电后看到 0 长度文件
        f.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_result {
        // 写入失败：清理 tmp，保留旧目标文件不动。
        let _ = fs::remove_file(&tmp_path);
        return Err(GatewayError::Config(format!(
            "write config tmp {} failed: {}",
            tmp_path.display(),
            e
        )));
    }

    // 2. rename 原子替换
    if let Err(e) = rename_replace(&tmp_path, target) {
        // rename 失败：清理 tmp，保留旧目标文件。
        let _ = fs::remove_file(&tmp_path);
        return Err(GatewayError::Config(format!(
            "rename {} -> {} failed: {}",
            tmp_path.display(),
            target.display(),
            e
        )));
    }

    Ok(())
}

/// rename 替换目标文件。
///
/// POSIX 下 rename 覆盖是原子的，直接调用即可。Windows 的 `MoveFileEx` 在目标文件
/// 被其它句柄打开（并发读取、杀毒扫描、索引器）时会瞬时返回
/// `ERROR_ACCESS_DENIED (5)` / `ERROR_SHARING_VIOLATION (32)`；并发 `save()` 时
/// 读者刚打开旧文件就可能撞上。这类失败重试几十毫秒即可恢复，不应直接上报给
/// 现场造成「保存失败」。其它错误（路径不存在、跨卷等）不重试。
///
/// 下面的重试 + `thread::sleep` **只在 Windows 开发机编译生效**；生产网关是
/// Linux，走的是原子 `rename`，不进入重试分支，因此不会占用 tokio worker。
fn rename_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::io::ErrorKind;
        const ATTEMPTS: u32 = 6;
        let mut last_error = None;
        for attempt in 1..=ATTEMPTS {
            match fs::rename(from, to) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    let retryable = matches!(
                        e.kind(),
                        ErrorKind::PermissionDenied | ErrorKind::WouldBlock
                    );
                    if !retryable || attempt == ATTEMPTS {
                        return Err(e);
                    }
                    last_error = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            }
        }
        Err(last_error.unwrap_or_else(|| std::io::Error::other("rename retry exhausted")))
    }

    #[cfg(not(windows))]
    {
        fs::rename(from, to)
    }
}

#[cfg(test)]
mod tests;
