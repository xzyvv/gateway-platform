//! 北向目标网络连通检测（真实 TCP 探测）
//!
//! 与 Webhook 业务测试的区别：本接口只验证「目标主机 + 端口」的 TCP 可达性，
//! 不发送任何业务载荷，适用于 MQTT Broker / Webhook 端点的网络层排查。
//! 它不是 ICMP Ping：做一次 DNS 解析 + TCP 三次握手，成功即说明网络路由、
//! 端口监听与防火墙放行；认证、TLS、HTTP 路径/状态码等业务层问题仍由
//! `POST /api/webhook/test` 或实际运行状态检测。
//!
//! 路由：
//! - POST /api/north/connectivity-test -> test_north_connectivity

use super::*;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::time::{Duration, Instant};

const DEFAULT_TIMEOUT_MS: u64 = 3000;
const MIN_TIMEOUT_MS: u64 = 500;
const MAX_TIMEOUT_MS: u64 = 10_000;

/// 连通检测请求
#[derive(serde::Deserialize)]
pub struct NorthConnectivityTestRequest {
    /// 目标主机（IPv4 / IPv6 / 域名，不含协议与路径）
    pub host: String,
    /// 目标端口（1-65535）
    pub port: u16,
    /// 总超时（毫秒），默认 3000，限制在 500-10000
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

/// 连通检测响应
#[derive(serde::Serialize, ts_rs::TS)]
#[ts(export)]
pub struct NorthConnectivityTestResponse {
    pub ok: bool,
    pub host: String,
    pub port: u16,
    /// DNS 解析得到的全部地址（失败时也可能有值，便于定位「域名能解析但端口不通」）
    pub resolved_addresses: Vec<String>,
    /// 实际 TCP 连接成功的地址
    pub connected_address: Option<String>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

impl NorthConnectivityTestResponse {
    fn failed(
        host: &str,
        port: u16,
        resolved_addresses: Vec<String>,
        latency_ms: u64,
        error: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            host: host.to_string(),
            port,
            resolved_addresses,
            connected_address: None,
            latency_ms,
            error: Some(error.into()),
        }
    }
}

/// 规范化主机输入：返回（用于 lookup_host 的裸主机名，用于 URL 校验的主机部分）。
///
/// 只接受 IP 或域名，拒绝带协议/路径/空白/控制字符的输入，避免探测接口被
/// 当作任意 URL 代理或命令注入入口。
fn normalize_probe_host(raw: &str) -> Result<(String, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("主机地址不能为空".to_string());
    }
    if trimmed.len() > 253 {
        return Err("主机地址过长".to_string());
    }
    if trimmed.chars().any(|c| {
        c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '@' | '?' | '#' | '&')
    }) {
        return Err("主机地址只填 IP 或域名，不要带协议、路径或空格".to_string());
    }
    let bracketed = trimmed.starts_with('[') && trimmed.ends_with(']');
    let bare = if bracketed {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    if bare.is_empty() {
        return Err("主机地址不能为空".to_string());
    }
    if bare.contains('[') || bare.contains(']') {
        return Err("主机地址中的 IPv6 方括号不匹配".to_string());
    }
    if let Ok(v6) = bare.parse::<Ipv6Addr>() {
        return Ok((bare.to_string(), format!("[{v6}]")));
    }
    if bare.contains(':') {
        return Err("主机地址格式非法：只填 IP 或域名，端口请填在端口框".to_string());
    }
    Ok((bare.to_string(), bare.to_ascii_lowercase()))
}

/// 解析结果 IP 兜底校验：禁止探测链路本地 / 未指定 / 组播 / 广播 / 0 段地址。
///
/// 默认放行私网与回环（厂区内网诊断场景），与 `url_safety` 的基底口径一致。
fn restricted_ip_reason(ip: IpAddr) -> Option<String> {
    let normalized = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        other => other,
    };
    let blocked = match normalized {
        IpAddr::V4(v4) => {
            v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.octets()[0] == 0
        }
        IpAddr::V6(v6) => v6.is_unicast_link_local() || v6.is_unspecified() || v6.is_multicast(),
    };
    blocked.then(|| format!("不允许探测受限地址 {}", normalized))
}

