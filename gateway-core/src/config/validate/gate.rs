//! 启停期配置门禁：`GatewayConfig::validate_all` 及其交叉规则。
//!
//! 这里是 fail-fast 的唯一入口——加载配置、保存配置、连接设备前均以「有错误即拒绝」
//! 处理。Web 侧的只读体检报告见 [`super::report`]，两者共享同一批规则。

use validator::ValidationErrors;

use crate::config::{BusConfig, GatewayConfig, MqttConfig, PointConfig};

use super::field::{uses_numeric_decode, validate_byte_order};
use super::point_rules::{cjt188_di_len_for_bus, point_semantic_errors, PointRuleContext};

/// 递归展开 validator 的错误树（含嵌套结构体 `Struct` 与列表 `List`），
/// 输出 `路径: 消息` 形式的可读错误列表。
///
/// 需要递归的原因见 [`GatewayConfig::validate_all`]：`field_errors()` 只返回叶子
/// `Field` 错误，会丢弃 `#[validate(nested)]` 产生的嵌套错误。
fn collect_validation_errors(errors: &ValidationErrors, prefix: &str, out: &mut Vec<String>) {
    use validator::ValidationErrorsKind;
    for (field, kind) in errors.errors() {
        let path = if prefix.is_empty() {
            (*field).to_string()
        } else {
            format!("{}.{}", prefix, field)
        };
        match kind {
            ValidationErrorsKind::Field(errs) => {
                for e in errs {
                    let msg = match &e.message {
                        Some(m) => m.to_string(),
                        None => e.code.to_string(),
                    };
                    out.push(format!("{}: {}", path, msg));
                }
            }
            ValidationErrorsKind::Struct(inner) => collect_validation_errors(inner, &path, out),
            ValidationErrorsKind::List(map) => {
                for (idx, inner) in map {
                    collect_validation_errors(inner, &format!("{}[{}]", path, idx), out);
                }
            }
        }
    }
}

