use super::*;
use axum::http::{header, HeaderMap, HeaderValue};

#[test]
fn extract_bearer_token() {
    let mut h = HeaderMap::new();
    h.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer abc123"),
    );
    assert_eq!(extract_token_from_headers(&h), Some("abc123".to_string()));
}

#[test]
fn extract_bearer_token_lowercase() {
    let mut h = HeaderMap::new();
    h.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("bearer abc123"),
    );
    assert_eq!(extract_token_from_headers(&h), Some("abc123".to_string()));
}

#[test]
fn extract_x_api_token() {
    let mut h = HeaderMap::new();
    h.insert("x-api-token", HeaderValue::from_static("xyz789"));
    assert_eq!(extract_token_from_headers(&h), Some("xyz789".to_string()));
}

#[test]
fn extract_no_token() {
    let h = HeaderMap::new();
    assert_eq!(extract_token_from_headers(&h), None);
}

#[test]
fn extract_bearer_prefers_over_x_api_token() {
    let mut h = HeaderMap::new();
    h.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer primary"),
    );
    h.insert("x-api-token", HeaderValue::from_static("secondary"));
    assert_eq!(extract_token_from_headers(&h), Some("primary".to_string()));
}

#[test]
fn token_matches_exact() {
    assert!(token_matches("secret-token-123", "secret-token-123"));
}

#[test]
fn token_matches_mismatch() {
    assert!(!token_matches("secret-token-123", "secret-token-456"));
}

#[test]
fn token_matches_different_length() {
    assert!(!token_matches("short", "much-longer-token"));
}

#[test]
fn token_matches_empty() {
    assert!(token_matches("", ""));
    assert!(!token_matches("", "nonempty"));
}

// ===== B1: WebSocket 子协议 / URL query token 提取测试 =====

#[test]
fn extract_ws_subprotocol_token() {
    use axum::http::HeaderValue;
    let mut h = HeaderMap::new();
    h.insert(
        "sec-websocket-protocol",
        HeaderValue::from_static("bearer.secret-token-123"),
    );
    assert_eq!(
        extract_token_from_ws_protocol(&h),
        Some("secret-token-123".to_string())
    );
}

#[test]
fn extract_ws_subprotocol_with_other_protocols() {
    use axum::http::HeaderValue;
    let mut h = HeaderMap::new();
    h.insert(
        "sec-websocket-protocol",
        HeaderValue::from_static("graphql-transport-ws, bearer.tok-abc, soap"),
    );
    // 只识别 `bearer.` 前缀，其他子协议（即使更靠前）应被忽略
    assert_eq!(
        extract_token_from_ws_protocol(&h),
        Some("tok-abc".to_string())
    );
}

#[test]
fn extract_ws_subprotocol_case_sensitive() {
    // `Bearer.` 不识别（避免大小写绕过白名单）
    use axum::http::HeaderValue;
    let mut h = HeaderMap::new();
    h.insert(
        "sec-websocket-protocol",
        HeaderValue::from_static("Bearer.tok-abc"),
    );
    assert_eq!(extract_token_from_ws_protocol(&h), None);
}

#[test]
fn extract_ws_subprotocol_too_long() {
    use axum::http::HeaderValue;
    let mut h = HeaderMap::new();
    let big = format!("bearer.{}", "x".repeat(600));
    h.insert(
        "sec-websocket-protocol",
        HeaderValue::from_str(&big).unwrap(),
    );
    assert_eq!(extract_token_from_ws_protocol(&h), None);
}

#[test]
fn extract_ws_subprotocol_empty_token_rejected() {
    // 仅有 `bearer.` 前缀、token 为空：应被拒（trim 后空）
    use axum::http::HeaderValue;
    let mut h = HeaderMap::new();
    h.insert(
        "sec-websocket-protocol",
        HeaderValue::from_static("bearer."),
    );
    assert_eq!(extract_token_from_ws_protocol(&h), None);
}

