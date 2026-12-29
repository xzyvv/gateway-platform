//! 北向目标 `opts.MQTT` 中「反向控制」字段的校验与映射。
//!
//! 与 `mqtt.command` 共用同一组范围常量与默认值，避免校验/映射两侧漂移。

use super::*;
use crate::config::{
    MqttCommandConfig, MQTT_COMMAND_MAX_OPERATORS, MQTT_COMMAND_MAX_WRITES_MAX,
    MQTT_COMMAND_MAX_WRITES_MIN, MQTT_COMMAND_OPERATOR_MAX_LEN, MQTT_COMMAND_TTL_MAX_MS,
    MQTT_COMMAND_TTL_MIN_MS,
};

fn opt_value<'a>(t: &'a NorthTargetConfig, key: &str) -> Option<&'a Value> {
    t.opts.get("MQTT").and_then(|o| o.get(key))
}

fn opt_u64(t: &NorthTargetConfig, key: &str) -> Option<u64> {
    match opt_value(t, key) {
        Some(Value::String(s)) => s.trim().parse::<u64>().ok(),
        Some(Value::Number(n)) => n.as_u64(),
        _ => None,
    }
}

fn parse_operators(raw: &str) -> Vec<String> {
    raw.split(['\n', ',', '，', ';', '；'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// 由目标 `opts.MQTT` 生成 `mqtt.command` 运行配置。
pub(super) fn command_config_from_target(t: &NorthTargetConfig) -> MqttCommandConfig {
    let enabled = opt_str(t, "MQTT", "cmdEnabled").trim() == "启用";
    let qos = opt_u64(t, "cmdQos")
        .filter(|v| *v <= 2)
        .map(|v| v as u8)
        .unwrap_or(1);
    let ttl = opt_u64(t, "cmdTtlMs")
        .filter(|v| (MQTT_COMMAND_TTL_MIN_MS..=MQTT_COMMAND_TTL_MAX_MS).contains(v))
        .unwrap_or(crate::config::MQTT_COMMAND_TTL_DEFAULT_MS);
    let max_writes = opt_u64(t, "cmdMaxWrites")
        .and_then(|v| usize::try_from(v).ok())
        .filter(|v| (MQTT_COMMAND_MAX_WRITES_MIN..=MQTT_COMMAND_MAX_WRITES_MAX).contains(v))
        .unwrap_or(crate::config::MQTT_COMMAND_MAX_WRITES_DEFAULT);
    let mut operators: Vec<String> = Vec::new();
    for op in parse_operators(opt_str(t, "MQTT", "cmdOperators")) {
        if operators.len() >= MQTT_COMMAND_MAX_OPERATORS {
            break;
        }
        if !operators.contains(&op) {
            operators.push(op);
        }
    }
    MqttCommandConfig {
        enabled,
        topic: opt_str(t, "MQTT", "cmdTopic").trim().to_string(),
        response_topic: opt_str(t, "MQTT", "cmdRespTopic").trim().to_string(),
        qos,
        default_ttl_ms: ttl,
        max_writes,
        allowed_operators: operators,
    }
}

/// 目标级反向控制字段校验（返回带 `tag` 前缀的错误文本）。
pub(super) fn validate_mqtt_command_opts(t: &NorthTargetConfig, tag: &str) -> Vec<String> {
    let mut errs = Vec::new();
    let enabled_raw = opt_str(t, "MQTT", "cmdEnabled").trim();
    if !matches!(enabled_raw, "" | "启用" | "停用") {
        errs.push(format!(
            "{tag} 的 MQTT 反向控制开关取值非法：\"{enabled_raw}\"（仅支持 启用 / 停用）"
        ));
        return errs;
    }
    if enabled_raw != "启用" {
        return errs;
    }
    let gw = opt_str(t, "MQTT", "clientId").trim();
    let gw_id = if gw.is_empty() { "gateway" } else { gw };
    let topic_raw = opt_str(t, "MQTT", "cmdTopic").trim();
    let resp_raw = opt_str(t, "MQTT", "cmdRespTopic").trim();
    let topic = if topic_raw.is_empty() {
        format!("gateway/{gw_id}/cmd/write")
    } else {
        topic_raw.to_string()
    };
    let resp = if resp_raw.is_empty() {
        format!("gateway/{gw_id}/cmd/response")
    } else {
        resp_raw.to_string()
    };
    for (label, value) in [("指令主题", &topic), ("响应主题", &resp)] {
        if value.chars().any(|c| c.is_whitespace() || c.is_control()) || !value.is_ascii() {
            errs.push(format!(
                "{tag} 的 MQTT 反向控制{label}只能用英文、数字和符号，不能包含空白或中文"
            ));
        } else if value.contains('#') || value.contains('+') {
            errs.push(format!(
                "{tag} 的 MQTT 反向控制{label}不能包含通配符 # 或 +"
            ));
        } else if crate::config::validate_mqtt_topic(value).is_err() {
            errs.push(format!(
                "{tag} 的 MQTT 反向控制{label}非法（不能以 $ 开头，留空时网关标识需可作为主题）"
            ));
        }
    }
    if topic == resp {
        errs.push(format!(
            "{tag} 的 MQTT 反向控制指令主题与响应主题不能相同（须主题分离）"
        ));
    }
    // 与数据/报警/状态/补传主题冲突检查（与 mqtt.command_errors 同口径：
    // 自定义了报警/遗嘱主题时不再保留派生的 <topic>/alarm、<topic>/status）
    let main = opt_str(t, "MQTT", "topic").trim();
    let mut reserved: Vec<String> = Vec::new();
    if !main.is_empty() {
        reserved.push(main.to_string());
    }
    for extra in extra_topics_from_target(t) {
        reserved.push(extra);
    }
    let alarm = opt_str(t, "MQTT", "alarmTopic").trim();
    if !alarm.is_empty() {
        reserved.push(alarm.to_string());
    } else if !main.is_empty() {
        reserved.push(format!("{}/alarm", main.trim_end_matches('/')));
    }
    let resume = opt_str(t, "MQTT", "resumeTopic").trim();
    if !resume.is_empty() {
        reserved.push(resume.to_string());
    }
    let will = opt_str(t, "MQTT", "will").trim();
    if !will.is_empty() {
        reserved.push(will.to_string());
    } else if !main.is_empty() {
        reserved.push(format!("{}/status", main.trim_end_matches('/')));
    }
    for r in &reserved {
        if r == &topic {
            errs.push(format!(
                "{tag} 的 MQTT 反向控制指令主题 \"{topic}\" 与数据/报警/状态/补传主题冲突"
            ));
        }
        if r == &resp {
            errs.push(format!(
                "{tag} 的 MQTT 反向控制响应主题 \"{resp}\" 与数据/报警/状态/补传主题冲突"
            ));
        }
    }
    let numeric_fields = [
        ("cmdQos", "QoS", 0u64, 2u64),
        (
            "cmdTtlMs",
            "默认 TTL（毫秒）",
            MQTT_COMMAND_TTL_MIN_MS,
            MQTT_COMMAND_TTL_MAX_MS,
        ),
        (
            "cmdMaxWrites",
            "最大点位数",
            MQTT_COMMAND_MAX_WRITES_MIN as u64,
            MQTT_COMMAND_MAX_WRITES_MAX as u64,
        ),
    ];
    for (key, label, min, max) in numeric_fields {
        let present = match opt_value(t, key) {
            None | Some(Value::Null) => false,
            Some(Value::String(s)) => !s.trim().is_empty(),
            Some(_) => true,
        };
        if !present {
            continue;
        }
        match opt_u64(t, key) {
            Some(v) if (min..=max).contains(&v) => {}
            Some(v) => errs.push(format!(
                "{tag} 的 MQTT 反向控制{label} {v} 超出范围 [{min}, {max}]"
            )),
            None => errs.push(format!("{tag} 的 MQTT 反向控制{label}必须是整数")),
        }
    }
    let ops = parse_operators(opt_str(t, "MQTT", "cmdOperators"));
    if ops.len() > MQTT_COMMAND_MAX_OPERATORS {
        errs.push(format!(
            "{tag} 的 MQTT 反向控制操作员白名单最多 {MQTT_COMMAND_MAX_OPERATORS} 个，当前 {}",
            ops.len()
        ));
    }
    for op in ops.iter().take(MQTT_COMMAND_MAX_OPERATORS + 1) {
        if op.chars().count() > MQTT_COMMAND_OPERATOR_MAX_LEN || op.chars().any(|c| c.is_control())
        {
            errs.push(format!(
                "{tag} 的 MQTT 反向控制操作员 \"{op}\" 长度不能超过 {MQTT_COMMAND_OPERATOR_MAX_LEN} 且不能含控制字符"
            ));
        }
    }
    errs
}
