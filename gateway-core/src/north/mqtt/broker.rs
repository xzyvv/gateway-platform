//! MQTT broker URL 解析

use crate::engine::error::{GatewayError, GatewayResult};

/// broker URL 的协议方案
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BrokerScheme {
    /// tcp:// 或 mqtt:// 或无前缀（默认 port 1883）
    Tcp,
    /// tls:// 或 mqtts://（默认 port 8883，加密）
    Tls,
    /// ws://（默认 port 9001，明文 WebSocket）
    Ws,
    /// wss://（默认 port 443，WebSocket over TLS）
    Wss,
}

/// 解析 broker 地址
pub(crate) fn parse_broker(broker: &str) -> GatewayResult<(String, u16, BrokerScheme)> {
    let (default_port, scheme, s) = if let Some(rest) = broker.strip_prefix("tls://") {
        (8883, BrokerScheme::Tls, rest)
    } else if let Some(rest) = broker.strip_prefix("mqtts://") {
        (8883, BrokerScheme::Tls, rest)
    } else if let Some(rest) = broker.strip_prefix("wss://") {
        (443, BrokerScheme::Wss, rest)
    } else if let Some(rest) = broker.strip_prefix("ws://") {
        (9001, BrokerScheme::Ws, rest)
    } else if let Some(rest) = broker.strip_prefix("tcp://") {
        (1883, BrokerScheme::Tcp, rest)
    } else if let Some(rest) = broker.strip_prefix("mqtt://") {
        (1883, BrokerScheme::Tcp, rest)
    } else {
        (1883, BrokerScheme::Tcp, broker)
    };

    // 解析 host[:port]：支持方括号 IPv6（[::1]:1883）与裸 IPv6（::1 用默认端口），
    // 避免简单 splitn(':') 把 IPv6 地址从第一个冒号处拆坏。
    let (host, port) = if let Some(rest) = s.strip_prefix('[') {
        let Some((host, tail)) = rest.split_once(']') else {
            return Err(GatewayError::Config(format!(
                "invalid broker address: {}",
                broker
            )));
        };
        if host.trim().is_empty() {
            return Err(GatewayError::Config(format!(
                "empty broker host: {}",
                broker
            )));
        }
        let port = if tail.is_empty() {
            default_port
        } else if let Some(port_str) = tail.strip_prefix(':') {
            port_str.parse::<u16>().map_err(|e| {
                GatewayError::Config(format!("invalid broker port '{}': {}", port_str, e))
            })?
        } else {
            return Err(GatewayError::Config(format!(
                "invalid broker address: {}",
                broker
            )));
        };
        (host.to_string(), port)
    } else if let Some((host, port_str)) = s.rsplit_once(':') {
        if host.contains(':') {
            // 裸 IPv6（如 `::1`）：整段都是 host，使用协议默认端口。
            if s.parse::<std::net::Ipv6Addr>().is_ok() {
                (s.to_string(), default_port)
            } else {
                return Err(GatewayError::Config(format!(
                    "invalid broker address: {}",
                    broker
                )));
            }
        } else {
            let port: u16 = port_str.parse().map_err(|e| {
                GatewayError::Config(format!("invalid broker port '{}': {}", port_str, e))
            })?;
            (host.to_string(), port)
        }
    } else {
        (s.to_string(), default_port)
    };
    if host.is_empty() {
        return Err(GatewayError::Config(format!(
            "empty broker host: {}",
            broker
        )));
    }
    Ok((host, port, scheme))
}

#[cfg(test)]
mod tests;
