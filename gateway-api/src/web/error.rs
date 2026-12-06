//! Web API 错误类型
//!
//! 统一 API 错误响应：HTTP 状态码 + 业务错误码 + 消息。
//! 响应体同时包含 `error`（向后兼容）与 `code`/`message`（与 ApiResponse 一致），
//! 前端 axios 拦截器可统一处理。

use axum::{
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};

use super::error_codes as codes;

/// API 错误
pub struct ApiError {
    pub(crate) status: StatusCode,
    /// 业务码，与 `ApiResponse.code` 同一类型（i32）：两个信封共用一个码表，
    /// 类型不同会逼出满屏 `as u32` 转换，也让「同一码两种有/无符号」成为隐患。
    pub(crate) code: i32,
    pub(crate) message: String,
    /// 可选的结构化错误上下文；旧客户端忽略此字段仍可显示 message。
    pub(crate) details: Option<serde_json::Value>,
}

impl ApiError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: codes::BAD_REQUEST,
            message: msg.into(),
            details: None,
        }
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: codes::NOT_FOUND,
            message: msg.into(),
            details: None,
        }
    }
    /// 业务码明确、HTTP 状态由码表决定的错误（如 4011 写入越界 → 400）。
    ///
    /// 避免为每个细分业务码写一个构造器，同时保证状态码与 `ApiError` /
    /// `ApiResponse` 两条路径口径一致（都由 [`codes::http_status`] 推导）。
    pub fn with_code(code: i32, msg: impl Into<String>) -> Self {
        Self {
            status: codes::http_status(code),
            code,
            message: msg.into(),
            details: None,
        }
    }
    /// 状态冲突：当前系统状态不允许该操作（如「已在运行」却又要求启动）。
    ///
    /// 与 `bad_request` 的区别：400 表示「参数本身不对」，409 表示「参数没问题，
    /// 但先要改变系统状态（停掉正在跑的实例 / 关掉冲突的通道）才能做」。
    /// 业务码用专用的 `STATE_CONFLICT(4010)`，不复用「id 已存在」的 4009：
    /// 否则同一码在 `ApiError` 路径是 409、在 `ApiResponse::err` 路径是 400。
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: codes::STATE_CONFLICT,
            message: msg.into(),
            details: None,
        }
    }
    pub fn unauthorized(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: codes::UNAUTHORIZED,
            message: msg.into(),
            details: None,
        }
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: codes::INTERNAL,
            message: msg.into(),
            details: None,
        }
    }
    /// 依赖能力当前不可用（如 outbox 库未打开 → 死信队列无法查询）。
    ///
    /// 与 `internal` 的区别：503 表达「服务暂时不具备该能力，重试/排查依赖后
    /// 可能恢复」，而不是「服务端逻辑出错」。**必须与「查询结果为空」区分开**：
    /// 对死信这类端点，返回空列表会让运维误判为「没有丢过数据」。
    pub fn service_unavailable(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code: codes::SERVICE_UNAVAILABLE,
            message: msg.into(),
            details: None,
        }
    }
    /// License 未导入（无授权文件时的配额/能力拒绝）
    ///
    /// v2.0 语义：没有 license 文件时按「开源版兜底配额」运行
    /// （`config/license.rs` 的 `DEFAULT_ABSENT_QUOTA`：100 点 / 1 协议 / 1 通道）。
    /// 一旦超出该配额，处置动作是**导入授权文件**（而非升级档位），
    /// 故与「授权有效但配额不够」区分开。
    pub fn license_required() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: codes::LICENSE_REQUIRED,
            message: "license required".into(),
            details: None,
        }
    }
    /// License 失效（Expired / Mismatch / Tampered / Invalid 统一对外码）
    pub fn license_expired() -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: codes::LICENSE_INVALID,
            message: "license expired or invalid".into(),
            details: None,
        }
    }
    /// v2.0 配额超限：当前档位支持最多 N 个，本操作后将达 M > N
    /// 状态码 400（业务校验失败），code 4021 客户端可识别
    pub fn quota_exceeded(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: codes::QUOTA_EXCEEDED,
            message: msg.into(),
            details: None,
        }
    }

    /// 按**授权状态**把一次配额拒绝翻译成可执行的错误码。
    ///
    /// v2.0 只有配额约束（无 feature / 档位中间件，见
    /// `docs/design/license-v2-quota.md` §"删除 require_tier_* 中间件"），
    /// 但「为什么不够」的处置动作完全取决于授权状态，三者必须区分：
    ///
    /// | 授权状态 | 码 | 现场看到的处置 |
    /// |---|---|---|
    /// | 失效（过期/设备码不符/被篡改/验签失败） | 7003 | 重新导入或续期授权 |
    /// | 从未导入 | 7001 | 导入 .lic 文件 |
    /// | 有效（档位配额不够） | 4021 | 联系供应商升级档位 |
    ///
    /// 旧实现一律返回 4021「当前授权配额不足」，于是：
    /// - 没导入授权的用户被引导去「升级档位」（错误方向，且他根本没有档位）；
    /// - 授权已过期的用户被告知「配额不足」（真实原因是文件失效）。
    ///
    /// message 取值规则：只有 4021 分支用 `quota_msg`（"当前档位支持最多 N 采集点数，
    /// 当前已 M"）。7001/7003 的拒绝根因是**授权状态本身**，此时配额数字来自兜底值
    /// （无授权时是 `DEFAULT_ABSENT_QUOTA` 的 100 点），把它写进 message 反而误导
    /// 现场去"加点位"而不是"导授权"。7001/7003 用固定英文短句，前端
    /// `BACKEND_MESSAGE_ZH` 已有对应中文翻译。
    pub fn license_denied(state: &gateway_core::license::LicenseState, quota_msg: String) -> Self {
        if state.is_degraded() {
            Self::license_expired()
        } else if !state.present {
            Self::license_required()
        } else {
            Self::quota_exceeded(quota_msg)
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        // 与 `ApiResponse::err` 保持同一信封：多带 `retryable` / `category`，
        // 让两条错误路径的机器可读信息一致（客户端只写一套分派逻辑）。
        let body = serde_json::json!({
            "code": self.code,
            "message": self.message,
            "error": self.message,
            "retryable": codes::retryable(self.code),
            "category": codes::category(self.code),
        });
        let mut body = body;
        if let Some(details) = self.details {
            body["details"] = details;
        }
        (self.status, Json(body)).into_response()
    }
}

