//! 北向数据报文 JSON 构建（MQTT / Webhook 共用）
//!
//! 报文字段口径与前端「数据格式」预览（`fw-json.js`）保持一致：
//! 顶层按设备一条报文，测点字段如下（必需字段恒输出，可选字段由
//! [`PayloadOptFields`] 控制是否输出）：
//!
//! - 顶层必需：`gwId`、`devId`、`msgType`（固定 `data`）、`seq`、`sendTsMs`、`points`
//! - 顶层可选：`devName`、`latest`、`sendTs`
//! - 测点必需：`pointId`、`pointValue`（质量 bad 时为 `null`）、`pointStatus`（1 成功 / 2 存疑 / 0 失败）、`sampleTsMs`
//! - 测点可选：`pointName`、`unit`、`quality`（大写）/ `qualityReason`、`sampleTs`
//! - 扩展字段：枚举转换命中时附带 `valueText`（与历史/报文字段同源，不受勾选控制）
//!
//! 每条设备报文固定以 `P00` 设备在线状态点开头（`sampleTsMs` 取报文构建时刻）；
//! 若输入里已经采集到真实 `P00` 点，则不再重复合成。合成口径按本批质量取三态：
//! 含 Good 点 → 在线（`pointValue=1` / `pointStatus=1` / `quality=GOOD`）；
//! 仅 Uncertain → 在线但存疑（`1` / `2` / `UNCERTAIN`）；
//! 全部 Bad（设备整批离线/读取失败）→ 离线（`0` / `0` / `BAD`），
//! 与前端 `fw-json.js` 的「离线 P00=0」口径一致。
//!
//! `sampleTsMs` 是采样时刻（毫秒），`sendTsMs` 是构建时刻（毫秒）；两者恒输出，
//! 对应可读 ISO 时间 `sampleTs` / `sendTs` 各自受勾选控制。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;

use chrono::{Local, TimeZone};

use crate::config::{GatewayConfig, PayloadOptFields, PointConfig, WebhookConfig};
use crate::engine::model::DataPoint;

/// 网关标识缺省值（未配置客户端 ID 时使用，避免报文 `gwId` 为空串）。
pub const DEFAULT_GATEWAY_ID: &str = "gateway";

/// 报文构建所需的元数据快照：报文格式开关 + 设备/测点名称与单位查找表。
///
/// 名称/单位来自配置与模板展开点位；运行期点位或配置变更时由
/// `set_payload_meta` / `refresh_payload_points` 替换快照。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PayloadMeta {
    /// 网关标识（`gwId`）
    pub gateway_id: String,
    /// 可选字段开关
    pub opt_fields: PayloadOptFields,
    /// device_id → 设备名
    pub device_names: HashMap<String, String>,
    /// point_id → 测点名
    pub point_names: HashMap<String, String>,
    /// point_id → 单位
    pub point_units: HashMap<String, String>,
}

impl PayloadMeta {
    /// 仅含格式开关的元数据（不含名称/单位查找表；客户端构造时初始化用）。
    pub fn new(gateway_id: impl Into<String>, opt_fields: PayloadOptFields) -> Self {
        Self {
            gateway_id: gateway_id.into(),
            opt_fields,
            ..Default::default()
        }
    }

    /// 按配置与模板展开点位构建完整快照。
    pub fn from_config(
        config: &GatewayConfig,
        gateway_id: &str,
        opt_fields: PayloadOptFields,
        expanded_points: &[PointConfig],
    ) -> Self {
        let mut meta = Self::new(gateway_id, opt_fields);
        if let Some(devices) = config.devices.as_deref() {
            for d in devices {
                let name = d.name.trim();
                if !d.id.trim().is_empty() && !name.is_empty() {
                    meta.device_names.insert(d.id.clone(), name.to_string());
                }
            }
        }
        meta.refresh_points_with(config.points.iter().chain(expanded_points.iter()));
        meta
    }

    /// 按 MQTT 运行配置构建快照。
    pub fn from_mqtt_config(config: &GatewayConfig, expanded_points: &[PointConfig]) -> Self {
        Self::from_config(
            config,
            &config.mqtt.gateway_id,
            config.mqtt.opt_fields.clone(),
            expanded_points,
        )
    }