#[test]
fn extract_ws_subprotocol_bearer_only_no_token() {
    // 只有 `bearer` 没有点号与 token：strip_prefix 失败，返回 None
    use axum::http::HeaderValue;
    let mut h = HeaderMap::new();
    h.insert("sec-websocket-protocol", HeaderValue::from_static("bearer"));
    assert_eq!(extract_token_from_ws_protocol(&h), None);
}

#[test]
fn extract_ws_subprotocol_unrelated_protocols() {
    // 没有 `bearer.` 前缀的子协议：全部忽略
    use axum::http::HeaderValue;
    let mut h = HeaderMap::new();
    h.insert(
        "sec-websocket-protocol",
        HeaderValue::from_static("graphql-ws, soap, wamp"),
    );
    assert_eq!(extract_token_from_ws_protocol(&h), None);
}

#[test]
fn extract_ws_query_token() {
    let uri: axum::http::Uri = "/api/diagnostics/logs?token=abc-123".parse().unwrap();
    assert_eq!(
        extract_token_from_ws_query(&uri),
        Some("abc-123".to_string())
    );
}

#[test]
fn extract_ws_query_token_percent_encoded() {
    let uri: axum::http::Uri = "/api/diagnostics/logs?token=abc%2D123%2Bxyz"
        .parse()
        .unwrap();
    assert_eq!(
        extract_token_from_ws_query(&uri),
        Some("abc-123+xyz".to_string())
    );
}

#[test]
fn extract_ws_query_token_missing() {
    let uri: axum::http::Uri = "/api/diagnostics/logs".parse().unwrap();
    assert_eq!(extract_token_from_ws_query(&uri), None);
}

#[test]
fn extract_ws_query_token_other_param_ignored() {
    let uri: axum::http::Uri = "/api/diagnostics/logs?other=value".parse().unwrap();
    assert_eq!(extract_token_from_ws_query(&uri), None);
}

// ===== 匿名读模式下的敏感读接口强制鉴权 =====

#[test]
fn sensitive_read_config_paths() {
    assert!(is_sensitive_read_path("/api/config"));
    assert!(is_sensitive_read_path("/api/config/"));
}

#[test]
fn sensitive_read_audit_and_access_paths() {
    assert!(is_sensitive_read_path("/api/audit/logs"));
    assert!(is_sensitive_read_path("/api/access/rate-rules"));
    assert!(is_sensitive_read_path("/api/access/rate-logs"));
    assert!(is_sensitive_read_path("/api/certificates"));
}

#[test]
fn sensitive_read_device_health_paths() {
    assert!(is_sensitive_read_path("/api/devices/health"));
    // P1-6：设备/点位配置表、模板与质量/协议工具配置属于与 /api/config、
    // /api/point-tools/export 同源的敏感读数据，匿名只读模式下同样强制鉴权。
    assert!(is_sensitive_read_path("/api/devices"));
    assert!(is_sensitive_read_path("/api/devices/dev-01/points"));
    assert!(is_sensitive_read_path("/api/devices/assets"));
    assert!(is_sensitive_read_path("/api/devices/healthx"));
    assert!(is_sensitive_read_path("/api/templates"));
    assert!(is_sensitive_read_path("/api/templates/t1"));
    assert!(is_sensitive_read_path("/api/quality/rules"));
    assert!(is_sensitive_read_path(
        "/api/protocol-tools/simulator/registers"
    ));
    assert!(is_sensitive_read_path("/api/protocol-tools/register-scan"));
    assert!(is_sensitive_read_path(
        "/api/protocol-tools/register-scan/scan_1"
    ));
    assert!(is_sensitive_read_path(
        "/api/protocol-tools/auto-detect/run/detect_1"
    ));
    assert!(is_sensitive_read_path("/api/point-tools/virtual"));
    assert!(is_sensitive_read_path("/api/point-tools/offset"));
    assert!(is_sensitive_read_path("/api/point-tools/clone/devices"));
    // 回收站含完整软删除点位定义，与点位导出 / 配置同源，匿名只读模式下必须鉴权
    assert!(is_sensitive_read_path("/api/point-trash"));
    assert!(is_sensitive_read_path("/api/point-trash/"));
    assert!(is_sensitive_read_path("/api/point-trash/pt-01"));
    // 相邻路径不得误伤
    assert!(!is_sensitive_read_path("/api/point-trashx"));
    // 历史数据查询与批量导出含工艺数据/点位值，匿名只读模式下必须鉴权
    assert!(is_sensitive_read_path("/api/history"));
    assert!(is_sensitive_read_path("/api/history/"));
    assert!(is_sensitive_read_path("/api/history/export"));
    assert!(is_sensitive_read_path("/api/history/multi"));
    // 相邻路径不得误伤
    assert!(!is_sensitive_read_path("/api/historyx"));
    assert!(!is_sensitive_read_path("/api/historyx/export"));
}

