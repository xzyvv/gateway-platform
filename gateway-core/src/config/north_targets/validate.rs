//! 北向目标与场景预设校验（从 north_targets.rs 拆出）。

use super::*;

/// 校验北向目标（空列表表示合法）。
pub fn validate_north_targets(targets: &[NorthTargetConfig]) -> Vec<String> {
    let mut errors = Vec::new();
    if targets.len() > MAX_NORTH_TARGETS {
        errors.push(format!(
            "north_targets 最多 {MAX_NORTH_TARGETS} 个目标，当前 {}",
            targets.len()
        ));
    }
    let mut seen = std::collections::HashSet::new();
    // 与 apply_effective_north_targets 同一优先级：第一条启用 MQTT，其次第一条启用 Webhook。
    // 只有生效目标的策略/周期会被运行时采用，非生效目标跳过语义校验，避免被锁定字段死锁。
    let policy_idx = targets
        .iter()
        .position(|t| t.on && t.proto == "MQTT")
        .or_else(|| targets.iter().position(|t| t.on && t.proto == "Webhook"));
    for (i, t) in targets.iter().enumerate() {
        let policy_active = Some(i) == policy_idx;
        let tag = if t.name.trim().is_empty() {
            format!("north_targets[{i}]")
        } else {
            format!("north_targets[{i}] (\"{}\")", t.name)
        };
        if t.name.trim().is_empty() {
            errors.push(format!("{tag}.name 不能为空"));
        } else if !seen.insert(t.name.trim().to_string()) {
            errors.push(format!("{tag}.name 重复：目标名称必须唯一"));
        }
        if t.proto != "MQTT" && t.proto != "Webhook" {
            errors.push(format!(
                "{tag}.proto 必须是 MQTT 或 Webhook，当前 \"{}\"",
                t.proto
            ));
            continue;
        }
        if t.on {
            let host = t.host.trim();
            if host.is_empty() {
                errors.push(format!("{tag}.host 启用时不能为空"));
            } else if let Err(msg) = validate_target_host(host) {
                errors.push(format!("{tag}.host {msg}"));
            }
            if !valid_port(&t.port) {
                errors.push(format!("{tag}.port 启用时必须是 1~65535 的端口号"));
            }
            if t.proto == "MQTT" {
                let topic = t
                    .opts
                    .get("MQTT")
                    .and_then(|o| o.get("topic"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let main_topic = topic.trim();
                if main_topic.is_empty() {
                    errors.push(format!("{tag} 启用时 MQTT 发布主题不能为空"));
                } else if main_topic.contains('#') || main_topic.contains('+') {
                    errors.push(format!("{tag} 的 MQTT 发布主题不能包含通配符 # 或 +"));
                } else if crate::config::validate_mqtt_topic(main_topic).is_err() {
                    // 与 mqtt.topic 共用同一校验（空格/控制字符/$ 前缀等）：
                    // 否则这里放行、保存映射后再被 validate_all 以 mqtt.topic 报错。
                    errors.push(format!(
                        "{tag} 的 MQTT 发布主题非法：不能含空格或控制字符、不能以 $ 开头"
                    ));
                }
                let extras = extra_topics_from_target(t);
                if extras.len() > crate::config::MAX_MQTT_EXTRA_TOPICS {
                    errors.push(format!(
                        "{tag} 的 MQTT 附加发布主题最多 {} 个，当前 {}",
                        crate::config::MAX_MQTT_EXTRA_TOPICS,
                        extras.len()
                    ));
                }
                let mut seen_topics = std::collections::HashSet::new();
                if !main_topic.is_empty() {
                    seen_topics.insert(main_topic);
                }
                for (j, extra) in extras.iter().enumerate() {
                    let label = format!("{tag} 的 MQTT 附加主题[{}]", j + 1);
                    if extra.chars().any(|c| c.is_whitespace() || c.is_control()) {
                        errors.push(format!("{label} 不能包含空白或控制字符"));
                    } else if !extra.is_ascii() {
                        errors.push(format!("{label} 只能用英文、数字和符号，不能包含中文"));
                    } else if extra.contains('#') || extra.contains('+') {
                        errors.push(format!("{label} 不能包含通配符 # 或 +"));
                    } else if extra.starts_with('$') {
                        errors.push(format!("{label} 不能以 $ 开头（broker 系统保留前缀）"));
                    } else if !seen_topics.insert(extra.as_str()) {
                        if extra == main_topic {
                            errors.push(format!("{label} 不能与主发布主题相同"));
                        } else {
                            errors.push(format!("{label} 重复：{extra}"));
                        }
                    }
                }
                // keep 映射到 `mqtt.keep_alive`（见 apply_effective_north_targets），
                // 必须在此按同一范围 [5, 3600] 校验，否则报错会指向用户没编辑过的
                // `mqtt.keep_alive` 字段。
                match t.opts.get("MQTT").and_then(|o| o.get("keep")) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if !MQTT_KEEP_RANGE.contains(&v) => errors.push(format!(
                            "{tag} 的 MQTT keep={} 秒超出范围 [{}, {}]",
                            v, MQTT_KEEP_MIN, MQTT_KEEP_MAX
                        )),
                        Ok(_) => {}
                        Err(_) => {
                            errors.push(format!("{tag} 的 MQTT keep 必须是整数秒，当前 \"{}\"", s))
                        }
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if !MQTT_KEEP_RANGE.contains(&v) => errors.push(format!(
                            "{tag} 的 MQTT keep={} 秒超出范围 [{}, {}]",
                            v, MQTT_KEEP_MIN, MQTT_KEEP_MAX
                        )),
                        Some(_) => {}
                        None => errors.push(format!("{tag} 的 MQTT keep 必须是整数秒")),
                    },
                    Some(_) => errors.push(format!("{tag} 的 MQTT keep 必须是整数秒")),
                }
                // qos 映射到 `mqtt.qos`（见 apply_effective_north_targets）：
                // 只允许 0 / 1 / 2，缺省按 1；非法取值必须在此拦截，
                // 否则会静默按 1 发送、与界面选择不一致。
                match t.opts.get("MQTT").and_then(|o| o.get("qos")) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => {
                        match s.trim().parse::<u8>() {
                            Ok(v) if v > 2 => errors
                                .push(format!("{tag} 的 MQTT qos={v} 非法（仅支持 0 / 1 / 2）")),
                            Ok(_) => {}
                            Err(_) => errors
                                .push(format!("{tag} 的 MQTT qos 必须是 0 / 1 / 2，当前 \"{s}\"")),
                        }
                    }
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if v > 2 => {
                            errors.push(format!("{tag} 的 MQTT qos={v} 非法（仅支持 0 / 1 / 2）"))
                        }
                        Some(_) => {}
                        None => errors.push(format!("{tag} 的 MQTT qos 必须是 0 / 1 / 2")),
                    },
                    Some(_) => errors.push(format!("{tag} 的 MQTT qos 必须是 0 / 1 / 2")),
                }
                // tls/auth 是枚举标签：映射阶段按标签判定是否加密/加凭据，
                // 未知或大小写变体若放行会静默降级为明文连接 / 不认证（fail-open）。
                // 校验拒绝首尾空白，映射侧同样 trim，避免双口径。
                let raw_tls = opt_str(t, "MQTT", "tls");
                let tls_label = raw_tls.trim();
                if raw_tls != tls_label {
                    errors.push(format!("{tag} 的 MQTT tls 不能带首尾空白"));
                } else if !mqtt_tls_label_allowed(tls_label) {
                    errors.push(format!(
                        "{tag} 的 MQTT tls 取值非法：\"{tls_label}\"（仅支持 不加密 / TLS 单向 / TLS 双向）"
                    ));
                }
                if tls_label == "TLS 双向"
                    && (opt_str(t, "MQTT", "clientCert").trim().is_empty()
                        || opt_str(t, "MQTT", "clientKey").trim().is_empty())
                {
                    errors.push(format!(
                        "{tag} 选择 TLS 双向时必须同时填写客户端证书与客户端私钥路径"
                    ));
                }
                // 协议版本：3.1.1（默认）与 5.0 均已接入，其它取值拒绝
                let mqtt_ver = opt_str(t, "MQTT", "mqttVer").trim();
                if !matches!(mqtt_ver, "" | "3.1.1" | "5.0") {
                    errors.push(format!(
                        "{tag} 的 MQTT 协议版本仅支持 3.1.1 / 5.0，当前 \"{mqtt_ver}\""
                    ));
                }
                let clean = opt_str(t, "MQTT", "cleanSession").trim();
                if !matches!(clean, "" | "启用" | "停用") {
                    errors.push(format!(
                        "{tag} 的 Clean Session 取值非法：\"{clean}\"（仅支持 启用 / 停用）"
                    ));
                }
                // MQTT 5.0 会话过期时间（秒）：仅 5.0 生效；3.1.1 下字段不参与连接，忽略不校验
                if mqtt_ver == "5.0" {
                    match t.opts.get("MQTT").and_then(|o| o.get("sessionExpiry")) {
                        None | Some(Value::Null) => {}
                        Some(Value::String(s)) if s.trim().is_empty() => {}
                        Some(Value::String(s)) => match s.trim().parse::<u64>() {
                            Ok(v) if v > MQTT_SESSION_EXPIRY_MAX => errors.push(format!(
                                "{tag} 的 MQTT 5.0 会话过期时间 {v} 秒超出上限 {MQTT_SESSION_EXPIRY_MAX}"
                            )),
                            Ok(_) => {}
                            Err(_) => errors.push(format!(
                                "{tag} 的 MQTT 5.0 会话过期时间必须是非负整数秒，当前 \"{s}\""
                            )),
                        },
                        Some(Value::Number(n)) => match n.as_u64() {
                            Some(v) if v > MQTT_SESSION_EXPIRY_MAX => errors.push(format!(
                                "{tag} 的 MQTT 5.0 会话过期时间 {v} 秒超出上限 {MQTT_SESSION_EXPIRY_MAX}"
                            )),
                            Some(_) => {}
                            None => errors.push(format!(
                                "{tag} 的 MQTT 5.0 会话过期时间必须是非负整数秒"
                            )),
                        },
                        Some(_) => errors.push(format!(
                            "{tag} 的 MQTT 5.0 会话过期时间必须是非负整数秒"
                        )),
                    }
                }
                // QoS 确认超时（秒）：留空使用后端默认 10s
                match t.opts.get("MQTT").and_then(|o| o.get("ackTimeout")) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if !MQTT_ACK_TIMEOUT_RANGE.contains(&v) => errors.push(format!(
                            "{tag} 的 MQTT QoS 确认超时 {v} 秒超出范围 [{MQTT_ACK_TIMEOUT_MIN}, {MQTT_ACK_TIMEOUT_MAX}]"
                        )),
                        Ok(_) => {}
                        Err(_) => errors.push(format!(
                            "{tag} 的 MQTT QoS 确认超时必须是整数秒，当前 \"{s}\""
                        )),
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if !MQTT_ACK_TIMEOUT_RANGE.contains(&v) => errors.push(format!(
                            "{tag} 的 MQTT QoS 确认超时 {v} 秒超出范围 [{MQTT_ACK_TIMEOUT_MIN}, {MQTT_ACK_TIMEOUT_MAX}]"
                        )),
                        Some(_) => {}
                        None => errors.push(format!(
                            "{tag} 的 MQTT QoS 确认超时必须是整数秒"
                        )),
                    },
                    Some(_) => errors.push(format!(
                        "{tag} 的 MQTT QoS 确认超时必须是整数秒"
                    )),
                }
                // 断线重连初始间隔（1~3600 秒）
                match t.opts.get("MQTT").and_then(|o| o.get("reconnect")) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if !(1..=3600).contains(&v) => errors
                            .push(format!("{tag} 的 MQTT 断线重连间隔 {v} 超出范围 [1, 3600]")),
                        Ok(_) => {}
                        Err(_) => errors.push(format!(
                            "{tag} 的 MQTT 断线重连间隔必须是整数秒，当前 \"{s}\""
                        )),
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if !(1..=3600).contains(&v) => errors
                            .push(format!("{tag} 的 MQTT 断线重连间隔 {v} 超出范围 [1, 3600]")),
                        Some(_) => {}
                        None => errors.push(format!("{tag} 的 MQTT 断线重连间隔必须是整数秒")),
                    },
                    Some(_) => errors.push(format!("{tag} 的 MQTT 断线重连间隔必须是整数秒")),
                }
                // 自定义遗嘱主题/内容
                let will_topic = opt_str(t, "MQTT", "will").trim();
                if !will_topic.is_empty() {
                    if will_topic
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                        || !will_topic.is_ascii()
                    {
                        errors.push(format!(
                            "{tag} 的 MQTT 遗嘱主题只能用英文、数字和符号，不能包含空白或中文"
                        ));
                    } else if will_topic.contains('#') || will_topic.contains('+') {
                        errors.push(format!("{tag} 的 MQTT 遗嘱主题不能包含通配符 # 或 +"));
                    } else if crate::config::validate_mqtt_topic(will_topic).is_err() {
                        errors.push(format!("{tag} 的 MQTT 遗嘱主题非法（不能以 $ 开头）"));
                    }
                } else if !opt_str(t, "MQTT", "willPayload").trim().is_empty() {
                    errors.push(format!("{tag} 填写遗嘱内容时必须同时填写遗嘱主题"));
                }
                // 断点续传参数
                let resume = opt_str(t, "MQTT", "resume").trim();
                if !matches!(resume, "" | "启用" | "停用") {
                    errors.push(format!(
                        "{tag} 的断点续传取值非法：\"{resume}\"（仅支持 启用 / 停用）"
                    ));
                }
                let store = opt_str(t, "MQTT", "resumeStore").trim();
                if !store.is_empty() && !matches!(store, "本地文件（断电保持）" | "内存")
                {
                    errors.push(format!("{tag} 的断点续传缓存位置取值非法：\"{store}\""));
                }
                let policy = opt_str(t, "MQTT", "resumePolicy").trim();
                if !policy.is_empty() && !matches!(policy, "覆盖最旧" | "拒绝新数据") {
                    errors.push(format!("{tag} 的断点续传写满策略取值非法：\"{policy}\""));
                }
                match t.opts.get("MQTT").and_then(|o| o.get("resumeMax")) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if !(100..=1_000_000).contains(&v) => errors.push(format!(
                            "{tag} 的断点续传缓存上限 {v} 超出范围 [100, 1000000]"
                        )),
                        Ok(_) => {}
                        Err(_) => errors.push(format!(
                            "{tag} 的断点续传缓存上限必须是整数条，当前 \"{s}\""
                        )),
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if !(100..=1_000_000).contains(&v) => errors.push(format!(
                            "{tag} 的断点续传缓存上限 {v} 超出范围 [100, 1000000]"
                        )),
                        Some(_) => {}
                        None => errors.push(format!("{tag} 的断点续传缓存上限必须是整数条")),
                    },
                    Some(_) => errors.push(format!("{tag} 的断点续传缓存上限必须是整数条")),
                }
                let raw_auth = opt_str(t, "MQTT", "auth");
                let auth = raw_auth.trim();
                if raw_auth != auth {
                    errors.push(format!("{tag} 的 MQTT auth 不能带首尾空白"));
                } else if !matches!(auth, "" | "不认证" | "匿名" | "用户名 / 密码") {
                    errors.push(format!(
                        "{tag} 的 MQTT auth 取值非法：\"{auth}\"（仅支持 不认证/匿名/用户名 / 密码）"
                    ));
                }
                if auth == "用户名 / 密码" {
                    let user = opt_str(t, "MQTT", "user");
                    let pass = opt_str(t, "MQTT", "pass");
                    if user.trim().is_empty() || pass.trim().is_empty() {
                        errors.push(format!(
                            "{tag} 的 MQTT 用户名/密码认证必须同时填写非空的 user 与 pass"
                        ));
                    }
                }
                // 网关标识（gwId，选填）：与 Webhook 同口径限制 128 字节且不含控制字符
                let gw_id = opt_str(t, "MQTT", "clientId").trim();
                if gw_id.len() > 128 || gw_id.chars().any(|c| c.is_control()) {
                    errors.push(format!(
                        "{tag} 的 MQTT 网关标识长度不能超过 128 字节（UTF-8）且不能包含控制字符"
                    ));
                }
                // MQTT 协议 ClientId 覆盖值（选填）：留空自动生成
                let proto_cid = opt_str(t, "MQTT", "mqttClientId").trim();
                if proto_cid.len() > 65535 || proto_cid.chars().any(|c| c.is_control()) {
                    errors.push(format!(
                        "{tag} 的 MQTT 客户端 ID 长度不能超过 65535 字节（UTF-8）且不能包含控制字符"
                    ));
                }
                // 自定义报警主题（留空 = <数据主题>/alarm）
                let alarm_topic = opt_str(t, "MQTT", "alarmTopic").trim();
                if !alarm_topic.is_empty() {
                    if alarm_topic
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                        || !alarm_topic.is_ascii()
                    {
                        errors.push(format!(
                            "{tag} 的 MQTT 报警主题只能用英文、数字和符号，不能包含空白或中文"
                        ));
                    } else if alarm_topic.contains('#') || alarm_topic.contains('+') {
                        errors.push(format!("{tag} 的 MQTT 报警主题不能包含通配符 # 或 +"));
                    } else if crate::config::validate_mqtt_topic(alarm_topic).is_err() {
                        errors.push(format!("{tag} 的 MQTT 报警主题非法（不能以 $ 开头）"));
                    }
                }
                // 补传主题（留空 = 与数据主题相同，仅 latest=false 区分）
                let replay_topic = opt_str(t, "MQTT", "resumeTopic").trim();
                if !replay_topic.is_empty() {
                    if replay_topic
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                        || !replay_topic.is_ascii()
                    {
                        errors.push(format!(
                            "{tag} 的 MQTT 补传主题只能用英文、数字和符号，不能包含空白或中文"
                        ));
                    } else if replay_topic.contains('#') || replay_topic.contains('+') {
                        errors.push(format!("{tag} 的 MQTT 补传主题不能包含通配符 # 或 +"));
                    } else if crate::config::validate_mqtt_topic(replay_topic).is_err() {
                        errors.push(format!("{tag} 的 MQTT 补传主题非法（不能以 $ 开头）"));
                    }
                }
                // 补传/上行限速（条/秒）：留空或 0 = 不限速
                match t.opts.get("MQTT").and_then(|o| o.get("resumeRate")) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if v == 0 || v > 10_000 => errors.push(format!(
                            "{tag} 的 MQTT 补传速率 {v} 超出范围 [1, 10000]（留空 = 不限速）"
                        )),
                        Ok(_) => {}
                        Err(_) => errors.push(format!(
                            "{tag} 的 MQTT 补传速率必须是整数条/秒，当前 \"{s}\""
                        )),
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if v == 0 || v > 10_000 => {
                            errors.push(format!("{tag} 的 MQTT 补传速率 {v} 超出范围 [1, 10000]"))
                        }
                        Some(_) => {}
                        None => errors.push(format!("{tag} 的 MQTT 补传速率必须是整数条/秒")),
                    },
                    Some(_) => errors.push(format!("{tag} 的 MQTT 补传速率必须是整数条/秒")),
                }
                errors.extend(super::command::validate_mqtt_command_opts(t, &tag));
            } else {
                let path = t
                    .opts
                    .get("Webhook")
                    .and_then(|o| o.get("path"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let path_ok = if !path.starts_with('/') {
                    errors.push(format!("{tag} 启用时 Webhook 回调路径必须以 / 开头"));
                    false
                } else if path.chars().any(|c| c.is_whitespace() || c.is_control()) {
                    errors.push(format!("{tag} 的 Webhook 回调路径不能包含空白或控制字符"));
                    false
                } else if path.len() > 2048 {
                    errors.push(format!(
                        "{tag} 的 Webhook 回调路径长度不能超过 2048 字节（UTF-8）"
                    ));
                    false
                } else {
                    true
                };
                // Basic/Token 令牌缺失时 apply_effective_north_targets 会静默不加
                // Authorization 头，目标看似启用实际裸奔，必须在这里明确拒绝。
                let raw_auth = t
                    .opts
                    .get("Webhook")
                    .and_then(|o| o.get("auth"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let auth = raw_auth.trim();
                if raw_auth != auth {
                    errors.push(format!("{tag} 的 Webhook auth 不能带首尾空白"));
                } else if !matches!(auth, "" | "匿名" | "无认证" | "不认证" | "Token" | "Basic")
                {
                    errors.push(format!(
                        "{tag} 的 Webhook auth 取值非法：\"{auth}\"（仅支持 匿名/Token/Basic）"
                    ));
                }
                let token = t
                    .opts
                    .get("Webhook")
                    .and_then(|o| o.get("token"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if auth == "Basic" {
                    match token.split_once(':') {
                        Some((u, p)) if !u.trim().is_empty() && !p.is_empty() => {}
                        _ => errors.push(format!(
                            "{tag} 的 Webhook Basic 认证令牌格式应为 非空的 用户名:密码"
                        )),
                    }
                } else if auth == "Token" && token.trim().is_empty() {
                    errors.push(format!("{tag} 的 Webhook Token 认证必须填写非空的 token"));
                }
                let raw_tls = opt_str(t, "Webhook", "tls");
                let tls_label = raw_tls.trim();
                if raw_tls != tls_label {
                    errors.push(format!("{tag} 的 Webhook tls 不能带首尾空白"));
                } else if !webhook_tls_label_allowed(tls_label) {
                    errors.push(format!(
                        "{tag} 的 Webhook tls 取值非法：\"{tls_label}\"（仅支持 HTTP（不加密） / HTTPS · 校验证书 / HTTPS · 自定义 CA / HTTPS · 双向认证；跳过校验不支持）"
                    ));
                }
                if tls_label == "HTTPS · 双向认证"
                    && (opt_str(t, "Webhook", "clientCert").trim().is_empty()
                        || opt_str(t, "Webhook", "clientKey").trim().is_empty())
                {
                    errors.push(format!(
                        "{tag} 选择 HTTPS · 双向认证时必须同时填写客户端证书与客户端私钥路径"
                    ));
                }
                let scheme = if tls_label.starts_with("HTTPS") {
                    "https"
                } else {
                    "http"
                };
                let host = t.host.trim();
                let port = t.port.trim();
                let origin_len = scheme.len()
                    + 3
                    + host.len()
                    + if port.is_empty() { 0 } else { 1 + port.len() };
                if path_ok && origin_len + path.len() > 2048 {
                    errors.push(format!(
                        "{tag} 的 Webhook 回调地址总长度不能超过 2048 字节（UTF-8）"
                    ));
                }
                let alarm_path = opt_str(t, "Webhook", "alarmPath");
                let alarm_path = alarm_path.trim();
                if !alarm_path.is_empty() {
                    if !alarm_path.starts_with('/') {
                        errors.push(format!("{tag} 的 Webhook 报警回调路径必须以 / 开头"));
                    } else if alarm_path
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                    {
                        errors.push(format!(
                            "{tag} 的 Webhook 报警回调路径不能包含空白或控制字符"
                        ));
                    } else if alarm_path.len() > 2048 {
                        errors.push(format!(
                            "{tag} 的 Webhook 报警回调路径长度不能超过 2048 字节（UTF-8）"
                        ));
                    } else if origin_len + alarm_path.len() > 2048 {
                        errors.push(format!(
                            "{tag} 的 Webhook 报警回调地址总长度不能超过 2048 字节（UTF-8）"
                        ));
                    }
                }
                let method = opt_str(t, "Webhook", "method").trim();
                if !method.is_empty() && !matches!(method, "POST" | "PUT") {
                    errors.push(format!(
                        "{tag} 的 Webhook 请求方法仅支持 POST / PUT，当前 \"{method}\""
                    ));
                }
                if tls_label == "HTTPS · 自定义 CA"
                    && opt_str(t, "Webhook", "caCert").trim().is_empty()
                {
                    errors.push(format!(
                        "{tag} 选择 HTTPS · 自定义 CA 时必须填写 CA 证书路径"
                    ));
                }
                let ok_body = opt_str(t, "Webhook", "okBody").trim();
                if !ok_body.is_empty()
                    && !ok_body
                        .split_once("==")
                        .is_some_and(|(f, v)| !f.trim().is_empty() && !v.trim().is_empty())
                {
                    errors.push(format!(
                        "{tag} 的 Webhook 成功响应体判定格式应为「字段==值」，当前 \"{ok_body}\""
                    ));
                }
                let gw = opt_str(t, "Webhook", "clientId").trim();
                if gw.len() > 128 || gw.chars().any(|c| c.is_control()) {
                    errors.push(format!(
                        "{tag} 的 Webhook 网关标识长度不能超过 128 字节（UTF-8）且不能包含控制字符"
                    ));
                }
                for entry in header_entries(opt_str(t, "Webhook", "header")) {
                    match entry.split_once(':') {
                        Some((k, v)) if !k.trim().is_empty() && !v.trim().is_empty() => {
                            // 认证方式会写 Authorization 头并覆盖自定义头：两处同时配置容易产生
                            // 「填了自定义 Authorization 却被覆盖」的歧义，直接拦截要求只留一处。
                            if matches!(auth, "Token" | "Basic")
                                && k.trim().eq_ignore_ascii_case("authorization")
                            {
                                errors.push(format!(
                                    "{tag} 同时配置了认证方式与自定义 Authorization 请求头（认证方式会覆盖自定义头），请只保留一处"
                                ));
                            }
                        }
                        _ => errors.push(format!(
                            "{tag} 的自定义 header 行格式非法：\"{entry}\"（应为 名称: 值）"
                        )),
                    }
                }
            }
            // Webhook 传输参数映射到 `webhook.timeout_secs` / `max_retries` / `batch_size`
            // （见 [`apply_effective_north_targets`]）。MQTT 不使用这些参数，旧配置残留值忽略不校验。
            if t.proto == "Webhook" {
                match t.send.get("timeout") {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(0) => errors.push(format!(
                            "{tag}.send.timeout 必须大于 0 毫秒（0 会让每个请求立即超时）"
                        )),
                        Ok(ms) if ms > WEBHOOK_TIMEOUT_MAX_MS => errors.push(format!(
                            "{tag}.send.timeout {} 毫秒超出上限 {} 毫秒（{} 秒）",
                            ms,
                            WEBHOOK_TIMEOUT_MAX_MS,
                            WEBHOOK_TIMEOUT_MAX_MS / 1000
                        )),
                        Ok(_) => {}
                        Err(_) => errors.push(format!(
                            "{tag}.send.timeout 必须是毫秒数（整数），当前 \"{}\"",
                            s
                        )),
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(0) => errors.push(format!(
                            "{tag}.send.timeout 必须大于 0 毫秒（0 会让每个请求立即超时）"
                        )),
                        Some(ms) if ms > WEBHOOK_TIMEOUT_MAX_MS => errors.push(format!(
                            "{tag}.send.timeout {} 毫秒超出上限 {} 毫秒（{} 秒）",
                            ms,
                            WEBHOOK_TIMEOUT_MAX_MS,
                            WEBHOOK_TIMEOUT_MAX_MS / 1000
                        )),
                        Some(_) => {}
                        None => errors.push(format!("{tag}.send.timeout 必须是非负整数（毫秒）")),
                    },
                    Some(_) => errors.push(format!("{tag}.send.timeout 必须是毫秒数（整数）")),
                }
                match t.send.get("retry") {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if v > WEBHOOK_RETRY_MAX => errors.push(format!(
                            "{tag}.send.retry {} 超出上限 {}（会长期占用重试队列）",
                            v, WEBHOOK_RETRY_MAX
                        )),
                        Ok(_) => {}
                        Err(_) => {
                            errors.push(format!("{tag}.send.retry 必须是非负整数，当前 \"{}\"", s))
                        }
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if v > WEBHOOK_RETRY_MAX => errors.push(format!(
                            "{tag}.send.retry {} 超出上限 {}（会长期占用重试队列）",
                            v, WEBHOOK_RETRY_MAX
                        )),
                        Some(_) => {}
                        None => errors.push(format!("{tag}.send.retry 必须是非负整数")),
                    },
                    Some(_) => errors.push(format!("{tag}.send.retry 必须是非负整数")),
                }
                match t.send.get("maxPts") {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if !(1..=WEBHOOK_BATCH_SIZE_MAX).contains(&v) => errors.push(
                            format!("{tag}.send.maxPts {v} 超出范围 [1, {WEBHOOK_BATCH_SIZE_MAX}]"),
                        ),
                        Ok(_) => {}
                        Err(_) => {
                            errors.push(format!("{tag}.send.maxPts 必须是整数，当前 \"{s}\""))
                        }
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if !(1..=WEBHOOK_BATCH_SIZE_MAX).contains(&v) => errors.push(
                            format!("{tag}.send.maxPts {v} 超出范围 [1, {WEBHOOK_BATCH_SIZE_MAX}]"),
                        ),
                        Some(_) => {}
                        None => errors.push(format!("{tag}.send.maxPts 必须是正整数")),
                    },
                    Some(_) => errors.push(format!("{tag}.send.maxPts 必须是正整数")),
                }
            }
            // `send.ptCycle` 映射到 `mqtt.publish_interval`（见
            // apply_effective_north_targets）：生效目标可能是 MQTT 或仅 Webhook，
            // 因此对启用的两种协议统一按同一范围校验，避免保存时报错指向
            // 用户没编辑过的 mqtt.* 字段。上报策略已统一由目标 send 字段配置，
            // 旧的 `send.reportMode` / `ptChange` 等字段忽略不激活。
            if policy_active {
                if let Err(msg) = send_report_policy(t) {
                    errors.push(format!("{tag} 的上报策略配置非法：{msg}"));
                }
                match t.send.get("ptCycle") {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) if s.trim().is_empty() => {}
                    Some(Value::String(s)) => match s.trim().parse::<u64>() {
                        Ok(v) if !MQTT_PT_CYCLE_RANGE.contains(&v) => errors.push(format!(
                            "{tag}.send.ptCycle {v} 秒超出范围 [{}, {}]",
                            MQTT_PT_CYCLE_MIN, MQTT_PT_CYCLE_MAX
                        )),
                        Ok(_) => {}
                        Err(_) => {
                            errors.push(format!("{tag}.send.ptCycle 必须是整数秒，当前 \"{s}\""))
                        }
                    },
                    Some(Value::Number(n)) => match n.as_u64() {
                        Some(v) if !MQTT_PT_CYCLE_RANGE.contains(&v) => errors.push(format!(
                            "{tag}.send.ptCycle {v} 秒超出范围 [{}, {}]",
                            MQTT_PT_CYCLE_MIN, MQTT_PT_CYCLE_MAX
                        )),
                        Some(_) => {}
                        None => errors.push(format!("{tag}.send.ptCycle 必须是整数秒")),
                    },
                    Some(_) => errors.push(format!("{tag}.send.ptCycle 必须是整数秒")),
                }
            }
        }
    }
    errors
}

