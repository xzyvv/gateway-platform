//! 北向目标到运行配置节的映射（从 north_targets.rs 拆出）。

use super::*;

/// 把北向多目标映射到现有「单 MQTT + 单 Webhook」运行配置节。
///
/// 只映射第一条启用目标；没有启用的对应协议目标时停用该运行通道。
/// 未映射的字段（压缩、快照模式、payload 模板等）保留原 `mqtt` 配置值。
pub fn apply_effective_north_targets(cfg: &mut crate::config::GatewayConfig) {
    let targets = cfg.north_targets.clone();
    let mqtt_target = targets.iter().find(|t| t.on && t.proto == "MQTT");
    let webhook_target = targets.iter().find(|t| t.on && t.proto == "Webhook");

    // ===== 上报策略 / 上报周期（北向「目标与参数」唯一配置入口）=====
    // 生效目标优先级与运行时一致：第一条启用 MQTT 优先，其次第一条启用 Webhook。
    // 目标上配置了策略时写入全局默认策略，并清空点位级覆盖（模板展开也不再携带覆盖），
    // 确保策略口径唯一；上报周期对 MQTT / Webhook 生效目标同样映射。
    if let Some(policy_target) = mqtt_target.or(webhook_target) {
        if let Ok(Some(policy)) = send_report_policy(policy_target) {
            cfg.reporting.default_policy = policy;
            for pt in &mut cfg.points {
                pt.report_policy = None;
            }
        }
        if let Some(secs) =
            send_u64(policy_target, "ptCycle").filter(|v| MQTT_PT_CYCLE_RANGE.contains(v))
        {
            cfg.mqtt.publish_interval = secs;
        }
    }

    // ===== MQTT =====
    match mqtt_target {
        Some(t) => {
            // 映射侧同样 trim：即使调用方绕过校验直接映射，也不会因首尾空白
            // 把 TLS 降级成明文或把认证方式当成未知而匿名连接。
            let tls_label = opt_str(t, "MQTT", "tls").trim();
            let tls_on = tls_label.contains("TLS");
            let port = t.port.trim();
            let scheme = if tls_on { "mqtts" } else { "tcp" };
            cfg.mqtt.enabled = true;
            cfg.mqtt.broker = format!("{scheme}://{}:{port}", t.host.trim());
            let topic = opt_str(t, "MQTT", "topic").trim();
            if !topic.is_empty() {
                cfg.mqtt.topic = topic.to_string();
            }
            // 同 Broker 多主题扇出：主主题之外再发往附加主题（去空、去重、按上限截断；
            // 数据格式与 seq 完全一致，共用同一 MQTT 连接与 QoS1）
            let mut extra: Vec<String> = extra_topics_from_target(t);
            extra.retain(|x| x != topic);
            let mut seen_extra = std::collections::HashSet::new();
            extra.retain(|x| seen_extra.insert(x.clone()));
            extra.truncate(crate::config::MAX_MQTT_EXTRA_TOPICS);
            cfg.mqtt.extra_topics = extra;
            // QoS：目标页可选 0 / 1 / 2（字符串或数字），缺省与非法值按 1 兜底
            // （校验侧会拦截 0/1/2 之外的取值）。
            cfg.mqtt.qos = match t.opts.get("MQTT").and_then(|o| o.get("qos")) {
                Some(Value::String(s)) => s.trim().parse::<u8>().ok(),
                Some(Value::Number(n)) => n.as_u64().and_then(|v| u8::try_from(v).ok()),
                _ => None,
            }
            .filter(|v| *v <= 2)
            .unwrap_or(1);
            // keep 兼容字符串与数字两种 JSON 形态（校验侧两者都接受，映射不能只读字符串）。
            let keep_alive = match t.opts.get("MQTT").and_then(|o| o.get("keep")) {
                Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
                Some(Value::Number(n)) => n.as_u64(),
                _ => None,
            }
            .filter(|v| MQTT_KEEP_RANGE.contains(v));
            cfg.mqtt.keep_alive = keep_alive;
            let auth = opt_str(t, "MQTT", "auth").trim();
            if auth == "用户名 / 密码" {
                let user = opt_str(t, "MQTT", "user").trim();
                let pass = opt_str(t, "MQTT", "pass");
                cfg.mqtt.username = (!user.is_empty()).then(|| user.to_string());
                cfg.mqtt.password = (!pass.is_empty()).then(|| pass.to_string());
            } else {
                cfg.mqtt.username = None;
                cfg.mqtt.password = None;
            }
            if tls_on {
                let ca = opt_str(t, "MQTT", "caCert").trim();
                let mtls = tls_label.contains("双向");
                let cert = opt_str(t, "MQTT", "clientCert").trim();
                let key = opt_str(t, "MQTT", "clientKey").trim();
                cfg.mqtt.tls = Some(crate::config::mqtt::MqttTlsConfig {
                    ca_cert_path: (!ca.is_empty()).then(|| ca.to_string()),
                    insecure_skip_verify: false,
                    client_cert_path: (mtls && !cert.is_empty()).then(|| cert.to_string()),
                    client_key_path: (mtls && !key.is_empty()).then(|| key.to_string()),
                });
            } else {
                cfg.mqtt.tls = None;
            }
            cfg.mqtt.protocol_version = match opt_str(t, "MQTT", "mqttVer").trim() {
                "5.0" => "5.0".to_string(),
                _ => "3.1.1".to_string(),
            };
            cfg.mqtt.clean_session = opt_str(t, "MQTT", "cleanSession").trim() != "停用";
            // MQTT 5.0 会话过期时间（秒）：仅 5.0 生效；3.1.1 下清空，避免旧值残留误导
            let session_expiry = match t.opts.get("MQTT").and_then(|o| o.get("sessionExpiry")) {
                Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
                Some(Value::Number(n)) => n.as_u64(),
                _ => None,
            }
            .filter(|v| *v <= MQTT_SESSION_EXPIRY_MAX);
            cfg.mqtt.session_expiry_secs = if cfg.mqtt.protocol_version == "5.0" {
                session_expiry
            } else {
                None
            };
            // QoS 确认超时（秒）：留空回落后端默认 10s（None）
            cfg.mqtt.ack_timeout_secs =
                match t.opts.get("MQTT").and_then(|o| o.get("ackTimeout")) {
                    Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
                    Some(Value::Number(n)) => n.as_u64(),
                    _ => None,
                }
                .filter(|v| MQTT_ACK_TIMEOUT_RANGE.contains(v));
            // 断线重连：以 UI 的初始间隔生成 6 档指数退避（1x/2x/4x/8x/16x/32x，上限 3600s）
            let reconnect = match t.opts.get("MQTT").and_then(|o| o.get("reconnect")) {
                Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
                Some(Value::Number(n)) => n.as_u64(),
                _ => None,
            }
            .filter(|v| (1..=3600).contains(v));
            if let Some(initial) = reconnect {
                let mut seconds = Vec::with_capacity(6);
                let mut cur = initial;
                for _ in 0..6 {
                    seconds.push(cur.min(3600));
                    cur = cur.saturating_mul(2);
                }
                cfg.mqtt.reconnect_backoff.seconds = seconds;
            }
            let will_topic = opt_str(t, "MQTT", "will").trim();
            cfg.mqtt.will_topic = (!will_topic.is_empty()).then(|| will_topic.to_string());
            let will_payload = opt_str(t, "MQTT", "willPayload");
            cfg.mqtt.will_payload =
                (!will_payload.trim().is_empty()).then(|| will_payload.to_string());
            // 兼容旧配置：旧版断点续传开关是禁用占位，保存的「停用」不代表用户关闭；
            // 只有新版前端显式切换写入 resumeExplicit=1 才真正关闭 outbox。
            let resume_off = opt_str(t, "MQTT", "resume").trim() == "停用"
                && opt_str(t, "MQTT", "resumeExplicit").trim() == "1";
            cfg.mqtt.outbox_enabled = !resume_off;
            cfg.mqtt.outbox_store = if opt_str(t, "MQTT", "resumeStore").trim() == "内存" {
                "内存".to_string()
            } else {
                "本地文件（断电保持）".to_string()
            };
            let resume_max = match t.opts.get("MQTT").and_then(|o| o.get("resumeMax")) {
                Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
                Some(Value::Number(n)) => n.as_u64(),
                _ => None,
            }
            .filter(|v| (100..=1_000_000).contains(v));
            cfg.mqtt.outbox_max_pending = resume_max.unwrap_or(100_000);
            cfg.mqtt.outbox_overflow = if opt_str(t, "MQTT", "resumePolicy").trim() == "拒绝新数据"
            {
                "拒绝新数据".to_string()
            } else {
                "覆盖最旧".to_string()
            };
            // 网关标识作为上送报文 gwId；可选字段开关控制 JSON 报文裁剪
            cfg.mqtt.gateway_id = opt_str(t, "MQTT", "clientId").trim().to_string();
            let protocol_client_id = opt_str(t, "MQTT", "mqttClientId").trim();
            cfg.mqtt.client_id =
                (!protocol_client_id.is_empty()).then(|| protocol_client_id.to_string());
            let replay_topic = opt_str(t, "MQTT", "resumeTopic").trim();
            cfg.mqtt.replay_topic = (!replay_topic.is_empty()).then(|| replay_topic.to_string());
            let alarm_topic = opt_str(t, "MQTT", "alarmTopic").trim();
            cfg.mqtt.alarm_topic = (!alarm_topic.is_empty()).then(|| alarm_topic.to_string());
            let resume_rate = match t.opts.get("MQTT").and_then(|o| o.get("resumeRate")) {
                Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
                Some(Value::Number(n)) => n.as_u64(),
                _ => None,
            }
            .filter(|v| (1..=10_000).contains(v))
            .and_then(|v| usize::try_from(v).ok());
            cfg.mqtt.resume_rate_limit = resume_rate;
            cfg.mqtt.opt_fields = opt_fields(t, "MQTT");
            cfg.mqtt.command = super::command::command_config_from_target(t);
        }
        None => {
            cfg.mqtt.enabled = false;
            cfg.mqtt.extra_topics.clear();
            cfg.mqtt.command = Default::default();
            // 没有启用 MQTT 目标时清空网关标识，避免停用后仍沿用旧值
            // 污染 Webhook 留空回落口径（与前端预览一致）。
            cfg.mqtt.gateway_id.clear();
        }
    }

    // ===== Webhook =====
    match webhook_target {
        Some(t) => {
            let path = {
                let p = opt_str(t, "Webhook", "path").trim();
                if p.starts_with('/') {
                    p.to_string()
                } else {
                    format!("/{p}")
                }
            };
            let tls_label = opt_str(t, "Webhook", "tls").trim();
            let https = tls_label.starts_with("HTTPS");
            let scheme = if https { "https" } else { "http" };
            let port = t.port.trim();
            let origin = if port.is_empty() {
                format!("{scheme}://{}", t.host.trim())
            } else {
                format!("{scheme}://{}:{port}", t.host.trim())
            };
            let url = format!("{origin}{path}");
            // 报警回调路径：与数据回调同主机/端口，独立持久化队列发送；留空复用数据地址。
            let alarm_path = opt_str(t, "Webhook", "alarmPath").trim();
            let alarm_url = (alarm_path.starts_with('/')).then(|| format!("{origin}{alarm_path}"));
            let mut headers = std::collections::HashMap::new();
            for line in header_entries(opt_str(t, "Webhook", "header")) {
                if let Some((k, v)) = line.split_once(':') {
                    let k = k.trim();
                    let v = v.trim();
                    if !k.is_empty() && !v.is_empty() {
                        headers.insert(k.to_string(), v.to_string());
                    }
                }
            }
            let token = opt_str(t, "Webhook", "token").trim();
            let auth = opt_str(t, "Webhook", "auth").trim();
            if auth == "Basic" && token.contains(':') {
                headers.insert(
                    "Authorization".to_string(),
                    format!(
                        "Basic {}",
                        crate::engine::codec::encoding::b64_encode(token.as_bytes())
                    ),
                );
            } else if auth == "Token" && !token.is_empty() {
                headers.insert("Authorization".to_string(), format!("Bearer {token}"));
            }
            // 与校验侧共用同一范围/默认值常量：绕过校验的非法值不进入运行时。
            // 毫秒向上取整到秒：1500ms -> 2s，避免 1500ms 被截成 1s 造成提前超时。
            let resp_timeout = send_u64(t, "timeout")
                .filter(|ms| *ms > 0 && *ms <= WEBHOOK_TIMEOUT_MAX_MS)
                .map(|ms| ms.div_ceil(1000).max(1))
                .unwrap_or(WEBHOOK_TIMEOUT_DEFAULT_SECS);
            let retries = send_u64(t, "retry")
                .filter(|v| *v <= WEBHOOK_RETRY_MAX)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(WEBHOOK_RETRY_DEFAULT);
            let old = cfg.webhook.clone().unwrap_or_default();
            // 单报文最多测点数映射到已有的 webhook.batch_size（未配置时保留原值）。
            let batch_size = send_u64(t, "maxPts")
                .filter(|v| (1..=WEBHOOK_BATCH_SIZE_MAX).contains(v))
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or_else(|| old.batch_size.max(1));
            // 网关标识：显式填写优先；留空时仅沿用“启用中的 MQTT 目标”的客户端 ID，
            // 没有启用 MQTT 目标则留空回落后端默认值 gateway（与前端预览口径一致）。
            let explicit_gw = opt_str(t, "Webhook", "clientId").trim();
            let gateway_id = if !explicit_gw.is_empty() {
                explicit_gw.to_string()
            } else if mqtt_target.is_some() {
                cfg.mqtt.gateway_id.clone()
            } else {
                String::new()
            };
            let method = match opt_str(t, "Webhook", "method").trim() {
                "PUT" => "PUT",
                _ => "POST",
            };
            let ca = opt_str(t, "Webhook", "caCert").trim();
            let tls_ca_cert_path =
                matches!(tls_label, "HTTPS · 自定义 CA" | "HTTPS · 双向认证") && !ca.is_empty();
            let tls_ca_cert_path = tls_ca_cert_path.then(|| ca.to_string());
            let mtls = tls_label == "HTTPS · 双向认证";
            let client_cert = opt_str(t, "Webhook", "clientCert").trim();
            let client_key = opt_str(t, "Webhook", "clientKey").trim();
            let client_cert_path =
                (mtls && !client_cert.is_empty()).then(|| client_cert.to_string());
            let client_key_path = (mtls && !client_key.is_empty()).then(|| client_key.to_string());
            let ok_body = opt_str(t, "Webhook", "okBody").trim();
            cfg.webhook = Some(crate::config::WebhookConfig {
                enabled: true,
                url,
                alarm_url,
                method: method.to_string(),
                tls_ca_cert_path,
                client_cert_path,
                client_key_path,
                success_body_match: (!ok_body.is_empty()).then(|| ok_body.to_string()),
                headers,
                timeout_secs: resp_timeout,
                batch_size,
                interval_ms: old.interval_ms.max(1),
                max_retries: retries,
                gateway_id,
                opt_fields: opt_fields(t, "Webhook"),
            });
        }
        None => {
            if let Some(w) = cfg.webhook.as_mut() {
                w.enabled = false;
            }
        }
    }
}
