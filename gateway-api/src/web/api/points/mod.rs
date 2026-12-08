//! 数据点位相关 Web API（F3 批量编辑 / F5 手动触发采集 / 批量导入）

use std::sync::Arc;

use axum::extract::{Json, Path, State};

use axum::response::IntoResponse;
use serde::{Deserialize, Serialize};

use crate::web::types::{ApiError, ApiResponse, AppState};
use gateway_core::engine::write::WriteOutcome;

/// 点位批量请求体（统一入口 `POST /api/point-tools/batch`）
///
/// R3 合并：原 `/api/points/batch`（裸数组 upsert）与 `/api/points/batch/edit`
/// （增/改/删）合并为同一端点，按请求体形状分派：
/// - 直接传 `[{...point}, ...]` → 等价 `upsert`（同 id 覆盖，旧调用零改动）；
/// - 传对象 → 按 `action` 字段分派：`{"action":"upsert","points":[...]}` 或
///   `{"action":"edit","add":[...],"update":[...],"delete":["id"]}`。
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum PointsBatchReq {
    /// 兼容旧调用：裸点位数组
    BareUpsert(Vec<gateway_core::config::PointConfig>),
    /// 统一入口：带 action 的对象
    Action(PointsBatchAction),
}

/// 统一入口的 action 分支
#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum PointsBatchAction {
    /// 批量插入/覆盖（同 id 覆盖）
    Upsert {
        points: Vec<gateway_core::config::PointConfig>,
    },
    /// 批量增/改/删（删除进回收站）
    Edit {
        #[serde(default)]
        add: Vec<gateway_core::config::PointConfig>,
        #[serde(default)]
        update: Vec<gateway_core::config::PointConfig>,
        #[serde(default)]
        delete: Vec<String>,
    },
}

/// 点位导出响应体（`GET /api/point-tools/export`）
#[derive(Debug, Serialize)]
pub struct PointsExportResp {
    /// 导出的配置点位总数
    pub total: usize,

    /// 配置点位快照（**不含**模板设备展开出来的点位）
    pub points: Vec<gateway_core::config::PointConfig>,
}

/// 轻量寻址索引条目（`GET /api/point-tools/address-index`）。
///
/// 只返回核对点位身份与寻址所需的字段，**不包含**采集周期、换算、告警、
/// 写入白名单等完整点位配置，避免为了做 ID / DI 冲突预检而开放整份配置读取。
#[derive(Debug, Serialize)]
pub struct PointAddressEntry {
    /// 点位唯一标识
    pub id: String,

    /// 所属设备 id（模板展开点位同样带设备 id）
    pub device_id: Option<String>,

    /// 协议
    pub protocol: String,

    /// DLT645/CJT188 数据标识；其它协议通常为空
    pub data_id: Option<String>,

    /// 点位的 address 原值（表计场景下可能是被误存的旧 DI）
    pub address: String,

    /// 总线名
    pub bus: String,

    /// 点位显示名
    pub name: String,

    /// `config` = 显式配置点位（可走批量编辑写回）；
    /// `template` = 设备模板展开出来的运行期点位（只参与占用/冲突核对，不能直接更新）。
    pub source: &'static str,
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

/// 轻量寻址索引响应（`GET /api/point-tools/address-index`）。
#[derive(Debug, Serialize)]
pub struct PointsAddressIndexResp {
    /// `points` 的实际条数（显式 + 模板展开）
    pub total: usize,

    /// 显式配置点位条数（与 `/api/point-tools/export` 的 `total` 同口径）
    pub explicit_total: usize,

    /// 模板展开点位条数；无模板设备时为 0
    pub template_total: usize,

    /// 是否已把全部模板设备成功展开进 `points`。
    ///
    /// `false` 时调用方不能把“未见冲突”当成运行期无冲突，须保守转人工核对。
    pub template_expanded: bool,

    /// 模板展开失败原因（`template_expanded=false` 时给出）
    pub template_error: Option<String>,

    /// 运行期寻址索引（显式点位在前，模板展开点位在后）
    pub points: Vec<PointAddressEntry>,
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