    /// 按 Webhook 运行配置构建快照。
    pub fn from_webhook_config(
        config: &GatewayConfig,
        webhook: &WebhookConfig,
        expanded_points: &[PointConfig],
    ) -> Self {
        Self::from_config(
            config,
            &webhook.gateway_id,
            webhook.opt_fields.clone(),
            expanded_points,
        )
    }

    /// 仅刷新测点名/单位查找表（保留报文格式开关与设备名）。
    pub fn refresh_points(&mut self, expanded_points: &[PointConfig]) {
        self.point_names.clear();
        self.point_units.clear();
        self.refresh_points_with(expanded_points.iter());
    }

    fn refresh_points_with<'a>(&mut self, points: impl Iterator<Item = &'a PointConfig>) {
        for p in points {
            if let Some(name) = p.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !p.id.trim().is_empty() {
                    self.point_names.insert(p.id.clone(), name.to_string());
                }
            }
            if let Some(unit) = p.unit.as_deref() {
                if !p.id.trim().is_empty() {
                    self.point_units.insert(p.id.clone(), unit.to_string());
                }
            }
        }
    }

    fn effective_gw_id(&self) -> &str {
        let gw = self.gateway_id.trim();
        if gw.is_empty() {
            DEFAULT_GATEWAY_ID
        } else {
            gw
        }
    }

    fn device_name<'a>(&'a self, device_id: &'a str) -> &'a str {
        self.device_names
            .get(device_id)
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(device_id)
    }

    fn point_name<'a>(&'a self, point_id: &'a str) -> &'a str {
        self.point_names
            .get(point_id)
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(point_id)
    }

    fn point_unit(&self, point_id: &str) -> &str {
        self.point_units
            .get(point_id)
            .map(String::as_str)
            .unwrap_or("")
    }
}

/// 单条待上送记录（由 QueuedItem / DataPoint 转为统一输入，避免两套序列化逻辑）。
pub(crate) struct PayloadInput<'a> {
    pub device_id: &'a str,
    pub point_id: &'a str,
    pub value: f64,
    pub quality: &'a str,
    pub quality_reason: &'a str,
    /// 采样时刻（毫秒）
    pub source_ts: i64,
    /// 入队/上报时刻（毫秒），`source_ts` 缺失时的兜底
    pub timestamp: i64,
    /// 枚举转换文本（命中时附加 `valueText`）
    pub value_text: Option<String>,
}

#[derive(serde::Serialize)]
struct WirePoint<'a> {
    #[serde(rename = "pointId")]
    point_id: &'a str,
    #[serde(rename = "pointName", skip_serializing_if = "Option::is_none")]
    point_name: Option<&'a str>,
    #[serde(rename = "pointValue")]
    point_value: Option<f64>,
    #[serde(rename = "pointStatus")]
    point_status: u8,
    #[serde(rename = "unit", skip_serializing_if = "Option::is_none")]
    unit: Option<&'a str>,
    #[serde(rename = "quality", skip_serializing_if = "Option::is_none")]
    quality: Option<String>,
    #[serde(rename = "qualityReason", skip_serializing_if = "Option::is_none")]
    quality_reason: Option<&'a str>,
    #[serde(rename = "sampleTsMs")]
    sample_ts_ms: i64,
    #[serde(rename = "sampleTs", skip_serializing_if = "Option::is_none")]
    sample_ts: Option<String>,
    /// 枚举转换文本标签：仅命中 enum 规则时出现，与前端固定字段同为 camelCase。
    #[serde(rename = "valueText", skip_serializing_if = "Option::is_none")]
    value_text: Option<&'a str>,
}

#[derive(serde::Serialize)]
struct WireReport<'a> {
    #[serde(rename = "gwId")]
    gw_id: &'a str,
    #[serde(rename = "devId")]
    dev_id: &'a str,
    #[serde(rename = "devName", skip_serializing_if = "Option::is_none")]
    dev_name: Option<&'a str>,
    #[serde(rename = "msgType")]
    msg_type: &'static str,
    seq: u64,
    #[serde(rename = "latest", skip_serializing_if = "Option::is_none")]
    latest: Option<bool>,
    #[serde(rename = "sendTsMs")]
    send_ts_ms: i64,
    #[serde(rename = "sendTs", skip_serializing_if = "Option::is_none")]
    send_ts: Option<String>,
    points: Vec<WirePoint<'a>>,
}