/// 执行一次真实 TCP 连通检测（DNS 解析 + 依次尝试解析结果，受总超时约束）。
pub(crate) async fn probe_tcp(
    raw_host: &str,
    port: u16,
    timeout_ms: Option<u64>,
) -> NorthConnectivityTestResponse {
    let host = raw_host.trim().to_string();
    if port == 0 {
        return NorthConnectivityTestResponse::failed(
            &host,
            port,
            Vec::new(),
            0,
            "端口号必须是 1-65535",
        );
    }
    let (bare_host, url_host) = match normalize_probe_host(raw_host) {
        Ok(v) => v,
        Err(msg) => return NorthConnectivityTestResponse::failed(&host, port, Vec::new(), 0, msg),
    };
    let timeout_ms = timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);

    // 复用出站安全策略做字面量校验（域名黑名单 / 未指定 / 链路本地等），
    // 私网默认放行；仅用于校验，不发起 HTTP 请求。
    let probe_url = match reqwest::Url::parse(&format!("http://{url_host}:{port}/")) {
        Ok(u) => u,
        Err(e) => {
            return NorthConnectivityTestResponse::failed(
                &host,
                port,
                Vec::new(),
                0,
                format!("主机地址解析失败: {e}"),
            );
        }
    };
    let policy = gateway_core::shared::url_safety::SsrfPolicy::default();
    if let Err(reason) = policy.check_literal(&probe_url) {
        return NorthConnectivityTestResponse::failed(&host, port, Vec::new(), 0, reason);
    }

    let started = Instant::now();
    let lookup = tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        tokio::net::lookup_host((bare_host.as_str(), port)),
    )
    .await;
    let addrs: Vec<SocketAddr> = match lookup {
        Err(_) => {
            return NorthConnectivityTestResponse::failed(
                &host,
                port,
                Vec::new(),
                started.elapsed().as_millis() as u64,
                format!("域名解析超时（{timeout_ms} ms）"),
            );
        }
        Ok(Err(e)) => {
            return NorthConnectivityTestResponse::failed(
                &host,
                port,
                Vec::new(),
                started.elapsed().as_millis() as u64,
                format!("目标解析失败: {e}"),
            );
        }
        Ok(Ok(iter)) => iter.collect(),
    };
    let resolved_addresses: Vec<String> = addrs.iter().map(ToString::to_string).collect();
    if addrs.is_empty() {
        return NorthConnectivityTestResponse::failed(
            &host,
            port,
            Vec::new(),
            started.elapsed().as_millis() as u64,
            format!("目标主机 {host} 未解析到任何地址"),
        );
    }
    for addr in &addrs {
        if let Some(reason) = restricted_ip_reason(addr.ip()) {
            let detail = format!("{reason}（解析结果 {}）", addr.ip());
            return NorthConnectivityTestResponse::failed(
                &host,
                port,
                resolved_addresses,
                started.elapsed().as_millis() as u64,
                detail,
            );
        }
    }

    let deadline = started + Duration::from_millis(timeout_ms);
    let mut last_error: Option<String> = None;
    for addr in addrs {
        let now = Instant::now();
        if now >= deadline {
            last_error = Some(format!("连接超时（{timeout_ms} ms）"));
            break;
        }
        match tokio::time::timeout(deadline - now, tokio::net::TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                drop(stream);
                return NorthConnectivityTestResponse {
                    ok: true,
                    host,
                    port,
                    resolved_addresses,
                    connected_address: Some(addr.to_string()),
                    latency_ms: started.elapsed().as_millis() as u64,
                    error: None,
                };
            }
            Ok(Err(e)) => {
                last_error = Some(format!("{addr}: {e}"));
            }
            Err(_) => {
                last_error = Some(format!("连接超时（{timeout_ms} ms）"));
                break;
            }
        }
    }

    NorthConnectivityTestResponse::failed(
        &host,
        port,
        resolved_addresses,
        started.elapsed().as_millis() as u64,
        last_error.unwrap_or_else(|| "无法连接到目标".to_string()),
    )
}