/// P0-10：协议诊断（有总线副作用）匿名读模式下也必须鉴权。
#[test]
fn sensitive_read_covers_protocol_diag() {
    assert!(is_sensitive_read_path("/api/protocols/s7/diag"));
    assert!(is_sensitive_read_path("/api/protocols/modbus-rtu/diag"));
    // 相邻路径不得误伤
    assert!(!is_sensitive_read_path("/api/protocols"));
    assert!(!is_sensitive_read_path("/api/protocols/s7/diagx"));
}

#[test]
fn non_sensitive_read_paths_stay_anonymous() {
    assert!(!is_sensitive_read_path("/api/status"));
    assert!(!is_sensitive_read_path("/api/points"));
    // 历史数据查询与导出已纳入敏感读路径（见 sensitive_read_device_health_paths）
    assert!(is_sensitive_read_path("/api/history/query"));
    assert!(!is_sensitive_read_path("/api/realtime/ws"));
    assert!(!is_sensitive_read_path("/health/live"));
}

/// 日志 / 看门狗等读端点此前漏登记，匿名读模式下可能暴露敏感信息与故障拓扑，
/// 必须补齐强制鉴权。
#[test]
fn sensitive_read_covers_logs_watchdog() {
    assert!(is_sensitive_read_path("/api/diagnostics/logs"));
    assert!(is_sensitive_read_path("/api/diagnostics/logs/download"));
    assert!(is_sensitive_read_path("/api/watchdog"));
    assert!(is_sensitive_read_path("/api/watchdog/events"));
    assert!(is_sensitive_read_path("/api/watchdog/services"));
    // 相邻非敏感路径不得误伤
    assert!(!is_sensitive_read_path("/api/north/targets"));
    assert!(!is_sensitive_read_path("/api/watchdogx"));
}

/// 匿名只读开放边界：健康报告 / 诊断统计 / 主机诊断 / 指标等可推断现场拓扑的
/// 运行态接口，虽为只读也不得匿名访问；`/health/live`（探活）与看板低敏接口保持放行。
#[test]
fn sensitive_read_covers_health_and_diagnostics() {
    assert!(is_sensitive_read_path("/api/health"));
    assert!(is_sensitive_read_path("/api/health/report"));
    assert!(is_sensitive_read_path("/api/health/disk/history"));
    assert!(is_sensitive_read_path("/api/diagnostics"));
    assert!(is_sensitive_read_path("/api/diagnostics/gateway"));
    assert!(is_sensitive_read_path("/api/diagnostics/stats"));
    assert!(is_sensitive_read_path("/api/diagnostics/trend"));
    assert!(is_sensitive_read_path("/api/diagnostics/bus-load"));
    assert!(is_sensitive_read_path("/api/metrics"));
    // 相邻路径不误伤；看板低敏接口仍可匿名
    assert!(!is_sensitive_read_path("/api/diagnosticsx"));
    assert!(!is_sensitive_read_path("/api/healthx"));
    assert!(!is_sensitive_read_path("/api/metricsx"));
    assert!(!is_sensitive_read_path("/api/status"));
    assert!(!is_sensitive_read_path("/api/alarm-events/active"));
    assert!(!is_sensitive_read_path("/api/realtime"));
}