/// 校验北向场景预设（空列表表示合法）。
pub fn validate_north_presets(presets: &[NorthPresetConfig]) -> Vec<String> {
    let mut errors = Vec::new();
    if presets.len() > MAX_NORTH_PRESETS {
        errors.push(format!(
            "north_presets 最多 {MAX_NORTH_PRESETS} 个预设，当前 {}",
            presets.len()
        ));
    }
    let mut seen_id = std::collections::HashSet::new();
    let mut seen_name = std::collections::HashSet::new();
    for (i, p) in presets.iter().enumerate() {
        let tag = if p.id.trim().is_empty() {
            format!("north_presets[{i}]")
        } else {
            format!("north_presets[{i}] (\"{}\")", p.id)
        };
        if p.id.trim().is_empty() {
            errors.push(format!("{tag}.id 不能为空"));
        } else if !seen_id.insert(p.id.trim().to_string()) {
            errors.push(format!("{tag}.id 重复"));
        }
        if p.name.trim().is_empty() {
            errors.push(format!("{tag}.name 不能为空"));
        } else if !seen_name.insert(p.name.trim().to_string()) {
            errors.push(format!("{tag}.name 重复：预设名称必须唯一"));
        }
        if p.proto != "MQTT" && p.proto != "Webhook" {
            errors.push(format!("{tag}.proto 必须是 MQTT 或 Webhook"));
        }
        if !p.opts.is_object() && !p.opts.is_null() {
            errors.push(format!("{tag}.opts 必须是 JSON 对象"));
        }
        if !p.send.is_object() && !p.send.is_null() {
            errors.push(format!("{tag}.send 必须是 JSON 对象"));
        }
        let host = p.host.trim();
        if !host.is_empty() {
            if let Err(msg) = validate_target_host(host) {
                errors.push(format!("{tag}.host {msg}"));
            }
        }
        if !p.port.trim().is_empty() && !valid_port(&p.port) {
            errors.push(format!("{tag}.port 必须是 1~65535 的端口号"));
        }
    }
    errors
}