/// POST /api/north/connectivity-test — 对指定主机与端口做真实 TCP 连通检测
pub(crate) async fn test_north_connectivity(
    State(state): State<Arc<AppState>>,
    Json(req): Json<NorthConnectivityTestRequest>,
) -> Json<ApiResponse<NorthConnectivityTestResponse>> {
    let resp = probe_tcp(&req.host, req.port, req.timeout_ms).await;
    let target = format!("{}:{}", req.host.trim(), req.port);
    let err = resp
        .error
        .as_deref()
        .map(|s| s.chars().take(200).collect::<String>())
        .unwrap_or_else(|| "-".to_string());
    // 对外发起连接探测属敏感诊断动作：记录目标与结果，便于追查
    state.platform.audit.log(
        "north.connectivity_test",
        &target,
        &format!(
            "ok={}, resolved={}, connected={}, latency={}ms, error={}",
            resp.ok,
            resp.resolved_addresses.join(","),
            resp.connected_address.as_deref().unwrap_or("-"),
            resp.latency_ms,
            err
        ),
        "api",
    );
    Json(ApiResponse::ok(resp))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_accepts_ipv4_domain_and_ipv6() {
        assert_eq!(
            normalize_probe_host(" 192.168.1.10 ").unwrap(),
            ("192.168.1.10".to_string(), "192.168.1.10".to_string())
        );
        assert_eq!(
            normalize_probe_host("Broker.Example.COM").unwrap(),
            (
                "Broker.Example.COM".to_string(),
                "broker.example.com".to_string()
            )
        );
        assert_eq!(
            normalize_probe_host("[fd00::1]").unwrap(),
            ("fd00::1".to_string(), "[fd00::1]".to_string())
        );
        assert_eq!(
            normalize_probe_host("fd00::1").unwrap(),
            ("fd00::1".to_string(), "[fd00::1]".to_string())
        );
    }

    #[test]
    fn normalize_rejects_bad_hosts() {
        for raw in [
            "",
            "   ",
            "http://192.168.1.10",
            "192.168.1.10/path",
            "user@host",
            "host:1883",
            "bad host",
            "[fd00::1",
            "[fd00::1]]",
        ] {
            assert!(normalize_probe_host(raw).is_err(), "{raw:?} 应被拒绝");
        }
    }

    #[tokio::test]
    async fn probe_connects_to_local_tcp_listener() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let resp = probe_tcp("127.0.0.1", addr.port(), Some(1000)).await;
        assert!(resp.ok, "应连通本地监听端口: {:?}", resp.error);
        assert_eq!(
            resp.connected_address.as_deref(),
            Some(addr.to_string().as_str())
        );
        assert!(resp.resolved_addresses.contains(&addr.to_string()));
        assert!(resp.error.is_none());
        assert_eq!(resp.host, "127.0.0.1");
        assert_eq!(resp.port, addr.port());
    }

    #[tokio::test]
    async fn probe_reports_connection_failure_for_closed_port() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let resp = probe_tcp("127.0.0.1", port, Some(1000)).await;
        assert!(!resp.ok);
        assert!(resp.connected_address.is_none());
        assert!(resp.error.is_some());
        // 解析正常，仅 TCP 连接失败
        assert!(!resp.resolved_addresses.is_empty());
    }

    #[tokio::test]
    async fn probe_rejects_blocked_and_invalid_targets() {
        let blocked = probe_tcp("169.254.169.254", 80, Some(500)).await;
        assert!(!blocked.ok);
        assert!(blocked.error.as_deref().is_some_and(|e| !e.is_empty()));
        let localhost = probe_tcp("localhost", 1883, Some(500)).await;
        assert!(!localhost.ok);
        assert!(localhost
            .error
            .as_deref()
            .is_some_and(|e| e.contains("黑名单")));
        let empty = probe_tcp("", 1883, Some(500)).await;
        assert!(!empty.ok);
        let zero_port = probe_tcp("127.0.0.1", 0, Some(500)).await;
        assert!(!zero_port.ok);
        let bad = probe_tcp("http://127.0.0.1/path", 1883, Some(500)).await;
        assert!(!bad.ok);
    }
}
