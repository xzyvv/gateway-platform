//! OPC UA 读结果的质量判定与批量回填（纯函数）。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），行为不变。

use opcua::types::{DataValue, StatusCode};

use crate::config::PointConfig;
use crate::engine::metrics::CollectErrorCode;
use crate::engine::model::{DataPoint, Quality};
use crate::south::protocol::{convert_value, CollectorError, CollectorResult};

use super::frames::extract_value;

/// UA-E2: 单点 StatusCode 非 Good 时的质量原因。
///
/// 格式沿用 `<场景>:<稳定错误码>` 契约：后缀固定 `OTHER`——`CollectErrorCode`
/// 的分桶是固定长度（10 桶），单点坏不属于任何一桶，也不应为它新增桶。
/// 前缀带上 StatusCode 名，让现场能区分「权限不足 / 节点不存在 / 数据源不可用」，
/// 而不是只看到「质量 Bad、无原因」。
///
/// ⚠️ 前缀不得含 `timeout` / `communication` / `disconnect` / `connection`
/// 小写子串：北向 OPC UA 服务端按这些子串细分 StatusCode
/// （见 `north/server/opcua_server.rs::map_data_point_to_value`）。StatusCode
/// 自带名称是驼峰形式，不会命中这些子串。
pub(crate) fn status_quality_reason(code: &StatusCode) -> String {
    format!(
        "opcua_status_{}:{}",
        code.sub_code().name(),
        CollectErrorCode::Other.code()
    )
}

/// UA-E2: DataValue 状态码 →（质量码，质量原因）。
///
/// Good 不带原因；Bad / Uncertain 一律带可辨识原因，且**不参与**链路失败计数
/// （链路健康只取决于 server 是否响应了本次 Read 请求）。
pub(crate) fn quality_from_status(status: Option<&StatusCode>) -> (Quality, String) {
    match status {
        Some(code) if code.is_good() => (Quality::Good, String::new()),
        Some(code) if code.is_uncertain() => (Quality::Uncertain, status_quality_reason(code)),
        Some(code) => (Quality::Bad, status_quality_reason(code)),
        // 无状态码按 Bad 处理，原因明确标注「Bad」，不伪造 Good。
        None => (Quality::Bad, status_quality_reason(&StatusCode::Bad)),
    }
}

/// ROI-25：DataValue 带 Bad/Uncertain 状态且取不到值时，是服务端明确拒绝
/// 该点位（地址不存在、权限不足等），不是报文解码失败。
pub(crate) fn rejected_status(dv: &DataValue) -> Option<CollectorError> {
    match dv.status.as_ref() {
        Some(code) if !code.is_good() => Some(CollectorError::DeviceRejected(format!(
            "OPC UA read rejected: {}",
            status_quality_reason(code)
        ))),
        _ => None,
    }
}

/// UA-R3 / UA-R8：把服务端返回的 `DataValue` 按**请求下标**回填。
///
/// 结果数不足时只对缺失的下标逐点报 `InvalidFrame`，不得错位挂到其它点位上。
/// 抽成纯函数是为了让单测能直接覆盖「短结果」与「顺序对应」两种场景。
pub(crate) fn fill_batch_results(
    points: &[PointConfig],
    parse_ok: &[bool],
    parse_errors: &[String],
    data_values: &[DataValue],
    now: i64,
    mut set: impl FnMut(usize, CollectorResult<DataPoint>),
) {
    let mut err_idx = 0;
    for (i, p) in points.iter().enumerate() {
        if !parse_ok[i] {
            let msg = parse_errors
                .get(err_idx)
                .cloned()
                .unwrap_or_else(|| "invalid node id".into());
            err_idx += 1;
            set(i, Err(CollectorError::InvalidFrame(msg)));
            continue;
        }

        if i >= data_values.len() {
            set(
                i,
                Err(CollectorError::InvalidFrame(
                    "OPC UA batch read returned fewer results than expected".into(),
                )),
            );
            continue;
        }

        let dv = &data_values[i];
        let raw_value = match extract_value(dv) {
            Ok(v) => v,
            Err(e) => {
                // ROI-25：Bad 状态且无值 = 服务端明确拒绝该点位
                set(i, Err(rejected_status(dv).unwrap_or(e)));
                continue;
            }
        };
        // 与单点读/其它协议同口径：批量路径也必须应用点位换算与 CT/PT 变比。
        let value = convert_value(p, raw_value);

        // UA-E2: 与单点路径同口径——Bad / Uncertain 必须带可辨识原因。
        let (quality, quality_reason) = quality_from_status(dv.status.as_ref());

        let source_ts = dv
            .source_timestamp
            .as_ref()
            .map(|t| t.as_chrono().timestamp_millis())
            .unwrap_or(0);

        set(
            i,
            Ok(DataPoint {
                point_id: p.id.clone(),
                device_id: p.device_id.clone().unwrap_or_default(),
                value,
                raw_value,
                raw_type: "opcua".into(),
                quality,
                quality_reason,
                timestamp: now,
                source_ts,
                stale_count: 0,
                value_text: None,
            }),
        );
    }
}