impl GatewayConfig {
    /// 校验所有点位/设备的 Modbus slave_id（合法范围 1~247）
    pub fn validate_slave_ids(&self) -> Result<(), validator::ValidationError> {
        for p in &self.points {
            if p.protocol.eq_ignore_ascii_case("modbus") {
                if let Some(id) = p.slave_id {
                    if !(1..=247).contains(&id) {
                        let mut err = validator::ValidationError::new("invalid_modbus_slave_id");
                        err.message = Some(
                            format!(
                                "point '{}': modbus slave_id must be 1..=247, got {}",
                                p.id, id
                            )
                            .into(),
                        );
                        return Err(err);
                    }
                }
            }
        }
        if let Some(devices) = &self.devices {
            for d in devices {
                if d.protocol.eq_ignore_ascii_case("modbus") {
                    if let Some(id) = d.slave_id {
                        if !(1..=247).contains(&id) {
                            let mut err =
                                validator::ValidationError::new("invalid_modbus_slave_id");
                            err.message = Some(
                                format!(
                                    "device '{}': modbus slave_id must be 1..=247, got {}",
                                    d.name, id
                                )
                                .into(),
                            );
                            return Err(err);
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// 统一验证入口——聚合 validator 校验与 slave_id 校验，一次性返回所有错误。
    pub fn validate_all(&self) -> Result<(), Vec<String>> {
        use validator::Validate;
        let mut errors: Vec<String> = Vec::new();

        if let Err(ve) = self.validate() {
            // D1: 必须递归展开错误树。validator 的 `field_errors()` 只返回叶子 `Field` 错误，
            // 会丢弃 `#[validate(nested)]` 生成的 `Struct`（单结构体）与 `List`（Vec）错误，
            // 导致 buses/points/mqtt 的嵌套校验被静默忽略（fail-fast 失效）。
            collect_validation_errors(&ve, "", &mut errors);
        }
        // V-1 / V-5：validator 0.18 未给 `Option<T>` 实现 `Validate`，
        // `#[validate(nested)]` 无法用于 `Option<Vec<DeviceConfig>>`，
        // 必须手动展开，否则 DeviceConfig.protocol 校验永不生效。
        if let Some(devices) = &self.devices {
            for (i, d) in devices.iter().enumerate() {
                if let Err(ve) = d.validate() {
                    collect_validation_errors(&ve, &format!("devices[{i}]"), &mut errors);
                }
                // 设备必填标识：展开点位 ID 依赖 name，模板/bus 为空会在展开或调度期
                // 才报错；表计设备通信地址还需为纯数字 BCD（与手工表计点位同口径）。
                if d.name.trim().is_empty() {
                    errors.push(format!("devices[{i}].name 不能为空"));
                }
                if d.template.trim().is_empty() {
                    errors.push(format!("devices[{i}].template 不能为空"));
                }
                if d.bus.trim().is_empty() {
                    errors.push(format!("devices[{i}].bus 不能为空"));
                }
                if super::meter_di::is_meter_protocol(&d.protocol) {
                    if let Some(msg) =
                        super::meter_di::meter_address_format_error(&d.protocol, &d.address)
                    {
                        errors.push(format!("devices[{i}] ({}) {msg}", d.name));
                    }
                }
                // 设备级 byte_order 覆盖同样只对数值解码族有意义（字段级校验
                // 拿不到 protocol，故下沉到这里做门控）。
                if uses_numeric_decode(&d.protocol) {
                    if let Some(bo) = d
                        .byte_order
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if let Err(e) = validate_byte_order(bo) {
                            let detail = e
                                .message
                                .map(|m| m.to_string())
                                .unwrap_or_else(|| "应为 ABCD/DCBA/CDAB/BADC".to_string());
                            errors.push(format!(
                                "devices[{i}] ({}) byte_order '{}' 非法：{}",
                                d.name, bo, detail
                            ));
                        }
                    }
                }
            }
        }
        // 上报策略语义校验：全局默认策略；点位显式策略由点位规则聚合器统一校验。
        errors.extend(
            self.reporting
                .default_policy
                .semantic_errors("reporting.default_policy"),
        );
        // P0-3：`BusConfig.opcua` 为 `Option<OpcUaClientConfig>`，validator 0.18 不为
        // `Option<T>` 实现 `Validate`，`#[validate(nested)]` 不生效，必须手动展开；
        // 另补跨字段语义校验（auth 与 username/password、策略与模式/证书的配套关系）。
        for (i, bus) in self.buses.iter().enumerate() {
            if let Some(opcua) = &bus.opcua {
                if let Err(ve) = opcua.validate() {
                    collect_validation_errors(&ve, &format!("buses[{i}].opcua"), &mut errors);
                }
                if let Some(msg) = opcua.semantic_error() {
                    errors.push(format!("buses[{i}] ({}) opcua: {}", bus.port_name, msg));
                }
            }
        }
        if let Err(e) = self.validate_slave_ids() {
            errors.push(e.to_string());
        }
        if let Err(msgs) = self.validate_cycle_conflict() {
            errors.extend(msgs);
        }
        if let Err(msgs) = self.validate_extended() {
            errors.extend(msgs);
        }
        errors.extend(self.validate_point_id_uniqueness());
        errors.extend(self.validate_global_identity());
        // 队列行数上限：范围 + 与背压/容量压力阈值的顺序（阈值定义在队列内核）
        errors.extend(self.queue.semantic_errors());
        errors.extend(self.logging.semantic_errors());
        errors.extend(crate::config::validate_alarm_rules(&self.alarm_rules));
        errors.extend(self.validate_virtual_points());
        errors.extend(crate::config::validate_north_targets(&self.north_targets));
        errors.extend(crate::config::validate_north_presets(&self.north_presets));
        // `web` 是可省略分节，validator 0.18 无法对 `Option<T>` 做嵌套校验
        if let Some(web) = &self.web {
            errors.extend(web.config_errors());
        }
        // `webhook` 同为可省略分节，且字段无 `#[validate]`：在此做启停期语义校验。
        if let Some(webhook) = &self.webhook {
            errors.extend(webhook.semantic_errors());
        }
        if let Some(telemetry) = &self.telemetry {
            errors.extend(telemetry.semantic_errors());
        }
        // 附加发布主题的元素不参与 validator 嵌套校验，逐个补校验。
        errors.extend(self.mqtt.extra_topic_errors());
        errors.extend(self.mqtt.protocol_version_errors());
        errors.extend(self.mqtt.session_expiry_errors());

        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors)
        }
    }

    /// 虚拟点位配置校验：API 写路径已做公式编译，但手工编辑 `config.json`、整份
    /// `POST /api/config`、版本回滚都会绕过它。这里补齐公式语法、id/name/unit/
    /// decimals 与 id 唯一性（含与手工点位撞名），避免坏配置静默进入运行态。
    fn validate_virtual_points(&self) -> Vec<String> {
        let mut errs: Vec<String> = Vec::new();
        let Some(vps) = &self.virtual_points else {
            return errs;
        };
        let mut seen: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for (i, vp) in vps.iter().enumerate() {
            if vp.id.trim().is_empty() {
                errs.push(format!("virtual_points[{i}].id 不能为空"));
            } else if let Some(first) = seen.insert(vp.id.as_str(), i) {
                errs.push(format!(
                    "virtual_points[{i}] id \"{}\" 与 virtual_points[{first}] 重复：虚拟点位 id 必须唯一",
                    vp.id
                ));
            }
            if vp.name.trim().is_empty() {
                errs.push(format!("virtual_points[{i}] ({}) name 不能为空", vp.id));
            }
            if vp.formula.trim().is_empty() {
                errs.push(format!("virtual_points[{i}] ({}) formula 不能为空", vp.id));
            } else if let Err(e) = crate::pipeline::vformula::compile(&vp.formula) {
                errs.push(format!(
                    "virtual_points[{i}] ({}) formula '{}' 非法：{}",
                    vp.id, vp.formula, e
                ));
            }
            if let Err(msg) = crate::config::validate_unit(&vp.unit) {
                errs.push(format!(
                    "virtual_points[{i}] ({}) unit '{}' 非法：{}",
                    vp.id, vp.unit, msg
                ));
            }
            if vp.decimals > crate::config::MAX_VIRTUAL_POINT_DECIMALS {
                errs.push(format!(
                    "virtual_points[{i}] ({}) decimals {} 超出上限 {}",
                    vp.id,
                    vp.decimals,
                    crate::config::MAX_VIRTUAL_POINT_DECIMALS
                ));
            }
        }
        errs.extend(validate_virtual_point_id_collisions(vps, &self.points));
        errs
    }

    /// 点位 id 必须全局唯一：队列去重索引是 `(point_id, timestamp)`（不含 device_id），
    /// 采集侧又用 `HashMap<point_id, DataPoint>` 跨设备分组记账。两个同 id 点位会在
    /// 同一批次互相覆盖，且配置层此前完全不校验——`POST /api/config`、
    /// 手工编辑 config.json 两条路径都能写入重复 id。
    fn validate_point_id_uniqueness(&self) -> Vec<String> {
        let mut errs = Vec::new();
        let mut seen: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for (i, p) in self.points.iter().enumerate() {
            if let Some(first) = seen.insert(p.id.as_str(), i) {
                errs.push(format!(
                    "points[{i}] id \"{}\" 与 points[{first}] 重复：点位 id 必须全局唯一",
                    p.id
                ));
            }
        }
        errs
    }

    /// 全局标识唯一性：总线 port_name / 设备 id / 设备 name。
    ///
    /// 运行期总线按 port_name 建 HashMap（重复会被静默覆盖），设备删除按 id 全量匹配，
    /// 设备名参与模板展开点位 ID。这些是运行期静默覆盖/丢数据来源，必须与体检同口径
    /// 进入启动/保存门禁（其余历史兼容项仍只在只读体检中提示）。
    fn validate_global_identity(&self) -> Vec<String> {
        let mut errs = Vec::new();
        let mut ports: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        for (i, b) in self.buses.iter().enumerate() {
            let port = b.port_name.trim();
            if port.is_empty() {
                continue;
            }
            if let Some(&first) = ports.get(port) {
                errs.push(format!(
                    "buses[{i}].port_name \"{port}\" 与 buses[{first}] 重复：运行时按 port_name 建表会静默覆盖其中一条"
                ));
            } else {
                ports.insert(port, i);
            }
        }
        if let Some(devices) = &self.devices {
            let mut ids: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
            let mut names: std::collections::HashMap<&str, usize> =
                std::collections::HashMap::new();
            for (i, d) in devices.iter().enumerate() {
                let id = d.id.trim();
                if !id.is_empty() {
                    if let Some(&first) = ids.get(id) {
                        errs.push(format!(
                            "devices[{i}].id \"{id}\" 与 devices[{first}] 重复：删除/更新按 id 匹配会误伤另一台设备"
                        ));
                    } else {
                        ids.insert(id, i);
                    }
                }
                let name = d.name.trim();
                if !name.is_empty() {
                    if let Some(&first) = names.get(name) {
                        errs.push(format!(
                            "devices[{i}].name \"{name}\" 与 devices[{first}] 重复：模板展开的点位 ID 会冲突"
                        ));
                    } else {
                        names.insert(name, i);
                    }
                }
            }
        }
        errs
    }

    /// 细粒度扩展校验：覆盖原 validate_* 函数未触及的字段
    ///
    /// 包含：
    /// - MQTT broker URL 合法性（scheme/host 非空，仅 mqtt/mqtts/ws/wss）
    /// - NTP server 非空 + 长度上限
    /// - 采集 interval 合理范围（1..=86400s，避免过载或长期空跑）
    /// - Modbus register_count 上限（单次最多 125 寄存器）
    fn validate_extended(&self) -> Result<(), Vec<String>> {
        let mut errs: Vec<String> = Vec::new();

        // MQTT broker URL 校验
        if self.mqtt.enabled {
            let url = self.mqtt.broker.trim();
            if url.is_empty() {
                errs.push("mqtt.broker 不能为空".to_string());
            } else {
                // 必须与 north/mqtt/broker.rs::parse_broker 支持的 scheme 一致。
                // 曾经的列表只有 mqtt/mqtts/ws/wss，导致运行时明明支持、
                // 出厂 config.json 里也用着的 tcp:// 与 tls:// 在门禁期被误判为非法：
                // mqtt.enabled 一打开就启动失败（示例配置默认关闭，问题被掩盖）。
                let scheme_ok = ["mqtt://", "mqtts://", "tls://", "tcp://", "ws://", "wss://"]
                    .iter()
                    .any(|s| url.starts_with(s))
                    // 兼容历史配置：直接写 host[:port]，parse_broker 按 tcp://1883 处理。
                    // 含 "://" 但不匹配上面白名单的（如 http://）仍要拒绝；空串也拒绝。
                    || (!url.trim().is_empty() && !url.contains("://"));
                if !scheme_ok {
                    errs.push(format!(
                        "mqtt.broker 协议非法（必须为 mqtt/mqtts/tls/tcp/ws/wss）: {}",
                        url
                    ));
                }
                // 长度上限（防止配置错误导致的内存爆炸）
                if url.len() > 512 {
                    errs.push(format!("mqtt.broker 长度 {} 超过 512 字符", url.len()));
                }
                // broker URL 不能含空白/控制字符（否则会拼出畸形 URL，连接错误难以定位）
                if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
                    errs.push(format!(
                        "mqtt.broker 不能包含空白或控制字符，当前 \"{url}\""
                    ));
                }
            }
            // compression 运行期只识别 "gzip"（前端不压缩发 "不压缩"）：
            // 白名单拒绝其它值，避免配置看似开启压缩实际静默未压缩。
            if let Some(comp) = self.mqtt.compression.as_deref() {
                if !matches!(comp, "" | "不压缩" | "gzip") {
                    errs.push(format!(
                        "mqtt.compression 取值非法：\"{comp}\"（仅支持 不压缩 / gzip）"
                    ));
                }
            }
            // publish_interval 范围（1..=86400s）
            if self.mqtt.publish_interval == 0 || self.mqtt.publish_interval > 86400 {
                errs.push(format!(
                    "mqtt.publish_interval {} 超出合理范围 [1, 86400]",
                    self.mqtt.publish_interval
                ));
            }
            // ack_timeout_secs=0 会让每条 QoS1 消息立刻判定超时（`timeout(0, rx)`），
            // 上行彻底卡死但配置无任何报错；keep_alive 此前只有运行期兜底。
            // 与 north/mqtt/connection.rs 的运行期口径对齐，在配置期拦截。
            if let Some(ack) = self.mqtt.ack_timeout_secs {
                if ack == 0 || ack > 3600 {
                    errs.push(format!(
                        "mqtt.ack_timeout_secs {} 超出合理范围 [1, 3600]（0 会让每条消息立即判定超时）",
                        ack
                    ));
                }
            }
            if let Some(keep) = self.mqtt.keep_alive {
                if !(5..=3600).contains(&keep) {
                    errs.push(format!("mqtt.keep_alive {} 超出合理范围 [5, 3600]", keep));
                }
            }
            // TLS 配置诚实性：`insecure_skip_verify` 未实现（rumqttc 的
            // `TlsConfiguration::Simple` 无法关闭服务器证书校验，旧实现只打
            // 一行 error 日志），若静默接受会让现场误以为「已跳过校验」而实际
            // 仍严格校验，排障方向完全错误。故在配置期直接拒绝。
            if self
                .mqtt
                .tls
                .as_ref()
                .map(|t| t.insecure_skip_verify)
                .unwrap_or(false)
            {
                errs.push(
                    "mqtt.tls.insecure_skip_verify=true 不受支持（该字段不会真正跳过 \
                     证书校验，只有日志提示）。请改用 mqtt.tls.ca_cert_path 指定 \
                     broker 的自签/私有 CA。"
                        .to_string(),
                );
            }
            // 自定义 CA / 客户端证书只在加密链路（tls/mqtts/wss）有意义；
            // 明文 scheme 下配置它们会被静默忽略，同样是撒谎。
            if let Some(tls) = &self.mqtt.tls {
                let encrypted = ["tls://", "mqtts://", "wss://"]
                    .iter()
                    .any(|s| url.starts_with(s));
                if !encrypted && tls.ca_cert_path.is_some() {
                    errs.push(format!(
                        "mqtt.broker={} 为明文链路，mqtt.tls 配置不会生效；请改用 \
                         tls/mqtts/wss",
                        url
                    ));
                }
            }
        }

        // NTP 配置校验（self.ntp 为 Option<NtpConfig>）
        if let Some(ntp) = &self.ntp {
            if !ntp.server.is_empty() {
                if ntp.server.trim().is_empty()
                    || ntp
                        .server
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                {
                    errs.push(format!(
                        "ntp.server 不能为纯空白或包含空白/控制字符，当前 \"{}\"",
                        ntp.server
                    ));
                }
                if ntp.server.len() > 256 {
                    errs.push(format!(
                        "ntp.server 长度 {} 超过 256 字符",
                        ntp.server.len()
                    ));
                }
                if ntp.sync_interval == 0 || ntp.sync_interval > 86400 {
                    errs.push(format!(
                        "ntp.sync_interval {} 超出合理范围 [1, 86400]",
                        ntp.sync_interval
                    ));
                }
            }
        }

        // 设备模板 interval 范围校验
        if let Some(devices) = &self.devices {
            for d in devices {
                if let Some(interval) = d.interval {
                    if interval == 0 || interval > 86400 {
                        errs.push(format!(
                            "device '{}' interval {} 超出合理范围 [1, 86400]",
                            d.name, interval
                        ));
                    }
                }
            }
        }

        // 点位级别语义校验统一走 `point_semantic_errors`（手工/展开/模板/API 单一来源）。
        // `include_field_validators=false`：timeout/scale/ct_ratio/pt_ratio 已由
        // `PointConfig` 的字段级 validator 覆盖，避免同一条错误重复上报。
        for p in &self.points {
            let ctx = PointRuleContext {
                cjt188_di_digits_len: cjt188_di_len_for_bus(&p.protocol, &p.bus, &self.buses),
                include_field_validators: false,
            };
            errs.extend(
                point_semantic_errors(p, &ctx)
                    .into_iter()
                    .map(|msg| format!("point '{}' {msg}", p.id)),
            );
        }

        // 总线统一变体字段校验（决策表 #24）：取值按 protocol 限定。
        for b in &self.buses {
            if let Some(v) = b
                .variant
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let v_lc = v.to_ascii_lowercase();
                // 变体规格唯一来源：`domain::protocol_variants`（与协议注册表共用同一组常量）。
                let allowed: Vec<&str> = crate::domain::protocol_variants(&b.protocol)
                    .iter()
                    .map(|(value, _)| *value)
                    .collect();
                if !allowed.contains(&v_lc.as_str()) {
                    // Modbus 专属提示：实测用户配 Modbus TCP 时自然会写 variant:"tcp"，
                    // 但 TCP 由 bus.tcp_addr 隐式选择，variant 只管串口 rtu/ascii，
                    // 报错里必须指出正路，否则用户无从修正。
                    let hint = if b.protocol.eq_ignore_ascii_case("modbus") {
                        "（TCP 传输由 bus.tcp_addr 字段选择，variant 仅用于串口模式）"
                    } else {
                        ""
                    };
                    if allowed.is_empty() {
                        errs.push(format!(
                            "bus '{}' protocol '{}' variant '{}' 非法：该协议无变体概念，variant 应为空{}",
                            b.port_name, b.protocol, v, hint
                        ));
                    } else {
                        errs.push(format!(
                            "bus '{}' protocol '{}' variant '{}' 非法，应为 {:?}{}",
                            b.port_name, b.protocol, v, allowed, hint
                        ));
                    }
                }
            }
            // IEC104 公共地址字节数只允许 1 或 2（决策表 #28）。
            if let Some(n) = b.asdu_addr_len {
                if n != 1 && n != 2 {
                    errs.push(format!(
                        "bus '{}' asdu_addr_len {} 非法，应为 1 或 2",
                        b.port_name, n
                    ));
                }
            }
        }

        if errs.is_empty() {
            Ok(())
        } else {
            Err(errs)
        }
    }

    /// 是否存在启用的北向通道（MQTT 或 Webhook）。
    ///
    /// 上报周期（`mqtt.publish_interval`）由生效的北向目标写入并驱动策略节拍，
    /// 与具体走哪条通道无关；周期冲突校验必须按该口径判断。
    pub fn north_publish_enabled(&self) -> bool {
        self.mqtt.enabled || self.webhook.as_ref().is_some_and(|w| w.enabled)
    }

    /// 校验南向采集周期 < 北向上报周期。
    ///
    /// 上报周期（`mqtt.publish_interval`）是周期上报/周期合并的统一节拍，
    /// 采集周期必须严格小于它，否则周期内可能没有新样本可上报。
    pub fn validate_cycle_conflict(&self) -> Result<(), Vec<String>> {
        if !self.north_publish_enabled() {
            return Ok(());
        }
        let north = self.mqtt.publish_interval;
        let mut conflicts: Vec<String> = Vec::new();
        for p in &self.points {
            // 停用点位不参与采集，不应阻断「先停用、再逐步调整」的运维流程。
            if !p.enabled {
                continue;
            }
            if p.interval >= north {
                conflicts.push(format!(
                    "point {} (id={}) 采集周期 {}s >= 北向周期 {}s，应 < 北向周期",
                    p.name.as_ref().unwrap_or(&p.id),
                    p.id,
                    p.interval,
                    north
                ));
            }
        }
        if let Some(devices) = &self.devices {
            for dev in devices {
                if let Some(interval) = dev.interval {
                    if interval >= north {
                        conflicts.push(format!(
                            "device {} (id={}) 模板采集周期 {}s >= 北向周期 {}s，应 < 北向周期",
                            dev.name, dev.id, interval, north
                        ));
                    }
                }
            }
        }
        if conflicts.is_empty() {
            Ok(())
        } else {
            Err(conflicts)
        }
    }
}

/// 虚拟点位 id 与物理点位（手工点位 / 模板展开点位）撞名校验。
///
/// 虚拟点位派生出的 `DataPoint` 与采集点位共用同一批 `point_id` 键进入队列/实时
/// 总线/北向上报；撞名会在同批次互相覆盖或产生重复行。`validate_all` 只能比对
/// `cfg.points`，模板展开点位需由保存/启动路径把展开结果传进来再查一次。
pub fn validate_virtual_point_id_collisions(
    virtual_points: &[crate::config::VirtualPoint],
    physical_points: &[PointConfig],
) -> Vec<String> {
    let mut errs = Vec::new();
    let physical: std::collections::HashSet<&str> =
        physical_points.iter().map(|p| p.id.as_str()).collect();
    for (i, vp) in virtual_points.iter().enumerate() {
        if physical.contains(vp.id.as_str()) {
            errs.push(format!(
                "virtual_points[{i}] id \"{}\" 与物理点位 id 重复：虚拟点位与采集点位必须使用不同 id",
                vp.id
            ));
        }
    }
    errs
}

/// 展开后点位的跨源校验：手工点位 + 设备模板展开点位。
///
/// `validate_all` 只遍历 `cfg.points`，看不到模板库展开结果；而展开点位会直接
/// 进入运行态（scheduler / 队列 / 实时总线都以 `point_id` 为键）。保存路径与
/// 启动路径必须对**展开后的全集**再跑一遍：
///
/// 1. `point_id` 全局唯一（跨「手工点位 ↔ 模板点位」；同源内部重复已被
///    [`GatewayConfig::validate_all`] 拦截）；
/// 2. 模板点位的采集周期 < 北向上报周期（停用点位不采集，跳过）；
/// 3. `snapshot` 模式下模板点位的聚合窗口 >= 北向上报周期，否则同周期内多个
///    聚合结果会被折叠成一条而静默丢失。
///
/// `manual_count` 传入 `cfg.points.len()`：`points[..manual_count]` 的周期与
/// 聚合规则已在 `validate_all` 中校验过，此处只补模板展开部分，避免错误重复。
pub fn validate_expanded_points(
    points: &[PointConfig],
    manual_count: usize,
    mqtt: &MqttConfig,
    buses: &[BusConfig],
) -> Vec<String> {
    let mut errs: Vec<String> = Vec::new();

    let mut seen: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for (i, p) in points.iter().enumerate() {
        if let Some(first) = seen.insert(p.id.as_str(), i) {
            errs.push(format!(
                "point id \"{}\" 重复（第 {first} 与第 {i} 项，含设备模板展开）：点位 id 必须全局唯一",
                p.id
            ));
        }
    }

    // 模板展开点位与手工点位共用同一套点位语义规则（单一来源）。
    for p in points.iter().skip(manual_count) {
        let ctx = PointRuleContext {
            cjt188_di_digits_len: cjt188_di_len_for_bus(&p.protocol, &p.bus, buses),
            include_field_validators: true,
        };
        errs.extend(
            point_semantic_errors(p, &ctx)
                .into_iter()
                .map(|msg| format!("point '{}' {msg}（来自设备模板）", p.id)),
        );
    }

    if mqtt.enabled {
        let north = mqtt.publish_interval;
        for p in points.iter().skip(manual_count).filter(|p| p.enabled) {
            if p.interval >= north {
                errs.push(format!(
                    "point {} (id={}) 采集周期 {}s >= 北向周期 {}s，应 < 北向周期（来自设备模板）",
                    p.name.as_ref().unwrap_or(&p.id),
                    p.id,
                    p.interval,
                    north
                ));
            }
        }
    }

    errs
}

/// 展开后点位的跨源重复寻址校验（手工点位 ↔ 模板展开点位 / 展开点位之间）。
///
/// 仅检查涉及展开点位（下标 >= `manual_count`）的重复命中；纯手工点位重复仍由配置体检
/// 报告（其中表计历史重复 DI 按既有策略不阻断启动）。模板资料里的重复默认地址/DI
/// 已在模板校验拦过一次，但 `device.address_map` 覆盖可制造新的重复，必须在展开后补查。
pub fn validate_expanded_addressing(points: &[PointConfig], manual_count: usize) -> Vec<String> {
    super::report::point_dup_hits(points)
        .into_iter()
        .filter(|hit| hit.dup >= manual_count)
        .map(|hit| format!("{}：{}（含设备模板展开）", hit.field, hit.message))
        .collect()
}

/// F2：采集配置校验统一入口（合并总线 / 点位 / 校验三处入口）。
pub fn validate_collection_config(config: &GatewayConfig) -> Result<(), Vec<String>> {
    config.validate_all()
}

#[cfg(test)]
mod tests;