/// 质量戳 → `pointStatus` 三态（1 成功 / 2 存疑 / 0 失败）。
fn point_status(quality: &str) -> u8 {
    match quality.trim().to_ascii_lowercase().as_str() {
        "good" => 1,
        "uncertain" => 2,
        _ => 0,
    }
}

/// 由本批点位质量推导合成的 `P00` 设备在线状态：`(pointValue, pointStatus, quality)`。
///
/// - 含 Good 点 → 在线 `1` / `1` / `GOOD`；
/// - 无 Good 但含 Uncertain 点 → 在线但存疑 `1` / `2` / `UNCERTAIN`；
/// - 全部 Bad（设备整批离线/读取失败）→ 离线 `0` / `0` / `BAD`。
///
/// 旧实现恒报在线 `1`，设备整批离线时北向仍显示在线，与前端的
/// 「离线 P00=0」判定互斥。
fn device_online_state(group: &[&PayloadInput<'_>]) -> (f64, u8, &'static str) {
    let mut has_good = false;
    let mut has_uncertain = false;
    for input in group {
        if !input.value.is_finite() {
            continue;
        }
        let quality = input.quality.trim();
        if quality.eq_ignore_ascii_case("good") {
            has_good = true;
        } else if quality.eq_ignore_ascii_case("uncertain") {
            has_uncertain = true;
        }
    }
    let (value, quality) = if has_good {
        (1.0, "GOOD")
    } else if has_uncertain {
        (1.0, "UNCERTAIN")
    } else {
        (0.0, "BAD")
    };
    (value, point_status(quality), quality)
}

/// 本地时区 + 偏移的 ISO8601（与前端 `fwIso` 输出格式一致，避免 UTC 误读）。
fn local_iso(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%Y-%m-%dT%H:%M:%S%.3f%:z").to_string(),
        None => ms.to_string(),
    }
}

/// 构建北向上送 JSON 报文（顶层为按设备分组的设备报文数组）。
///
/// - 同一设备的记录合并为一条设备报文，保持输入顺序；
/// - 每条设备报文递增 `seq`；
/// - 可选字段关闭时对应键整体省略，必需字段恒输出。
pub(crate) fn build_payload<'a>(
    inputs: &'a [PayloadInput<'a>],
    meta: &'a PayloadMeta,
    seq: &AtomicU64,
) -> Result<Vec<u8>, serde_json::Error> {
    let mut order: Vec<&'a str> = Vec::new();
    let mut groups: HashMap<&'a str, Vec<&'a PayloadInput<'a>>> = HashMap::new();
    for input in inputs {
        if !groups.contains_key(input.device_id) {
            order.push(input.device_id);
        }
        groups.entry(input.device_id).or_default().push(input);
    }

    let send_ts_ms = DataPoint::now();
    let opt = &meta.opt_fields;
    let gw_id = meta.effective_gw_id();
    let mut reports = Vec::with_capacity(order.len());

    for device_id in order {
        let group = &groups[device_id];
        let report_seq = seq.fetch_add(1, Ordering::Relaxed);
        let dev_name = opt.dev_name.then(|| meta.device_name(device_id));
        let send_ts = opt.send_ts.then(|| local_iso(send_ts_ms));

        let has_p00 = group.iter().any(|i| i.point_id == "P00");
        let mut points = Vec::with_capacity(group.len() + usize::from(!has_p00));
        if !has_p00 {
            // 与前端「数据格式」口径一致：每个设备报文固定带 P00 设备在线状态点。
            // 在线状态必须跟随本批质量：整批 Bad（设备离线/读取失败）仍报 1 会让
            // 运维看到「在线」却全是坏值，也与前端「离线 P00=0」的判定冲突。
            let (online_value, online_status, online_quality) = device_online_state(group);
            points.push(WirePoint {
                point_id: "P00",
                point_name: opt.point_name.then_some("设备状态"),
                point_value: Some(online_value),
                point_status: online_status,
                unit: opt.unit.then_some(""),
                quality: opt.quality.then(|| online_quality.to_string()),
                quality_reason: None,
                sample_ts_ms: send_ts_ms,
                sample_ts: opt.sample_ts.then(|| local_iso(send_ts_ms)),
                value_text: None,
            });
        }
        for input in group {
            let quality_lc = input.quality.trim().to_ascii_lowercase();
            let point_value = if quality_lc == "bad" || !input.value.is_finite() {
                None
            } else {
                Some(input.value)
            };
            let sample_ts_ms = if input.source_ts > 0 {
                input.source_ts
            } else if input.timestamp > 0 {
                input.timestamp
            } else {
                send_ts_ms
            };
            let quality = opt.quality.then(|| quality_lc.to_ascii_uppercase());
            let quality_reason = if opt.quality && !input.quality_reason.trim().is_empty() {
                Some(input.quality_reason)
            } else {
                None
            };
            points.push(WirePoint {
                point_id: input.point_id,
                point_name: opt.point_name.then(|| meta.point_name(input.point_id)),
                point_value,
                point_status: point_status(&quality_lc),
                unit: opt.unit.then(|| meta.point_unit(input.point_id)),
                quality,
                quality_reason,
                sample_ts_ms,
                sample_ts: opt.sample_ts.then(|| local_iso(sample_ts_ms)),
                value_text: input.value_text.as_deref().filter(|s| !s.is_empty()),
            });
        }

        reports.push(WireReport {
            gw_id,
            dev_id: device_id,
            dev_name,
            msg_type: "data",
            seq: report_seq,
            latest: opt.latest.then_some(true),
            send_ts_ms,
            send_ts,
            points,
        });
    }

    serde_json::to_vec(&reports)
}

