//! 实时 API 处理函数（WebSocket / 诊断）

mod limit;

use super::*;
use crate::web::error_codes as codes;
use crate::web::types::BusConsumerKind;
use limit::{realtime_max_subscribers, LogWsSlot, WsSlot};

/// 第 2 层：单连接发送缓冲上限（批）。满载时丢弃当前批（最新值优先），
/// 避免慢客户端把内存无限撑大。
const WS_OUT_BUFFER: usize = 32;

/// 第 2 层：单条 WebSocket 发送超时。客户端长期不读（TCP 窗口为 0）时
/// 断开连接，避免 writer 任务无限挂起。
const WS_SEND_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn diagnostics_logs_ws(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    uri: axum::http::Uri,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> axum::response::Response {
    use crate::web::error::ApiError;
    use crate::web::middleware::{
        allow_anon_read, api_token, extract_token_from_headers, extract_token_from_ws_protocol,
        extract_token_from_ws_query, extract_ws_ticket_from_protocol, token_matches,
        ws_session_from_cookie,
    };
    use axum::extract::ws::Message;
    use axum::response::IntoResponse;

    // 浏览器首选路径：一次性 ws-ticket 子协议 `gw-ticket.<ticket>`——中间件已完成
    // 核销与 Origin/凭据代际校验（失败 401/403，不回退其它凭证），handler 只需回选子协议。
    let ws = if let Some(ticket) = extract_ws_ticket_from_protocol(&headers) {
        ws.protocols([format!("gw-ticket.{ticket}")])
    } else {
        // A6: WebSocket 升级前校验凭证，避免未授权客户端订阅诊断日志流。
        // 凭证来源优先级：Header > Sec-WebSocket-Protocol 子协议 > URL query(仅匿名模式兼容)
        // > HttpOnly 会话 Cookie（兼容旧客户端，必须同源 Origin，防 CSWSH）。
        let ws_proto_token = extract_token_from_ws_protocol(&headers);
        let provided_token =
            extract_token_from_headers(&headers).or_else(|| ws_proto_token.clone());
        let cookie_session = match ws_session_from_cookie(&state, &headers) {
            Ok(s) => s,
            Err(err) => return err.into_response(),
        };
        let anon = allow_anon_read(&state);
        let token_valid = provided_token
            .as_deref()
            .map(|t| token_matches(t, &api_token(&state)));
        match token_valid {
            Some(true) => {}
            Some(false) if !anon => {
                return ApiError::unauthorized("invalid api token").into_response()
            }
            _ => {
                if cookie_session.is_none() && !anon {
                    return ApiError::unauthorized(
                        "websocket authentication required; pass Authorization: Bearer <token> header, `bearer.<token>` Sec-WebSocket-Protocol subprotocol, or session cookie",
                    )
                    .into_response();
                }
                // 匿名读模式仍兼容旧客户端的 query token 路径（生产环境应关闭 allow_anon_read）
                if anon && cookie_session.is_none() && provided_token.is_none() {
                    let _ = extract_token_from_ws_query(&uri);
                }
            }
        }

        // B1-2 修复：浏览器要求服务端在 101 响应中回选客户端提供的子协议——
        // Chrome/Firefox 对「客户端提供了 Sec-WebSocket-Protocol 但服务端未回选」的握手
        // 一律判定失败（前端表现为实时/日志流永远「重连中」）。axum 默认不回选，
        // 必须显式调用 protocols()。仅当子协议 token 本身有效时回选，
        // 与「该连接经此子协议完成鉴权」的语义保持一致。
        match ws_proto_token.filter(|t| token_matches(t, &api_token(&state))) {
            Some(t) => ws.protocols([format!("bearer.{t}")]),
            None => ws,
        }
    };

    // DD-62：日志流此前既无连接上限，也在 Lagged 时静默丢行。升级前预占名额
    // （与实时数据流分开计数），超限直接 503，避免"先接受再断开"的重连风暴。
    let max_subscribers = realtime_max_subscribers(&state);
    let log_slot = match LogWsSlot::try_acquire(max_subscribers) {
        Some(slot) => slot,
        None => {
            tracing::warn!(
                "diagnostics logs ws rejected: connection limit {} reached",
                max_subscribers
            );
            return ApiError {
                status: axum::http::StatusCode::SERVICE_UNAVAILABLE,
                code: codes::REALTIME_LIMIT,
                message: "too many diagnostics log websocket connections".to_string(),
                details: None,
            }
            .into_response();
        }
    };

    let mut rx = state.platform.diagnostics.subscribe_logs();
    let metrics = state.platform.metrics.clone();

    ws.on_upgrade(move |socket| async move {
        // 连接期间持槽位，任务结束（Drop）自动归还。
        let _slot = log_slot;
        use futures::{SinkExt, StreamExt};

        // DD-62：读写分离 + 有界发送缓冲 + 发送超时，与实时数据流同构。
        // 旧实现直接在 select! 分支里 `socket.send().await`：慢客户端（TCP 窗口为 0）
        // 会把整个连接任务挂死，也无从统计丢了多少行日志。
        let (mut sink, mut stream) = socket.split();
        let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<Message>(WS_OUT_BUFFER);
        let writer = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                let is_close = matches!(msg, Message::Close(_));
                match tokio::time::timeout(WS_SEND_TIMEOUT, sink.send(msg)).await {
                    Ok(Ok(())) => {}
                    _ => break,
                }
                if is_close {
                    break;
                }
            }
        });

        let mut ping_ticker = tokio::time::interval(Duration::from_secs(30));
        // Bug 97: 增加 idle timeout ticker——90s 内未收到客户端消息视为僵尸客户端。
        let mut idle_ticker = tokio::time::interval(Duration::from_secs(90));
        idle_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_activity = tokio::time::Instant::now();
        // 本连接累计丢行（广播 Lagged + 发送队列满），节流告警防日志风暴。
        let mut dropped: u64 = 0;
        let mut last_drop_warn: Option<tokio::time::Instant> = None;

        loop {
            tokio::select! {
                result = rx.recv() => {
                    match result {
                        Ok(line) => {
                            match out_tx.try_send(Message::Text(line)) {
                                Ok(()) => {
                                    last_activity = tokio::time::Instant::now();
                                }
                                Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                                    // 客户端慢于 writer：丢弃当前行（内存上界固定为 WS_OUT_BUFFER）。
                                    dropped = dropped.saturating_add(1);
                                    metrics.add_log_ws_dropped(1);
                                    let now = tokio::time::Instant::now();
                                    let should_warn = last_drop_warn
                                        .map(|t| now.duration_since(t) >= Duration::from_secs(10))
                                        .unwrap_or(true);
                                    if should_warn {
                                        last_drop_warn = Some(now);
                                        tracing::warn!(
                                            "diagnostics logs ws send queue full, dropped {} lines (cumulative)",
                                            dropped
                                        );
                                    }
                                }
                                Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => break,
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                            // 旧实现 `Lagged(_) => continue`：丢行静默、指标不可见。
                            // 现在计指标 + 节流告警，让"日志缺行"可被现场感知。
                            dropped = dropped.saturating_add(n);
                            metrics.add_log_ws_dropped(n);
                            let now = tokio::time::Instant::now();
                            let should_warn = last_drop_warn
                                .map(|t| now.duration_since(t) >= Duration::from_secs(10))
                                .unwrap_or(true);
                            if should_warn {
                                last_drop_warn = Some(now);
                                tracing::warn!(
                                    "diagnostics logs ws lagged, dropped {} lines (cumulative {})",
                                    n,
                                    dropped
                                );
                            } else {
                                tracing::debug!(
                                    "diagnostics logs ws lagged, dropped {} lines (cumulative {})",
                                    n,
                                    dropped
                                );
                            }
                        }
                        Err(_) => break,
                    }
                }
                _ = ping_ticker.tick() => {
                    if out_tx.try_send(Message::Ping(Vec::new())).is_err() {
                        break;
                    }
                }
                _ = idle_ticker.tick() => {
                    if last_activity.elapsed() >= Duration::from_secs(90) {
                        tracing::debug!("diagnostics logs ws idle timeout, closing");
                        let _ = out_tx.try_send(Message::Close(None));
                        break;
                    }
                }
                msg = stream.next() => {
                    last_activity = tokio::time::Instant::now();
                    match msg {
                        Some(Ok(Message::Ping(p))) => {
                            if out_tx.try_send(Message::Pong(p)).is_err() { break; }
                        }
                        Some(Ok(Message::Close(_))) | None => break,
                        _ => {}
                    }
                }
            }
        }

        // 关闭投递端，让 writer 排空剩余消息后退出；等待有界（单条最多 WS_SEND_TIMEOUT）。
        drop(out_tx);
        let _ = writer.await;
    })
    .into_response()
}

