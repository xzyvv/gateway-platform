//! 数据点位相关 Web API（F3 批量编辑 / F5 手动触发采集 / 批量导入）

use std::sync::Arc;

use axum::extract::{Json, Path, State};

use axum::response::IntoResponse;
use serde::Deserialize;

use crate::web::types::{ApiError, ApiResponse, AppState};
use gateway_core::engine::write::WriteOutcome;

/// 点位写入请求体（唯一写入口 `POST /api/point-tools/write`）
///
/// 契约：`{ "writes": [ { "id": "<point_id>", "value": <f64> } ] }`。
/// 条目字段沿用既有批写接口的 `id`（前端无需改字段名），同时接受
/// `point_id` 作为等价别名。
#[derive(Debug, Deserialize)]
pub struct PointsWriteBatchReq {
    pub writes: Vec<PointWriteEntry>,
    /// DD-56：真实操作人（远程控制弹窗的输入框）。为空时审计回退到 `api`。
    #[serde(default)]
    pub operator: Option<String>,
    /// ROI-09：幂等键。同一个 key 在有效期内重复提交返回首次结果，
    /// 不再重复下发（上游超时重试不会把已成功的点写第二遍）。
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

/// 批量即时读取请求体（`POST /api/point-tools/read`）
///
/// 供写入后批量读回核实使用：一次请求按总线分组批量读，避免前端逐点串行读。
#[derive(Debug, Deserialize)]
pub struct PointsReadBatchReq {
    pub ids: Vec<String>,
}

/// 写入的单个条目：点位 id + 目标值（`id` / `point_id` 两种写法等价）
#[derive(Debug, Deserialize)]
pub struct PointWriteEntry {
    #[serde(alias = "point_id")]
    pub id: String,
    pub value: f64,
}

/// 写入模式（单/批分派口径）——与 core 的统一写执行器共用同一枚举。
pub(crate) use gateway_core::engine::write::WriteMode;

/// 单条写结果（与入参逐位对应）
#[derive(Debug)]
pub(crate) struct WriteItemResult {
    pub point_id: String,
    pub value: f64,
    pub error: Option<WriteItemError>,
    /// 后端写后校验 / 结果未知读回核实得到的实际读回值（未启用或读回失败为 None）
    pub readback: Option<f64>,
    /// 后端写后校验结论：None 未启用；Some(true) 读回一致；Some(false) 校验未通过
    pub verified: Option<bool>,
}

/// 单条失败信息
#[derive(Debug)]
pub(crate) struct WriteItemError {
    pub message: String,
    pub quality: Option<gateway_core::engine::model::Quality>,
    /// 写结果三态：`Failed` 明确失败（可安全重试），`Uncertain` 结果未知
    /// （设备可能已执行，**禁止**自动重试）。
    ///
    /// 判据只有一条：能否证明写没有生效。见
    /// [`gateway_core::engine::write::WriteOutcome`]。
    pub outcome: WriteOutcome,
}

/// 按写结果三态给出单条写失败的**业务码**（码值定义见 [`crate::web::error_codes`]）。
///
/// - `Uncertain` → 5102（结果未知，禁止自动重试）；
/// - 其余 → 5101（明确失败，可安全重试）。
pub(crate) fn write_failure_code(outcome: WriteOutcome) -> i32 {
    match outcome {
        WriteOutcome::Uncertain => crate::web::error_codes::WRITE_UNCERTAIN,
        WriteOutcome::Failed | WriteOutcome::Ok => crate::web::error_codes::WRITE_FAILED,
    }
}

/// 按写结果三态给出单条写失败的**顶层提示文案**。
pub(crate) fn write_failure_message(err: &WriteItemError) -> String {
    match err.outcome {
        WriteOutcome::Uncertain => format!("写入结果未知：{}", err.message),
        WriteOutcome::Failed | WriteOutcome::Ok => format!("写入失败：{}", err.message),
    }
}

mod handlers;
mod routes;

pub(crate) use handlers::*;
pub(crate) use routes::points_routes;
