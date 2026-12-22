//! 统一错误码表（业务码的唯一来源）
//!
//! 码值曾在各 handler / 中间件里直接写数字（`ApiResponse::err(4003, ..)`、
//! `ApiError { code: 8005, .. }`），前端再手工抄一份，
//! 结果是「后端加码、前端没登记」「同一语义两个码」反复发生。本模块把
//! **码值 + 含义 + HTTP 映射**收敛到一处：
//!
//! - 后端新增错误码：先在这里加常量并登记到 [`ALL_CODES`]，调用处一律
//!   `use crate::web::error_codes as codes;` 引用常量，不再写字面量
//! - 前端文案表 `gateway-web/js/error-codes.js` 由本表自动生成（禁止手改）：
//!   改完 [`ALL_CODES`] 后运行
//!   `cargo test -p gateway-api --lib -- --ignored regen_frontend_error_codes`
//! - 防漂移：`frontend_error_code_table_matches_backend` 校验生成文件与
//!   [`ALL_CODES`] 完全一致；`no_literal_codes_outside_code_table` 兜住
//!   「handler 里又写死裸数字」的回归
//!
//! ## 分段约定（改段前先想清楚 HTTP 语义）
//!
//! | 段 | 语义 | HTTP |
//! |---|---|---|
//! | `0` | 成功 | 200 |
//! | `1xxx` | 配置 / 序列化 | 400（1000 由客户端提交触发） |
//! | `2xxx` | 本地 IO | 500 |
//! | `3xxx` | 协议 / 对端无应答 | 500；3001 → 504 |
//! | `4xxx` | 客户端可纠正 | 400；4004 → 404；4010 → 409；4290 → 429 |
//! | `5xxx` | 服务端执行失败 | 500；5003 → 503 |
//! | `6xxx` | 业务校验（设备分组） | 400 |
//! | `7xxx` | 保留（原授权段，已废弃，不下发新码） | 403 |
//! | `8xxx` | 鉴权 | 8000-8002 → 401；8003-8099 → 403 |
//! | `9999` | 内部错误 | 500 |
//!
//! `9xxx` 段已废弃（原「资源不存在」9000 与 4004 重复），统一用 4004。

use axum::http::StatusCode;

// ===== 0 / 1xxx / 2xxx / 3xxx =====

/// 成功（`code == 0` 是唯一成功码）
pub const OK: i32 = 0;
/// 配置错误 **或** 请求体 JSON 解析失败
pub const CONFIG_OR_JSON: i32 = 1000;
/// 本地 IO 失败
pub const IO: i32 = 2000;
/// 协议层错误（帧非法 / CRC / 编解码）
pub const PROTOCOL: i32 = 3000;
/// 设备或总线在超时内没有应答（HTTP 504）
pub const NO_REPLY: i32 = 3001;

// ===== 4xxx：客户端可纠正 =====

