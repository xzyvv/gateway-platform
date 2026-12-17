//! 启停期配置门禁：`GatewayConfig::validate_all` 及其交叉规则。
//!
//! 这里是 fail-fast 的唯一入口——加载配置、保存配置、连接设备前均以「有错误即拒绝」
//! 处理。Web 侧的只读体检报告见 [`super::report`]，两者共享同一批规则。

use validator::ValidationErrors;

use crate::config::GatewayConfig;

use super::field::uses_numeric_decode;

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
        // `#[validate(nested)]` 无法用于 `Option<Vec<DeviceConfig>>` / `Option<AggregationConfig>`，
        // 必须手动展开，否则 DeviceConfig.protocol 与聚合窗口校验永不生效。
        if let Some(devices) = &self.devices {
            for (i, d) in devices.iter().enumerate() {
                if let Err(ve) = d.validate() {
                    collect_validation_errors(&ve, &format!("devices[{i}]"), &mut errors);
                }
            }
        }
        for (i, p) in self.points.iter().enumerate() {
            if let Some(agg) = &p.aggregation {
                if let Err(ve) = agg.validate() {
                    collect_validation_errors(
                        &ve,
                        &format!("points[{i}].aggregation"),
                        &mut errors,
                    );
                }
            }
        }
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
        // OPC UA Server：`Option<OpcuaConfig>` 无法用 `#[validate(nested)]`，
        // 需手动调用语义校验（证书成对、用户唯一、endpoint 非空）。
        if let Some(opcua) = &self.opcua {
            if let Some(msg) = opcua.semantic_error() {
                errors.push(format!("opcua: {}", msg));
            }
        }
        if let Err(e) = self.validate_slave_ids() {
            errors.push(e.to_string());
        }
        if let Err(msgs) = self.validate_cycle_conflict() {
            errors.extend(msgs);
        }
        if let Err(msgs) = self.validate_snapshot_aggregation() {
            errors.extend(msgs);
        }
        if let Err(msgs) = self.validate_consumer_exclusivity() {
            errors.extend(msgs);
        }
        if let Err(msgs) = self.validate_extended() {
            errors.extend(msgs);
        }
        errors.extend(self.validate_convert_rules());
        errors.extend(self.validate_point_id_uniqueness());
        // 单位格式：只挡超长 / 控制字符 / 首尾空白，不做白名单（存量历史写法不能被拒）。
        errors.extend(self.validate_units());
        // 队列行数上限：范围 + 与背压/容量压力阈值的顺序（阈值定义在队列内核）
        errors.extend(self.queue.semantic_errors());
        errors.extend(self.logging.semantic_errors());
        errors.extend(crate::config::validate_alarm_rules(&self.alarm_rules));
        errors.extend(crate::config::validate_north_targets(&self.north_targets));
        errors.extend(crate::config::validate_north_presets(&self.north_presets));
        // `web` 是可省略分节，validator 0.18 无法对 `Option<T>` 做嵌套校验
        if let Some(web) = &self.web {
            errors.extend(web.config_errors());
        }

        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors)
        }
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

    /// 单位格式校验：只挡明确有害的值（超长 / 控制字符 / 首尾空白），不做白名单。
    ///
    /// 存量配置里存在 `kVar` / `m³` / `℃` 这类历史写法，按白名单拒绝会让网关起不来；
    /// 「不在推荐清单」只由配置体检给告警，见 `validate::report`。
    fn validate_units(&self) -> Vec<String> {
        let mut errs = Vec::new();
        for p in &self.points {
            if let Some(unit) = p.unit.as_deref() {
                if let Err(msg) = crate::config::validate_unit(unit) {
                    errs.push(format!(
                        "points[{}] ({}) unit: {msg}",
                        p.id,
                        p.name.as_deref().unwrap_or("<未命名>")
                    ));
                }
            }
        }
        errs
    }

    /// C1：协议转换规则 fail-closed 校验（规则体校验见 `ConvertRuleConfig::validate_rule`）。
    ///
    /// 这里补充「多条之间」的约束：id 全局唯一（HashMap 运行时按 id 记账，重复会串账）。
    /// 单条规则的 transform/scale/offset/enum_map 语义校验在规则自身完成。
    fn validate_convert_rules(&self) -> Vec<String> {
        let mut errs = Vec::new();
        let rules = self.convert_rules.as_deref().unwrap_or(&[]);
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for (i, r) in rules.iter().enumerate() {
            for e in r.validate_rule() {
                errs.push(format!("convert_rules[{i}].{}", e));
            }
            if !r.id.trim().is_empty() && !seen.insert(r.id.as_str()) {
                errs.push(format!("convert_rules[{i}].id \"{}\" 重复", r.id));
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
            }
            // publish_interval 范围（1..=86400s）
            if self.mqtt.publish_interval == 0 || self.mqtt.publish_interval > 86400 {
                errs.push(format!(
                    "mqtt.publish_interval {} 超出合理范围 [1, 86400]",
                    self.mqtt.publish_interval
                ));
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

        // 点位级别校验：interval 范围 + Modbus register_count 上限
        for p in &self.points {
            if p.interval == 0 || p.interval > 86400 {
                errs.push(format!(
                    "point '{}' interval {} 超出合理范围 [1, 86400]",
                    p.id, p.interval
                ));
            }
            if p.protocol.eq_ignore_ascii_case("modbus") {
                // V-4：Modbus 采集器只认 `address_num`（`address` 字符串不参与寻址），
                // 缺失时 `unwrap_or(0)` 会静默读 0 号寄存器——值与设备真实数据无关。
                if p.address_num.is_none() {
                    errs.push(format!(
                        "point '{}' 缺少 address_num：Modbus 寻址只读该字段，缺失会静默读取 0 号地址",
                        p.id
                    ));
                }
                if let Some(count) = p.register_count {
                    // Modbus 单次读取最多 125 寄存器（FC03/FC04 标准限制）
                    if count == 0 || count > 125 {
                        errs.push(format!(
                            "point '{}' register_count {} 超出 Modbus 单次读取范围 [1, 125]",
                            p.id, count
                        ));
                    }
                }
            }
            // V-4：数值解码族（modbus/mc/fins/dlt645/cjt188）的 data_type/byte_order
            // 必须能被解析器识别。旧实现非法值静默落进 None / Abcd —— data_type 走
            // `unwrap_or(U16)`、byte_order 走默认 ABCD，采集值「有数但全错」，且与设备
            // 离线难以区分。其它协议（iec104/s7comm/…）的 data_type 自带语义，不在此校验。
            if uses_numeric_decode(&p.protocol) {
                if let Some(dt) = p
                    .data_type
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if crate::config::point::parse_data_type(dt).is_none() {
                        errs.push(format!(
                            "point '{}' data_type '{}' 非法，应为 u16/i16/u32/i32/u64/i64/f32/f64（兼容 int16/uint16/float/double 等别名）",
                            p.id, dt
                        ));
                    }
                }
            }
            if let Some(bo) = p
                .byte_order
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if crate::config::point::parse_byte_order(bo).is_none() {
                    errs.push(format!(
                        "point '{}' byte_order '{}' 非法，应为 ABCD/DCBA/CDAB/BADC",
                        p.id, bo
                    ));
                }
            }
            // 功能码必须符合所属协议的语义。
            //
            // 旧实现把 Modbus 的白名单（1~6/15/16）套在所有协议上：DLT645 的
            // 写通信地址(0x0C=12)、写密码(0x0F=15) 与 CJT188 的写通信地址(0x15=21)
            // 全被判为非法配置，根本存不进去；反过来 Modbus 点位配上 DLT645 的
            // 控制码又会被静默写错。功能码的语义随协议而变，只能按协议分流校验
            // （字段级 `#[validate(custom)]` 拿不到 protocol，故放在结构级）。
            if let Some(fc) = p.function_code {
                if let Some(allowed) = crate::config::point::allowed_function_codes(&p.protocol) {
                    if !allowed.contains(&fc) {
                        errs.push(format!(
                            "point '{}' function_code {} 对协议 {} 非法（允许 {:?}）",
                            p.id, fc, p.protocol, allowed
                        ));
                    }
                }
            }
            // ROI-06（W-1）：写入上下限必须构成有效闭区间，否则所有写请求都会被拒。
            // 两个字段互相依赖，字段级校验拿不到对方，只能放在结构级。
            if let (Some(min), Some(max)) = (p.write_min, p.write_max) {
                if !min.is_finite() || !max.is_finite() {
                    errs.push(format!("point '{}' 写入上下限必须是有限数值", p.id));
                } else if min > max {
                    errs.push(format!(
                        "point '{}' 写入范围非法：write_min {} > write_max {}",
                        p.id, min, max
                    ));
                }
            }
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
                let allowed: &[&str] = match b.protocol.to_ascii_lowercase().as_str() {
                    "modbus" => &["rtu", "ascii"],
                    "dlt645" => &["1997", "2007"],
                    "cjt188" => &["2004", "2018"],
                    "fins" => &["tcp", "udp"],
                    "mc" => &["3e", "4e", "1e"],
                    _ => &[],
                };
                if !allowed.is_empty() && !allowed.contains(&v_lc.as_str()) {
                    // Modbus 专属提示：实测用户配 Modbus TCP 时自然会写 variant:"tcp"，
                    // 但 TCP 由 bus.tcp_addr 隐式选择，variant 只管串口 rtu/ascii，
                    // 报错里必须指出正路，否则用户无从修正。
                    let hint = if b.protocol.eq_ignore_ascii_case("modbus") {
                        "（TCP 传输由 bus.tcp_addr 字段选择，variant 仅用于串口模式）"
                    } else {
                        ""
                    };
                    errs.push(format!(
                        "bus '{}' protocol '{}' variant '{}' 非法，应为 {:?}{}",
                        b.port_name, b.protocol, v, allowed, hint
                    ));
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

    /// 校验南向采集周期 < 北向上报周期。
    ///
    /// 两种上报模式统一要求严格小于：`interval == publish_interval` 时
    /// `stream` 本来也是每周期约一条，`snapshot` 不额外受益，故不放宽。
    pub fn validate_cycle_conflict(&self) -> Result<(), Vec<String>> {
        if !self.mqtt.enabled {
            return Ok(());
        }
        let north = self.mqtt.publish_interval;
        let mut conflicts: Vec<String> = Vec::new();
        for p in &self.points {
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

    /// `snapshot` 上报模式会把同一周期内的多个聚合窗口折叠成一条，
    /// 因此聚合窗口不得小于上报周期，否则中间窗口的结果会被静默丢弃。
    ///
    /// `stream` 模式逐条上行，无需该约束。
    pub fn validate_snapshot_aggregation(&self) -> Result<(), Vec<String>> {
        if !self.mqtt.enabled || !self.mqtt.is_snapshot() {
            return Ok(());
        }
        let north = self.mqtt.publish_interval;
        let mut conflicts: Vec<String> = Vec::new();
        for p in &self.points {
            if let Some(agg) = &p.aggregation {
                if agg.window < north {
                    conflicts.push(format!(
                        "point {} (id={}) 聚合窗口 {}s < 北向周期 {}s：snapshot 模式会把同周期内多个聚合窗口折叠成 1 条，应把窗口调到 >= 北向周期，或改用 stream 模式",
                        p.name.as_ref().unwrap_or(&p.id),
                        p.id,
                        agg.window,
                        north
                    ));
                }
            }
        }
        if conflicts.is_empty() {
            Ok(())
        } else {
            Err(conflicts)
        }
    }

    /// 校验「模拟消费者」与「MQTT 发布」两个上行消费者互斥。
    ///
    /// 两者都是队列的 ack 消费者：同时启用会把同一批队列数据分流给两个消费者，
    /// 表现为「部分点位数据静默消失」，且没有任何错误日志——现场极难定位。
    ///
    /// 运行期已有两道防线（bootstrap 启动时只 warn 不启动 sim_consumer、
    /// `POST /api/sim_consumer/start` 返回 409），但配置校验层此前是缺口：
    /// Web 保存路径可以写出一份「两个消费者都开」的配置，直到下次重启才暴露。
    /// 这里把该组合前移到配置期 fail-fast。
    pub fn validate_consumer_exclusivity(&self) -> Result<(), Vec<String>> {
        if self.mqtt.enabled && self.sim_consumer.enabled {
            return Err(vec![concat!(
                "sim_consumer.enabled: 与 mqtt.enabled 互斥",
                "（两个消费者会分流同一批队列数据导致静默丢数），请关闭其中之一"
            )
            .to_string()]);
        }
        Ok(())
    }
}

/// F2：采集配置校验统一入口（合并总线 / 点位 / 校验三处入口）。
pub fn validate_collection_config(config: &GatewayConfig) -> Result<(), Vec<String>> {
    config.validate_all()
}

#[cfg(test)]
mod tests;