/// 将 GatewayError 映射为合适的 HTTP 状态码 + 业务码
impl From<gateway_core::engine::error::GatewayError> for ApiError {
    fn from(e: gateway_core::engine::error::GatewayError) -> Self {
        // core 层的 `code()` 是 u32（核心不依赖 api 层），码值 ≤ 9999，跨界转换安全
        let code = e.code() as i32;
        let status = match &e {
            gateway_core::engine::error::GatewayError::Config(_) => StatusCode::BAD_REQUEST,
            gateway_core::engine::error::GatewayError::Auth(_) => StatusCode::UNAUTHORIZED,
            gateway_core::engine::error::GatewayError::NotFound(_) => StatusCode::NOT_FOUND,
            // 设备无响应 = 上游（现场设备/总线）超时，不是网关自身故障：给 504，
            // 与 OPC UA 侧的 `NoReply → BadTimeout` 保持同一口径。旧实现归 500，
            // 现场据此以为是网关崩了，去重启网关而不是查设备/接线。
            gateway_core::engine::error::GatewayError::NoReply => StatusCode::GATEWAY_TIMEOUT,
            // 公式来自用户配置（4008 属 4xxx 段），非法公式是客户端可纠正错误：
            // 给 400 并保留原文，便于用户直接看到「第几列/哪个变量」。
            gateway_core::engine::error::GatewayError::Formula(_) => StatusCode::BAD_REQUEST,
            gateway_core::engine::error::GatewayError::Protocol(_)
            | gateway_core::engine::error::GatewayError::Io(_)
            | gateway_core::engine::error::GatewayError::Queue(_)
            | gateway_core::engine::error::GatewayError::Mqtt(_)
            | gateway_core::engine::error::GatewayError::Message(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        };
        // P1：500 类错误的 Display 文本常含内部细节（文件路径、SQLite 语句、
        // MQTT broker 地址、设备寄存器调试串），原样回给客户端等于免费的情报收集。
        // 用户可纠正的 4xx/504 保留原文（便于现场排障），内部错误统一泛化 + 日志留痕。
        // 注意：不能用 is_server_error()（504 GATEWAY_TIMEOUT 也返回 true）——
        // 「设备无响应」是用户可纠正的上游错误，必须保留原文供现场排障。
        let is_internal = status == StatusCode::INTERNAL_SERVER_ERROR;
        let client_message = if is_internal {
            "internal server error".to_string()
        } else {
            e.to_string()
        };
        if is_internal {
            tracing::error!(error_code = code, error = %e, "internal error returned to client (detail suppressed)");
        }
        Self {
            status,
            code,
            message: client_message,
            details: None,
        }
    }
}

// 常见错误类型直接转 ApiError，减少 handler 样板
impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: codes::CONFIG_OR_JSON,
            message: e.to_string(),
            details: None,
        }
    }
}

impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: codes::IO,
            message: e.to_string(),
            details: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gateway_core::engine::error::GatewayError;

    /// 契约：设备无响应是**上游超时**（现场设备/总线没回），不是网关自身故障，
    /// 状态码必须是 504 且业务码非 0（0 在信封里表示成功）。
    ///
    /// 旧实现归 500 + code 0：运维看到 500 会去重启网关而不是查设备接线，
    /// 而 code 0 会被前端当成成功、把「没读到」显示成「空数据」。
    #[test]
    fn no_reply_maps_to_gateway_timeout_with_nonzero_code() {
        let err: ApiError = GatewayError::NoReply.into();
        assert_eq!(err.status, StatusCode::GATEWAY_TIMEOUT);
        assert_ne!(err.code, 0, "0 在 API 信封里表示成功，错误不得用 0");
    }

    /// 契约：协议/IO/队列错误仍是网关自身或南向实现问题，保持 500。
    /// 只有「对端没回」升级为 504，避免把所有南向失败都推给上游。
    #[test]
    fn other_gateway_errors_stay_internal() {
        let cases = [
            GatewayError::Protocol("bad crc".into()),
            GatewayError::Io("eof".into()),
            GatewayError::Queue("db locked".into()),
            GatewayError::Mqtt("broker down".into()),
        ];
        for e in cases {
            let err: ApiError = e.into();
            assert_eq!(
                err.status,
                StatusCode::INTERNAL_SERVER_ERROR,
                "不应升级为 504：{}",
                err.message
            );
        }
    }

    /// P1：500 类错误不得把内部细节回给客户端；4xx/504 保留原文供现场排障。
    #[test]
    fn internal_errors_suppress_detail_but_keep_client_correctable_text() {
        let internal = [
            GatewayError::Io("/var/lib/gateway/db.sqlite: permission denied".into()),
            GatewayError::Queue("SELECT * FROM data_queue WHERE ...".into()),
            GatewayError::Mqtt("tcp://10.0.0.5:1883 refused".into()),
            GatewayError::Message("secret path /etc/shadow".into()),
        ];
        for e in internal {
            let err: ApiError = e.into();
            assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(err.message, "internal server error", "内部细节不得外泄");
        }

        let client_facing = [
            (
                GatewayError::Config("invalid baud rate".into()),
                StatusCode::BAD_REQUEST,
            ),
            (
                GatewayError::NotFound("point p1".into()),
                StatusCode::NOT_FOUND,
            ),
            (GatewayError::NoReply, StatusCode::GATEWAY_TIMEOUT),
            (
                GatewayError::Formula("未知变量: setpoint_1".into()),
                StatusCode::BAD_REQUEST,
            ),
        ];
        for (e, status) in client_facing {
            let err: ApiError = e.into();
            assert_eq!(err.status, status);
            assert_ne!(
                err.message, "internal server error",
                "用户可纠正错误应保留原文"
            );
        }
    }

    /// R3：`GatewayError::code()` 与码表必须同码同状态。
    ///
    /// 核心层（gateway-core）不能依赖 api 层，`code()` 里的字面量是手工维护的；
    /// 这里逐变体核对码值与 `http_status`，任何一侧改动未同步都会红。
    #[test]
    fn gateway_error_codes_match_error_code_table() {
        let cases = [
            (GatewayError::Config("x".into()), codes::CONFIG_OR_JSON),
            (GatewayError::Io("x".into()), codes::IO),
            (GatewayError::Protocol("x".into()), codes::PROTOCOL),
            (GatewayError::NoReply, codes::NO_REPLY),
            (GatewayError::Queue("x".into()), codes::QUEUE_ERROR),
            (GatewayError::Mqtt("x".into()), codes::MQTT),
            (GatewayError::Formula("x".into()), codes::FORMULA_INVALID),
            (GatewayError::Auth("x".into()), codes::UNAUTHORIZED),
            (GatewayError::NotFound("x".into()), codes::NOT_FOUND),
            (GatewayError::Message("x".into()), codes::INTERNAL),
        ];
        for (e, expected) in cases {
            let err: ApiError = e.into();
            assert_eq!(
                err.code, expected,
                "码值漂移：expected={expected}, got={}",
                err.code
            );
            assert_eq!(
                err.status,
                codes::http_status(expected),
                "HTTP 状态漂移：code={expected}"
            );
        }
    }
}
