//! 数据点位相关 Web API（F3 批量编辑 / F5 手动触发采集 / 批量导入）

use std::sync::Arc;

use axum::extract::{Json, Path, State};

use axum::response::IntoResponse;
use serde::{Deserialize, Serialize};

use crate::web::types::{ApiError, ApiResponse, AppState};
use gateway_core::engine::write::WriteOutcome;

/// 点位导出响应体（`GET /api/point-tools/export`）
#[derive(Debug, Serialize)]
pub struct PointsExportResp {
    /// 导出的配置点位总数
    pub total: usize,

    /// 配置点位快照（**不含**模板设备展开出来的点位）
    pub points: Vec<gateway_core::config::PointConfig>,
}

/// 模板展开点位数量查询参数（`GET /api/point-tools/template-expanded`）
#[derive(Debug, Deserialize)]
pub struct TemplateExpandedQuery {
    /// 目标设备 id（旧配置缺 id 时可传设备名，按 name 兜底匹配）
    pub device_id: String,
}

/// 模板展开点位数量响应（`GET /api/point-tools/template-expanded`）。
///
/// 只读计算字段，**不进** `GET /api/config` 的持久化结构，避免前端回写污染配置。
#[derive(Debug, Serialize)]
pub struct TemplateExpandedResp {
    /// 请求的设备 id
    pub device_id: String,

    /// 该设备引用的模板名
    pub template: String,

    /// 该设备模板展开出来的点位数量（不含 `cfg.points` 里的显式点位）
    pub total: usize,

    /// 模板是否成功展开；`false` 时 `total` 无意义，调用方须保守处理
    pub expanded: bool,

    /// 展开失败原因（`expanded=false` 时给出）
    pub error: Option<String>,
}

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