/// 参数非法（`ApiError::bad_request` 的默认码）
pub const BAD_REQUEST: i32 = 4000;
/// 未指定总线 / 设备必填字段为空
pub const BUS_MISSING: i32 = 4001;
/// 参数校验未通过：点位字段、协议不支持等
pub const INVALID_PARAM: i32 = 4002;
/// 配置应用失败（校验通过但落盘/热重载失败）
pub const CONFIG_APPLY_FAILED: i32 = 4003;
/// 资源不存在（设备 / 总线 / 点位 / 版本）
pub const NOT_FOUND: i32 = 4004;
/// 用户域：用户名或显示名不合法（保留，新代码用 4000）
pub const USER_INVALID: i32 = 4005;
/// 用户域：用户不存在（保留，新代码用 4004）
pub const USER_NOT_FOUND: i32 = 4006;
/// 用户域：角色不合法（保留，新代码用 4000）
pub const ROLE_INVALID: i32 = 4007;
/// 公式求值失败（用户配置的公式非法，客户端可纠正）
pub const FORMULA_INVALID: i32 = 4008;
/// id 冲突（恢复点位时目标 id 已存在）
pub const DUPLICATE_ID: i32 = 4009;
/// 资源状态冲突（HTTP 409）：消费者已在运行、MQTT 已启用、写入冲突等。
///
/// 与 [`DUPLICATE_ID`] 区分：那是「同一个 id 再来一次」，这是「当前状态不允许
/// 该操作」。此前 `ApiError::conflict` 复用 4009，导致同一码在
/// `ApiError` 路径是 409、在 `ApiResponse::err` 路径是 400。
pub const STATE_CONFLICT: i32 = 4010;
/// 写入值超出点位配置的允许范围（`write_min` / `write_max`）
///
/// 越界写入会被**直接拒绝、不下发到设备**：限幅会悄悄改写用户意图，
/// 现场表现为「我明明写了却没生效」，比明确报错更难排查。
pub const WRITE_OUT_OF_RANGE: i32 = 4011;
/// 总线忙（协议工具会话租约冲突；通用路径 HTTP 400，协议工具会话经
/// [`tool_session_http_status`] 返回 HTTP 200 + 业务码）
pub const BUS_BUSY: i32 = 4090;
/// 请求 Content-Type 不受支持（由 envelope 从 HTTP 415 归一）
pub const UNSUPPORTED_MEDIA_TYPE: i32 = 4150;
/// 请求体结构不合法（由 envelope 从 HTTP 422 归一）
pub const UNPROCESSABLE: i32 = 4220;
/// 请求过于频繁（限流中间件；HTTP 429 + `Retry-After`）
pub const RATE_LIMITED: i32 = 4290;
/// 总线离线（协议工具会话；通用路径 HTTP 400，协议工具会话返回 HTTP 200 + 业务码）
pub const BUS_OFFLINE: i32 = 4503;

// ===== 5xxx：服务端执行失败 =====

/// MQTT 北向发布失败
pub const MQTT: i32 = 5000;
/// 上传的证书无法解析
pub const CERT_PARSE_FAILED: i32 = 5001;
/// 本地队列 / 存储故障（SQLite 读写失败、数据库被锁等）
pub const QUEUE_ERROR: i32 = 5002;
/// 依赖能力暂不可用（HTTP 503）
pub const SERVICE_UNAVAILABLE: i32 = 5003;
/// 点位写入**明确失败**（能证明写没有生效，可安全重试）
pub const WRITE_FAILED: i32 = 5101;
/// 点位写入**结果未知**（设备可能已执行，禁止自动重试，先读回核实）
pub const WRITE_UNCERTAIN: i32 = 5102;

// ===== 7xxx / 8xxx =====

/// 未认证 / token 失效
pub const UNAUTHORIZED: i32 = 8000;
/// 越权访问他人资源（资源归属不符）
pub const API_KEY_SCOPE: i32 = 8004;
/// 拒绝通过普通配置写修改 web 凭据等敏感字段
pub const SENSITIVE_FIELD_DENIED: i32 = 8005;
/// CSRF 校验失败（Cookie 会话写请求缺少或错误的 X-CSRF-Token）
pub const CSRF_FAILED: i32 = 8006;
/// Origin / Referer 校验失败（跨站写请求或跨站 WebSocket 升级）
pub const ORIGIN_DENIED: i32 = 8007;
/// 权限不足：当前会话角色（viewer/operator）无权执行该操作或访问该路径
pub const FORBIDDEN: i32 = 8008;
/// 实时 WebSocket 连接数超限（HTTP 503）
pub const REALTIME_LIMIT: i32 = 8101;
/// 网关内部错误
pub const INTERNAL: i32 = 9999;