pub(crate) async fn realtime_ws(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    uri: axum::http::Uri,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> axum::response::Response {
    use crate::web::error::ApiError;
    use crate::web::middleware::{
        allow_anon_read, api_token, extract_token_from_headers, extract_token_from_ws_protocol,
        extract_token_from_ws_query, extract_ws_ticket_from_protocol, token_matches,
        ws_session_from_cookie,
    };
    use axum::extract::ws::Message;
    use axum::response::IntoResponse;

    // 浏览器首选路径：一次性 ws-ticket 子协议 `gw-ticket.<ticket>`——中间件已完成
    // 核销与 Origin/凭据代际校验（失败 401/403，不回退其它凭证），handler 只需回选子协议。
    let ws = if let Some(ticket) = extract_ws_ticket_from_protocol(&headers) {
        ws.protocols([format!("gw-ticket.{ticket}")])
    } else {
        // A6: WebSocket 升级前校验凭证，避免未授权客户端订阅实时数据流。
        // 凭证来源优先级：Header > Sec-WebSocket-Protocol 子协议 > URL query(仅匿名模式兼容)
        // > HttpOnly 会话 Cookie（兼容旧客户端，必须同源 Origin，防 CSWSH）。
        //
        // 实时数据流（与日志流不同）即使 allow_anon_read=true 仍要求有效凭证——
        // 实时数据是最高敏感级别，不接受匿名读。
        //
        // Bug T5: 严格模式（allow_anon_read=false）下不得再接受 URL query 形式的 token——
        // query string 会落入反向代理 / 网关的 access log，导致 token 泄露。仅在匿名读
        // 模式保留 query 路径以兼容旧客户端；严格模式一律拒绝 query token。
        let anon = allow_anon_read(&state);
        let ws_proto_token = extract_token_from_ws_protocol(&headers);
        let provided_token = extract_token_from_headers(&headers)
            .or_else(|| ws_proto_token.clone())
            .or_else(|| {
                if anon {
                    extract_token_from_ws_query(&uri)
                } else {
                    None
                }
            });
        let cookie_session = match ws_session_from_cookie(&state, &headers) {
            Ok(s) => s,
            Err(err) => return err.into_response(),
        };

        // 无条件校验：allow_anon_read 只放宽“取 token 的位置”（额外接受 query 形式），
        // 不放宽“是否需要凭证”；Cookie 会话仅在与 Origin 同源时被接受。
        match provided_token {
            Some(token) => {
                if !token_matches(&token, &api_token(&state)) {
                    return ApiError::unauthorized("invalid api token").into_response();
                }
            }
            None => {
                if cookie_session.is_none() {
                    return ApiError::unauthorized(
                        "websocket authentication required; pass Authorization: Bearer <token> header, `bearer.<token>` Sec-WebSocket-Protocol subprotocol, or session cookie",
                    )
                    .into_response();
                }
            }
        }

        // B1-2 修复：同 diagnostics_logs_ws——浏览器要求 101 响应回选其提供的子协议，
        // 否则判定握手失败（实时数据页永远「重连中」）。仅子协议 token 有效时回选。
        match ws_proto_token.filter(|t| token_matches(t, &api_token(&state))) {
            Some(t) => ws.protocols([format!("bearer.{t}")]),
            None => ws,
        }
    };

    let realtime_bus = state.south.realtime_bus.clone();

    // 第 4 层：升级前预占连接名额；超限直接 503，不进入 upgrade 流程。
    let max_subscribers = realtime_max_subscribers(&state);
    let ws_slot = match WsSlot::try_acquire(max_subscribers) {
        Some(slot) => slot,
        None => {
            tracing::warn!(
                "realtime ws rejected: connection limit {} reached",
                max_subscribers
            );
            return ApiError {
                status: axum::http::StatusCode::SERVICE_UNAVAILABLE,
                code: codes::REALTIME_LIMIT,
                message: "too many realtime websocket connections".to_string(),
                details: None,
            }
            .into_response();
        }
    };

    ws.on_upgrade(move |socket| async move {
        // 连接期间持槽位，任务结束（Drop）自动归还。
        let _slot = ws_slot;

        // 第 2 层：读写分离。writer 任务独占 sink，读循环只往有界队列投递，
        // 不再 `socket.send().await`——单个慢客户端不会阻塞广播订阅与心跳处理。
        use futures::{SinkExt, StreamExt};
        let (mut sink, mut stream) = socket.split();
        let (out_tx, mut out_rx) =
            tokio::sync::mpsc::channel::<Message>(WS_OUT_BUFFER);
        let writer = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                let is_close = matches!(msg, Message::Close(_));
                // 发送超时即判定客户端不可服务，断开让其重连。
                match tokio::time::timeout(WS_SEND_TIMEOUT, sink.send(msg)).await {
                    Ok(Ok(())) => {}
                    _ => break,
                }
                if is_close {
                    break;
                }
            }
        });

        // #9: 一次性长订阅。旧实现每轮 select! 都调用 realtime_bus.latest()
        // （内部 subscribe + 等 1ms + 丢弃），会导致 (1) socket.send 期间发布的批次
        // 丢失；(2) 每个连接约 1000 次/秒地创建/销毁订阅者，空转消耗嵌入式网关 CPU。
        // 改为在循环外订阅一次，循环内直接 rx.recv() 并处理 Lagged。
        let mut rx = realtime_bus.subscribe();
        let mut subscribed: Option<std::collections::HashSet<String>> = None;
        let mut last_pong = tokio::time::Instant::now();
        // Lagged 告警节流：广播溢出期间每批都会 Lagged，逐批 warn 会造成日志风暴。
        // 改为每连接每 10s 最多一条 warn，其余降为 debug，累计值仍由总线统计暴露。
        let mut last_lag_warn: Option<tokio::time::Instant> = None;
        // 发送队列满导致的丢批（客户端慢于 writer 消费），与广播 Lagged 区分计数。
        let mut send_dropped: u64 = 0;
        let mut last_drop_warn: Option<tokio::time::Instant> = None;
        let mut ping_ticker = tokio::time::interval(WS_PING_INTERVAL);
        ping_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut idle_ticker = tokio::time::interval(WS_IDLE_TIMEOUT);
        idle_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            tokio::select! {
                data = rx.recv() => {
                    match data {
                        Ok(points) => {
                            // 过滤订阅：只序列化命中的点位；
                            // 全量订阅：直接借用广播载荷序列化（零额外分配）。
                            let text = match &subscribed {
                                Some(set) => {
                                    let filtered: Vec<_> = points
                                        .iter()
                                        .filter(|d| set.contains(&d.point_id))
                                        .cloned()
                                        .collect();
                                    if filtered.is_empty() {
                                        continue;
                                    }
                                    serde_json::to_string(&filtered)
                                }
                                None => {
                                    if points.is_empty() {
                                        continue;
                                    }
                                    serde_json::to_string(&*points)
                                }
                            };
                            let Ok(text) = text else { continue };
                            match out_tx.try_send(Message::Text(text)) {
                                Ok(()) => {}
                                // 队列满 = 客户端消费不过来：丢弃当前批（最新值优先），
                                // 内存上界固定为 WS_OUT_BUFFER 批。
                                Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                                    send_dropped = send_dropped.saturating_add(1);
                                    let now = tokio::time::Instant::now();
                                    let should_warn = last_drop_warn
                                        .map(|t| now.duration_since(t) >= Duration::from_secs(10))
                                        .unwrap_or(true);
                                    if should_warn {
                                        last_drop_warn = Some(now);
                                        tracing::warn!(
                                            "realtime ws send queue full, dropped {} batches \
                                             (client is slower than writer)",
                                            send_dropped
                                        );
                                    } else {
                                        tracing::debug!(
                                            "realtime ws send queue full, dropped {} batches",
                                            send_dropped
                                        );
                                    }
                                }
                                Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => break,
                            }
                        }
                        // #9: 消费慢于生产导致广播溢出——跳过丢失的批次并计数。
                        // 计数统一记到 RealtimeBus 的 WebSocket 类别（状态接口可见）。
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                            let total = realtime_bus.note_lagged(BusConsumerKind::WebSocket, n);
                            let now = tokio::time::Instant::now();
                            let should_warn = last_lag_warn
                                .map(|t| now.duration_since(t) >= Duration::from_secs(10))
                                .unwrap_or(true);
                            if should_warn {
                                last_lag_warn = Some(now);
                                tracing::warn!(
                                    "realtime ws lagged, dropped {} batches (cumulative by ws consumers {}); \
                                     client is slower than publish rate",
                                    n,
                                    total
                                );
                            } else {
                                tracing::debug!("realtime ws lagged, dropped {} batches", n);
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = ping_ticker.tick() => {
                    // ping 走同一队列；队列满说明客户端已严重滞后，直接断开。
                    if out_tx.try_send(Message::Ping(Vec::new())).is_err() {
                        break;
                    }
                }
                _ = idle_ticker.tick() => {
                    if last_pong.elapsed() >= WS_IDLE_TIMEOUT {
                        tracing::debug!("realtime ws idle timeout (no pong for {:?}), closing", WS_IDLE_TIMEOUT);
                        let _ = out_tx.try_send(Message::Close(None));
                        break;
                    }
                }
                msg = stream.next() => {
                    match msg {
                        Some(Ok(Message::Ping(payload))) => {
                            if out_tx.try_send(Message::Pong(payload)).is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Pong(_))) => {
                            last_pong = tokio::time::Instant::now();
                        }
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Ok(Message::Text(text))) => {
                            if let Ok(cmd) = serde_json::from_str::<serde_json::Value>(&text) {
                                match cmd.get("action").and_then(|a| a.as_str()) {
                                    Some("subscribe") => {
                                        if let Some(arr) = cmd.get("points").and_then(|p| p.as_array()) {
                                            const MAX_POINTS: usize = 10_000;
                                            const MAX_ID_LEN: usize = 256;
                                            let mut set: std::collections::HashSet<String> =
                                                std::collections::HashSet::with_capacity(arr.len().min(MAX_POINTS));
                                            for v in arr.iter().take(MAX_POINTS) {
                                                if let Some(s) = v.as_str() {
                                                    if s.len() <= MAX_ID_LEN {
                                                        set.insert(s.to_string());
                                                    }
                                                }
                                            }
                                            let size = set.len();
                                            subscribed = Some(set);
                                            tracing::debug!("ws subscribed to {} points", size);
                                        }
                                    }
                                    Some("unsubscribe") => {
                                        subscribed = None;
                                        tracing::debug!("ws unsubscribed, full stream resumed");
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        // 关闭投递端，让 writer 排空剩余消息后退出；等待有界（单条最多 5s）。
        drop(out_tx);
        let _ = writer.await;
    }).into_response()
}