/// 把待发送报文标记为补传/重放：`latest` 字段存在时改为 `false`。
///
/// 仅 outbox 重放路径调用；实时构建的报文保持 `latest=true`。若未勾选输出
/// `latest`（对象里没有该键）则不做补写，解析失败时原样返回。
pub(crate) fn mark_replay_payload(payload: &[u8]) -> Vec<u8> {
    fn set_latest_false(value: &mut serde_json::Value) {
        match value {
            serde_json::Value::Array(items) => {
                for item in items {
                    set_latest_false(item);
                }
            }
            serde_json::Value::Object(obj) if obj.contains_key("latest") => {
                obj.insert("latest".to_string(), serde_json::Value::Bool(false));
            }
            _ => {}
        }
    }
    fn update_json(body: &[u8]) -> Option<Vec<u8>> {
        let mut value = serde_json::from_slice::<serde_json::Value>(body).ok()?;
        set_latest_false(&mut value);
        serde_json::to_vec(&value).ok()
    }

    // MQTT 发布载荷带 1 字节压缩标志：0x00=明文 JSON，0x01=gzip。
    // outbox 持久化的正是带标志的载荷，旧实现直接把整段（含标志字节）当 JSON
    // 解析必然失败并原样返回，导致重放报文 latest 永远是 true。
    if let Some((&flag, body)) = payload.split_first() {
        match flag {
            0x00 => {
                if let Some(updated) = update_json(body) {
                    let mut out = Vec::with_capacity(updated.len() + 1);
                    out.push(0x00);
                    out.extend_from_slice(&updated);
                    return out;
                }
                return payload.to_vec();
            }
            0x01 => {
                let mut decoder = GzDecoder::new(body);
                let mut json = Vec::new();
                if decoder.read_to_end(&mut json).is_err() {
                    return payload.to_vec();
                }
                let Some(updated) = update_json(&json) else {
                    return payload.to_vec();
                };
                let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
                if encoder.write_all(&updated).is_err() {
                    return payload.to_vec();
                }
                match encoder.finish() {
                    Ok(compressed) => {
                        let mut out = Vec::with_capacity(compressed.len() + 1);
                        out.push(0x01);
                        out.extend_from_slice(&compressed);
                        return out;
                    }
                    Err(_) => return payload.to_vec(),
                }
            }
            _ => {}
        }
    }
    // 兼容未带压缩标志的裸 JSON 载荷（历史数据 / 单元测试直调）。
    update_json(payload).unwrap_or_else(|| payload.to_vec())
}

#[cfg(test)]
mod tests;