/// 全部已知业务码（不含成功码 0）及其含义。
///
/// 前端 `gateway-web/js/error-codes.js` 由本表生成；新增码必须同时登记，
/// 否则 `no_literal_codes_outside_code_table` 与 `frontend_error_code_table_matches_backend`
/// 都会失败。
pub const ALL_CODES: &[(i32, &str)] = &[
    (CONFIG_OR_JSON, "配置或请求体解析失败"),
    (IO, "本地 IO 失败"),
    (PROTOCOL, "协议层错误"),
    (NO_REPLY, "设备或总线未应答"),
    (BAD_REQUEST, "参数非法"),
    (BUS_MISSING, "未指定总线或必填字段为空"),
    (INVALID_PARAM, "参数校验未通过"),
    (CONFIG_APPLY_FAILED, "配置应用失败"),
    (NOT_FOUND, "资源不存在"),
    (USER_INVALID, "用户名或显示名不合法"),
    (USER_NOT_FOUND, "用户不存在"),
    (ROLE_INVALID, "角色不合法"),
    (FORMULA_INVALID, "公式求值失败"),
    (DUPLICATE_ID, "id 已存在"),
    (STATE_CONFLICT, "资源状态冲突"),
    (WRITE_OUT_OF_RANGE, "写入值超出允许范围"),
    (BUS_BUSY, "总线忙"),
    (UNSUPPORTED_MEDIA_TYPE, "Content-Type 不受支持"),
    (UNPROCESSABLE, "请求体结构不合法"),
    (RATE_LIMITED, "请求过于频繁"),
    (BUS_OFFLINE, "总线离线"),
    (MQTT, "MQTT 发布失败"),
    (CERT_PARSE_FAILED, "证书解析失败"),
    (QUEUE_ERROR, "本地队列或存储故障"),
    (SERVICE_UNAVAILABLE, "依赖能力暂不可用"),
    (WRITE_FAILED, "点位写入失败（可安全重试）"),
    (WRITE_UNCERTAIN, "点位写入结果未知（先读回核实）"),
    (UNAUTHORIZED, "未认证或登录已失效"),
    (API_KEY_SCOPE, "越权访问他人资源"),
    (SENSITIVE_FIELD_DENIED, "敏感字段拒绝修改"),
    (CSRF_FAILED, "CSRF 校验失败"),
    (ORIGIN_DENIED, "来源校验失败"),
    (FORBIDDEN, "权限不足"),
    (REALTIME_LIMIT, "实时连接数超限"),
    (INTERNAL, "网关内部错误"),
];

/// 是否为已知业务码（成功码 0 不算「错误码」）。
pub fn is_known(code: i32) -> bool {
    ALL_CODES.iter().any(|(c, _)| *c == code)
}

