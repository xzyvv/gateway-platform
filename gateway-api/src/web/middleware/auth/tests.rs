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
fn sensitive_read_audit_and_cert_paths() {
    assert!(is_sensitive_read_path("/api/audit/logs"));
    assert!(is_sensitive_read_path("/api/certificates"));
}

#[test]
fn sensitive_read_device_config_paths() {
    // P1-6：设备点位表、模板与协议工具配置属于与 /api/config 同源的敏感读数据，
    // 匿名只读模式下同样强制鉴权。
    assert!(is_sensitive_read_path("/api/devices"));
    assert!(is_sensitive_read_path("/api/devices/dev-01/points"));
    assert!(is_sensitive_read_path("/api/devices/other"));
    assert!(is_sensitive_read_path("/api/templates"));
    assert!(is_sensitive_read_path("/api/templates/t1"));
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
    assert!(is_sensitive_read_path("/api/point-tools/clone/devices"));
    // 回收站含完整软删除点位定义，与点位配置同源，匿名只读模式下必须鉴权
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
    // 历史数据查询与导出已纳入敏感读路径（见 sensitive_read_device_config_paths）
    assert!(is_sensitive_read_path("/api/history/query"));
    assert!(!is_sensitive_read_path("/api/realtime/ws"));
    assert!(!is_sensitive_read_path("/health/live"));
    // 已下线读路径不得残留在敏感清单中
    assert!(!is_sensitive_read_path("/api/point-tools/export"));
    assert!(!is_sensitive_read_path("/api/point-tools/offset"));
    // 访问控制域已整体下线，不得残留敏感路径前缀
    assert!(!is_sensitive_read_path("/api/access/rate-rules"));
    assert!(!is_sensitive_read_path("/api/access"));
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

/// 路由表与敏感读清单的一致性守护：
/// 所有 `/api/*` GET 路由要么被 `is_sensitive_read_path` 判为敏感，
/// 要么必须显式登记在下方的「非敏感/始终写层鉴权」白名单里。
///
/// 新增 GET 路由若挂在未覆盖的路径前缀下且漏改敏感清单，本测试会失败并提示
/// 要么补 `is_sensitive_read_path`，要么在确认低敏后登记到白名单。
#[test]
fn api_get_routes_match_sensitive_read_policy() {
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};

    const ALLOWED_NON_SENSITIVE_GET: &[&str] = &[
        // 始终 require_auth（不受 allow_anon_read 影响）的 GET
        "/api/auth/whoami",
        "/api/points/:id/read",
        // 低敏看板/协议元数据 GET：allow_anon_read=true 时可匿名
        "/api/alarm-events",
        "/api/alarm-events/active",
        "/api/buses/paused",
        "/api/ntp/status",
        "/api/point-fields",
        "/api/protocol-tools/packet-editor/presets",
        "/api/protocols",
        "/api/realtime",
        "/api/status",
        "/api/version",
    ];

    fn collect_routes_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in rd.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect_routes_files(&path, out);
            } else if path.file_name().and_then(|n| n.to_str()) == Some("routes.rs") {
                out.push(path);
            }
        }
    }

    fn matching_paren(text: &str, open: usize) -> Option<usize> {
        let bytes = text.as_bytes();
        let mut depth = 0usize;
        let mut i = open;
        while i < bytes.len() {
            match bytes[i] {
                b'"' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == b'\\' {
                            i += 2;
                            continue;
                        }
                        if bytes[i] == b'"' {
                            break;
                        }
                        i += 1;
                    }
                }
                b'(' => depth += 1,
                b')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(i);
                    }
                }
                _ => {}
            }
            i += 1;
        }
        None
    }

    fn extract_get_routes(content: &str) -> Vec<String> {
        let text = content
            .find("#[cfg(test)]")
            .map(|idx| &content[..idx])
            .unwrap_or(content);
        let bytes = text.as_bytes();
        let mut out = Vec::new();
        let mut i = 0usize;
        while i + 6 <= bytes.len() {
            if bytes[i] == b'.' && text[i..].starts_with(".route") {
                let mut j = i + 6;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if bytes.get(j) == Some(&b'(') {
                    if let Some(close) = matching_paren(text, j) {
                        let inner = &text[j + 1..close];
                        let trimmed = inner.trim_start();
                        if let Some(rest) = trimmed.strip_prefix('"') {
                            if let Some(end) = rest.find('"') {
                                let path = &rest[..end];
                                let after_path = rest[end + 1..].trim_start();
                                let after_path =
                                    after_path.strip_prefix(',').unwrap_or("").trim_start();
                                if after_path.starts_with("get(") {
                                    out.push(path.to_string());
                                }
                            }
                        }
                        i = close + 1;
                        continue;
                    }
                }
            }
            i += 1;
        }
        out
    }

    fn normalize(pattern: &str) -> String {
        pattern
            .trim_end_matches('/')
            .split('/')
            .map(|seg| {
                if seg.starts_with(':') || (seg.starts_with('{') && seg.ends_with('}')) {
                    ":p"
                } else {
                    seg
                }
            })
            .collect::<Vec<_>>()
            .join("/")
    }

    fn sample(pattern: &str) -> String {
        pattern
            .trim_end_matches('/')
            .split('/')
            .map(|seg| {
                if seg.starts_with(':') || (seg.starts_with('{') && seg.ends_with('}')) {
                    "sample"
                } else {
                    seg
                }
            })
            .collect::<Vec<_>>()
            .join("/")
    }

    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    collect_routes_files(&root.join("src/web/api"), &mut files);
    let mut routes = BTreeSet::new();
    for file in files {
        let content = std::fs::read_to_string(&file).unwrap_or_default();
        for path in extract_get_routes(&content) {
            if path.starts_with("/api/") {
                routes.insert(normalize(&path));
            }
        }
    }
    assert!(
        routes.len() >= 30,
        "GET 路由解析结果异常偏少（{} 条），请检查本测试的路由扫描器",
        routes.len()
    );

    let allowed: BTreeSet<String> = ALLOWED_NON_SENSITIVE_GET
        .iter()
        .map(|path| normalize(path))
        .collect();
    let unexpected: Vec<String> = routes
        .iter()
        .filter(|pattern| !is_sensitive_read_path(&sample(pattern)))
        .filter(|pattern| !allowed.contains(*pattern))
        .cloned()
        .collect();
    assert!(
        unexpected.is_empty(),
        "以下 GET 路由既未命中 is_sensitive_read_path，也不在非敏感白名单中：\n  {}\n\
         若属于敏感读接口请补进 is_sensitive_read_path；若确认允许匿名只读请登记到 ALLOWED_NON_SENSITIVE_GET。",
        unexpected.join("\n  ")
    );

    let stale_allowed: Vec<&String> = allowed
        .iter()
        .filter(|pattern| !routes.contains(*pattern))
        .collect();
    assert!(
        stale_allowed.is_empty(),
        "ALLOWED_NON_SENSITIVE_GET 中存在已下线的 GET 路由：\n  {}",
        stale_allowed
            .iter()
            .map(|s| s.as_str())
            .collect::<Vec<_>>()
            .join("\n  ")
    );
}