/// 业务码 → HTTP 状态码。
///
/// 这是 [`crate::web::types::ApiResponse`] 的唯一映射入口：业务码只要走
/// `ApiResponse::err`，HTTP 状态就不必在 handler 里重复判断。
///
/// 与 `ApiError` 手工设置 `status` 的路径相比，本函数保证「同一码永远同一状态」。
pub fn http_status(code: i32) -> StatusCode {
    match code {
        OK => StatusCode::OK,
        // 对端（现场设备/总线）未应答是上游超时，不是网关自身故障
        NO_REPLY => StatusCode::GATEWAY_TIMEOUT,
        // 限流：必须是 429，否则前端「稍后再试」的分支不生效
        RATE_LIMITED => StatusCode::TOO_MANY_REQUESTS,
        // 依赖能力/连接数上限：503 表达「稍后可能恢复」，与 500 区分
        SERVICE_UNAVAILABLE | REALTIME_LIMIT => StatusCode::SERVICE_UNAVAILABLE,
        // 资源不存在：语义是 404，不能落进 4xxx 的 400 兜底
        NOT_FOUND => StatusCode::NOT_FOUND,
        // 状态冲突：语义是 409，与 ApiError::conflict 保持同一口径
        STATE_CONFLICT => StatusCode::CONFLICT,
        // 配置或请求体解析失败：由客户端提交触发，与 ApiError 的 400 对齐
        CONFIG_OR_JSON => StatusCode::BAD_REQUEST,
        4000..=4999 => StatusCode::BAD_REQUEST,
        6000..=6999 => StatusCode::BAD_REQUEST,
        7000..=7999 => StatusCode::FORBIDDEN,
        8000..=8002 => StatusCode::UNAUTHORIZED,
        8003..=8099 => StatusCode::FORBIDDEN,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// 协议工具会话（直发帧 / 扫描 / 探测等）的 HTTP 状态映射。
///
/// 通用路径一律使用 [`http_status`]；唯独协议工具场景需要把「接口调用成功，
/// 但设备没回 / 帧坏 / 总线忙或离线」与 HTTP 层解耦：HTTP 仍为 200，由非零
/// 业务码与响应体 `frame_error` 表达设备侧失败，前端/脚本不按 HTTP 状态弹网络错误。
///
/// 该例外集中定义在本函数（而不是在 session 层另写一张表），保证：
/// - 同一业务码在通用路径与协议工具会话的 HTTP 语义都有唯一登记处；
/// - 低于 200 的设备侧判定不会随 `http_status` 分段调整而漂移（有单测锁定）。
pub fn tool_session_http_status(code: i32) -> StatusCode {
    match code {
        NO_REPLY | PROTOCOL | BUS_BUSY | BUS_OFFLINE => StatusCode::OK,
        other => http_status(other),
    }
}

/// 失败分类：告诉客户端「该改什么」，避免只能靠码值硬猜。
///
/// - `client`：改请求参数 / 换名字 / 先处理冲突资源
/// - `device`：查总线与现场设备（接线、从站地址、采集是否在跑）
/// - `auth`：换凭证、重新登录或补充权限
/// - `server`：记日志联系维护方
/// - `ok`：成功
pub fn category(code: i32) -> &'static str {
    match code {
        OK => "ok",
        // 总线忙/离线是设备侧状态，不是用户填错参数
        BUS_BUSY | BUS_OFFLINE => "device",
        1000..=1999 => "client",
        2000..=2999 => "server",
        3000..=3999 => "device",
        4000..=4999 | 6000..=6999 => "client",
        // 9999 落在 9xxx 段，不能被 auth 区间兜底吞掉
        5000..=5999 | INTERNAL => "server",
        // 7000..=7999 为原授权保留段（不再下发新码），与 8xxx 同归 auth 分类
        7000..=8999 => "auth",
        _ => "server",
    }
}

/// 同请求原样重发是否可能成功（`Retry-After` 之外，不保证幂等）。
///
/// 核心边界：`WRITE_UNCERTAIN(5102)` **必须为 false**——设备可能已执行，
/// 自动重发会重复动作（重复脉冲、重复累加）。这类错误只能先读回核实。
pub fn retryable(code: i32) -> bool {
    match code {
        // 写不确定：重试可能造成重复动作
        WRITE_UNCERTAIN => false,
        // 这些码落在 4xxx 段但语义是设备/服务端瞬时故障，必须先于下面的
        // 「4xxx 一律不可重试」判断（4090、4503、4290 都是这种情况）
        NO_REPLY | PROTOCOL | BUS_BUSY | BUS_OFFLINE | IO | MQTT | QUEUE_ERROR
        | SERVICE_UNAVAILABLE | WRITE_FAILED | REALTIME_LIMIT | INTERNAL | RATE_LIMITED => true,
        // 客户端可纠正错误、鉴权、权限：重发同样请求结果不会变
        4000..=4999 | 6000..=6999 | 7000..=8999 => false,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_table_has_no_duplicates() {
        let mut seen = std::collections::BTreeSet::new();
        for (code, _) in ALL_CODES {
            assert!(seen.insert(*code), "重复登记的错误码: {code}");
        }
    }

    #[test]
    fn http_status_follows_segment_rules() {
        // 客户端可纠正
        for code in [
            BAD_REQUEST,
            BUS_BUSY,
            UNSUPPORTED_MEDIA_TYPE,
            FORMULA_INVALID,
        ] {
            assert_eq!(http_status(code), StatusCode::BAD_REQUEST, "code={code}");
        }
        // 资源不存在：4004 必须是 404（与 ApiError::not_found 一致）
        assert_eq!(http_status(NOT_FOUND), StatusCode::NOT_FOUND);
        // 状态冲突：4010 必须是 409（与 ApiError::conflict 一致）
        assert_eq!(http_status(STATE_CONFLICT), StatusCode::CONFLICT);
        // id 冲突仍是 400：它不是「当前状态不允许」，而是「id 已被占用」
        assert_eq!(http_status(DUPLICATE_ID), StatusCode::BAD_REQUEST);
        // 配置/JSON：与 ApiError 的 400 对齐
        assert_eq!(http_status(CONFIG_OR_JSON), StatusCode::BAD_REQUEST);
        // 限流必须是 429
        assert_eq!(http_status(RATE_LIMITED), StatusCode::TOO_MANY_REQUESTS);
        // 鉴权：未认证 401，权限不足 403
        assert_eq!(http_status(UNAUTHORIZED), StatusCode::UNAUTHORIZED);
        for code in [API_KEY_SCOPE, SENSITIVE_FIELD_DENIED] {
            assert_eq!(http_status(code), StatusCode::FORBIDDEN, "code={code}");
        }
        // 依赖能力
        assert_eq!(
            http_status(SERVICE_UNAVAILABLE),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(http_status(REALTIME_LIMIT), StatusCode::SERVICE_UNAVAILABLE);
        // 上游超时
        assert_eq!(http_status(NO_REPLY), StatusCode::GATEWAY_TIMEOUT);
        // 服务端
        for code in [
            IO,
            PROTOCOL,
            QUEUE_ERROR,
            WRITE_FAILED,
            WRITE_UNCERTAIN,
            INTERNAL,
        ] {
            assert_eq!(
                http_status(code),
                StatusCode::INTERNAL_SERVER_ERROR,
                "code={code}"
            );
        }
        assert_eq!(http_status(OK), StatusCode::OK);
    }

    /// 设备侧业务码 HTTP 口径：通用路径按 `http_status`，协议工具会话统一由
    /// `tool_session_http_status` 保留 200（并带非零业务码），两者差异显式锁定。
    #[test]
    fn tool_session_http_status_documents_device_side_exception() {
        for code in [NO_REPLY, PROTOCOL, BUS_BUSY, BUS_OFFLINE] {
            assert_eq!(
                tool_session_http_status(code),
                StatusCode::OK,
                "协议工具会话设备侧失败应为 HTTP 200，code={code}"
            );
            assert_ne!(
                http_status(code),
                StatusCode::OK,
                "通用路径不得把设备侧失败当 HTTP 成功，code={code}"
            );
        }
        // 非设备侧失败直接复用通用映射，不得另立口径
        for code in [BAD_REQUEST, BUS_MISSING, INVALID_PARAM, NOT_FOUND] {
            assert_eq!(tool_session_http_status(code), http_status(code));
        }
    }

    /// 防漂移（强）：`src/web` 下（本文件除外）不允许再出现字面量业务码。
    ///
    /// 早期只校验「字面量必须已登记」，漏洞是：写字面量永远不会报错，于是
    /// 码值散落、语义与常量名分叉（同一 4001 在 devices 里表示「设备校验失败」，
    /// 在码表里是 BUS_MISSING）。O1 把 40 处字面量全部改为常量引用后，这里
    /// 收紧为「零字面量」——新增 handler 再写裸数字会直接红。
    #[test]
    fn no_literal_codes_outside_code_table() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/web");
        let mut files = Vec::new();
        collect_rs(&root, &mut files);
        assert!(!files.is_empty(), "没找到源码文件，路径不对？");

        let mut offenders = Vec::new();
        for file in files {
            if file.file_name().and_then(|n| n.to_str()) == Some("error_codes.rs") {
                continue;
            }
            let src = std::fs::read_to_string(&file).expect("read source");
            for code in extract_literal_codes(&src) {
                offenders.push((file.display().to_string(), code));
            }
        }
        assert!(
            offenders.is_empty(),
            "handler/中间件里出现了字面量错误码，请改用 `codes::XXX`：{offenders:?}"
        );
    }

    #[test]
    fn retryable_and_category_cover_all_codes() {
        for (code, label) in ALL_CODES {
            let code = *code;
            assert_ne!(category(code), "ok", "{label}({code}) 必须分类");
            assert!(
                matches!(category(code), "client" | "device" | "auth" | "server"),
                "{label}({code}) 分类非法: {}",
                category(code)
            );
        }
        assert_eq!(category(0), "ok");

        // 写不确定禁止自动重试：设备可能已执行，重发会造成重复动作
        assert!(!retryable(WRITE_UNCERTAIN));
        assert!(retryable(WRITE_FAILED));
        // 4xxx 段里的设备/限流码不能被「4xxx 一律不可重试」的区间兜底吞掉
        assert!(retryable(BUS_BUSY), "busy 应可重试");
        assert!(retryable(BUS_OFFLINE), "offline 应可重试");
        assert!(retryable(RATE_LIMITED), "限流应可重试");
        // 客户端可纠正 / 鉴权 / 权限：重发无意义
        assert!(!retryable(NOT_FOUND));
        assert!(!retryable(INVALID_PARAM));
        assert!(!retryable(UNAUTHORIZED));
        // 9999 不能因为落在 9xxx 被归到 auth
        assert_eq!(category(INTERNAL), "server");
    }

    /// 前端业务码表生成文件（相对 `gateway-api/` 目录）。
    const FRONTEND_CODE_TABLE_REL: &str = "../gateway-web/js/error-codes.js";

    fn frontend_code_table_path() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(FRONTEND_CODE_TABLE_REL)
    }

    /// 按 [`ALL_CODES`] 渲染前端 JS 码表（按码值升序，单引号转义）。
    fn render_frontend_code_table() -> String {
        let mut lines = vec![
            "/* 由后端 gateway-api/src/web/error_codes.rs 自动生成，禁止手改。".to_string(),
            "   重新生成：cargo test -p gateway-api --lib -- --ignored regen_frontend_error_codes */"
                .to_string(),
            "(function(){".to_string(),
            "  'use strict';".to_string(),
            "  window.GW_ERROR_CODES = {".to_string(),
        ];
        let mut entries: Vec<(i32, &str)> = ALL_CODES.to_vec();
        entries.sort_by_key(|(code, _)| *code);
        for (code, label) in entries {
            let escaped = label.replace('\\', "\\\\").replace('\'', "\\'");
            lines.push(format!("    {code}: '{escaped}',"));
        }
        lines.push("  };".to_string());
        lines.push("})();".to_string());
        let mut body = lines.join("\n");
        body.push('\n');
        body
    }

    /// 防漂移（强）：前端码表必须与后端 [`ALL_CODES`] 字节级一致。
    ///
    /// 任何新增/修改/删除错误码而没重新生成前端表，本测试立即失败。
    #[test]
    fn frontend_error_code_table_matches_backend() {
        let path = frontend_code_table_path();
        let expected = render_frontend_code_table();
        let actual = std::fs::read_to_string(&path).unwrap_or_else(|e| {
            panic!(
                "缺少前端错误码表 {}：{e}\n请运行: cargo test -p gateway-api --lib -- --ignored regen_frontend_error_codes",
                path.display()
            )
        });
        assert_eq!(
            actual, expected,
            "前端错误码表与后端 ALL_CODES 不一致；请运行: cargo test -p gateway-api --lib -- --ignored regen_frontend_error_codes"
        );
        // 所有后端错误码都必须出现在生成表中（防止生成逻辑漏项）
        for (code, _) in ALL_CODES {
            assert!(
                actual.contains(&format!("    {code}: '")),
                "生成表缺少业务码 {code}: {}",
                path.display()
            );
        }
    }

    /// 手动刷新前端码表：仅在合法的错误码变更后运行，并把生成的
    /// `gateway-web/js/error-codes.js` 随提交一并带上（可审计）。
    #[test]
    #[ignore = "仅在错误码表变更后手动运行以刷新前端码表"]
    fn regen_frontend_error_codes() {
        let path = frontend_code_table_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap_or_else(|e| panic!("创建目录失败: {e}"));
        }
        std::fs::write(&path, render_frontend_code_table())
            .unwrap_or_else(|e| panic!("写入前端错误码表失败: {e}"));
        eprintln!("已写入前端错误码表: {}", path.display());
    }

    fn collect_rs(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect_rs(&path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    /// 提取 `::err(1234` 与 `code: 1234` 两种字面量写法。
    ///
    /// 只看 3 位以上的数字：`code: 0` 是成功码，不属于错误码。
    fn extract_literal_codes(src: &str) -> Vec<i32> {
        let mut out = Vec::new();
        for marker in ["::err(", "code:"] {
            let mut rest = src;
            while let Some(idx) = rest.find(marker) {
                let after = &rest[idx + marker.len()..];
                let digits: String = after
                    .chars()
                    .skip_while(|c| c.is_whitespace())
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                if digits.len() >= 3 {
                    if let Ok(v) = digits.parse::<i32>() {
                        out.push(v);
                    }
                }
                rest = &rest[idx + marker.len()..];
            }
        }
        out
    }
}
