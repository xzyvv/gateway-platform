use super::*;

#[test]
fn test_parse_node_id_string() {
    let id = parse_node_id("ns=2;s=Temperature").unwrap();
    assert_eq!(id.namespace, 2);
}

#[test]
fn test_parse_node_id_numeric() {
    let id = parse_node_id("ns=2;i=1001").unwrap();
    assert_eq!(id.namespace, 2);
}

#[test]
fn test_parse_node_id_short_form() {
    let id = parse_node_id("2,1001").unwrap();
    assert_eq!(id.namespace, 2);
}

#[test]
fn test_parse_node_id_invalid() {
    assert!(parse_node_id("invalid").is_err());
}

// ============================================================
// C-11 修复：长连接半开检测契约
// ============================================================

/// 连续 read 失败阈值必须 ≥ 2（避免偶发网络抖动误触发重连）
/// 且 ≤ 5（避免长时间不触发）
// 契约守门：断言对象就是常量取值范围本身，常量断言属预期，不简化
#[allow(clippy::assertions_on_constants)]
#[test]
fn c11_read_failure_threshold_in_reasonable_range() {
    assert!(
        READ_FAILURE_THRESHOLD >= 2 && READ_FAILURE_THRESHOLD <= 5,
        "READ_FAILURE_THRESHOLD must be in [2, 5], got {}",
        READ_FAILURE_THRESHOLD
    );
}

/// READ_FAILURE_THRESHOLD 不能被 0 或 1（边界值）覆盖——单次失败就重连太激进
// 契约守门：断言对象就是常量取值范围本身，常量断言属预期，不简化
#[allow(clippy::assertions_on_constants)]
#[test]
fn c11_read_failure_threshold_not_too_aggressive() {
    assert!(
        READ_FAILURE_THRESHOLD >= 2,
        "single failure should not trigger reconnect (would cause flapping)"
    );
}

// ============================================================
// C-14 修复：会话 keepalive 契约
// ============================================================

use std::time::Duration;

/// keepalive 周期必须显著小于请求的 Session 超时（否则 server 会在本端探测之前
/// 就单方面关闭会话），响应超时必须小于探测周期，失败容忍 ≥ 2 避免抖动误触发。
///
/// NB-08：真正要守的是「最坏判定窗口」（阈值 ×（探测周期 + 单次响应等待））
/// **严格小于**会话超时——否则边界上服务端先关会话、本端仍显示「连接中」。
// 契约守门：断言对象就是常量取值范围本身，常量断言属预期，不简化
#[allow(clippy::assertions_on_constants)]
#[test]
fn c14_keepalive_timing_within_session_timeout() {
    assert!(
        KEEPALIVE_INTERVAL < Duration::from_millis(SESSION_TIMEOUT_MS as u64),
        "keepalive interval ({:?}) must be < session timeout ({}ms)",
        KEEPALIVE_INTERVAL,
        SESSION_TIMEOUT_MS
    );
    assert!(
        KEEPALIVE_RESPONSE_TIMEOUT < KEEPALIVE_INTERVAL,
        "response timeout ({:?}) must be < keepalive interval ({:?})",
        KEEPALIVE_RESPONSE_TIMEOUT,
        KEEPALIVE_INTERVAL
    );
    assert!(
        KEEPALIVE_MAX_CONSECUTIVE_FAILURES >= 2,
        "single probe failure must not tear down the session"
    );
    // NB-08：最坏判定窗口必须严格小于会话超时（不是「探测周期 < 会话超时」就够）
    assert!(
        KEEPALIVE_WORST_CASE_DETECT_MS < SESSION_TIMEOUT_MS,
        "keepalive 最坏判定窗口 {}ms（{} 次 ×（{}ms 周期 + {}ms 响应上限））\
         必须严格小于会话超时 {}ms，否则服务端可能先关会话而本端仍显示连接中",
        KEEPALIVE_WORST_CASE_DETECT_MS,
        KEEPALIVE_MAX_CONSECUTIVE_FAILURES,
        KEEPALIVE_INTERVAL.as_millis(),
        KEEPALIVE_RESPONSE_TIMEOUT.as_millis(),
        SESSION_TIMEOUT_MS
    );
}

/// keepalive 探测节点必须是标准 ServerStatus（ns=0;i=2256）——读它会触发一次
/// 完整的 Session + SecureChannel 往返，是最轻量的会话保活手段
#[test]
fn c14_keepalive_probes_standard_server_status_node() {
    let vid = keepalive_read_value_id();
    assert_eq!(vid.node_id.namespace, 0, "ServerStatus 位于命名空间 0");
    assert_eq!(
        vid.node_id,
        opcua::types::NodeId::new(0u16, SERVER_STATUS_NODE_NUMERIC_ID),
        "keepalive 探测点必须为 ns=0;i=2256"
    );
    assert_eq!(
        vid.attribute_id,
        opcua::types::AttributeId::Value as u32,
        "keepalive 探测读取 Value 属性"
    );
    assert_eq!(
        SERVER_STATUS_NODE_NUMERIC_ID, 2256,
        "OPC UA 标准 ServerStatus 节点 NumericIdentifier 为 2256"
    );
}

/// B3：诊断必须真建链 + 读 ServerStatus，而不是直接返回「正常」
#[tokio::test]
async fn b3_diag_reports_connect_failure_instead_of_faking_ok() {
    let c = OpcUaCollector::new("not-a-valid-endpoint".into(), "opcua-bus".into());
    assert!(c.diag_supported(), "opcua 应声明支持诊断");
    let msg = c.diag().await;
    assert!(msg.contains("建链失败"), "无数据必须如实报告失败：{msg}");
    assert!(!msg.contains("读取正常"), "不得伪造成功：{msg}");
}

/// 未建链时 disconnect 必须安全（keepalive_handle 为 None，不 panic）
#[tokio::test]
async fn c14_disconnect_without_connection_is_safe() {
    let c = OpcUaCollector::new("opc.tcp://127.0.0.1:4840".into(), "opcua-bus".into());
    assert!(!c.is_connected(), "新建采集器应为未连接状态");
    c.disconnect().await;
    assert!(!c.is_connected(), "disconnect 后仍应保持未连接状态");
}

// ============================================================
// 修复(审查#B4) 运行时回归：drop 必须 abort 两个后台任务并清 connected
// ============================================================
//
// 修复前：热重载整体替换 collectors 时不调用 disconnect()，keepalive 与
//         event_loop 两个后台任务继续运行（每次热重载堆积一份，与已废弃的
//         session 争用同一个 SecureChannel）。
// 修复后：Drop 中 abort 两个句柄、置 connected=false，并尽力断开 session。
//
// 已知局限：`opcua::Session` 无公开构造入口，测试无法伪造真实会话，故此处用
// 「假 JoinHandle + 假 connected」直接驱动真实 Drop，覆盖两个句柄的 abort 与
// connected 复位；Drop 中 session.disconnect() 分支需真实建链才会走到，不在
// 本用例覆盖范围内。

/// abort 触发 future drop 时置位——证明任务句柄确实被 abort
struct AbortFlag(Arc<AtomicBool>);

impl Drop for AbortFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn drop_aborts_both_tasks_and_clears_connected() {
    let event_aborted = Arc::new(AtomicBool::new(false));
    let keepalive_aborted = Arc::new(AtomicBool::new(false));

    let ef = Arc::clone(&event_aborted);
    let event_handle: JoinHandle<opcua::types::StatusCode> = tokio::spawn(async move {
        let _g = AbortFlag(ef);
        std::future::pending::<opcua::types::StatusCode>().await
    });
    let kf = Arc::clone(&keepalive_aborted);
    let keepalive_handle: JoinHandle<()> = tokio::spawn(async move {
        let _g = AbortFlag(kf);
        std::future::pending::<()>().await;
    });

    let collector = OpcUaCollector {
        endpoint: "opc.tcp://127.0.0.1:4840".to_string(),
        auth: None,
        session: Arc::new(Mutex::new(None)),
        event_loop_handle: Arc::new(Mutex::new(Some(event_handle))),
        keepalive_handle: Mutex::new(Some(keepalive_handle)),
        bus_name: "opcua-drop-bus".to_string(),
        connected: Arc::new(AtomicBool::new(true)),
        consecutive_read_failures: Arc::new(AtomicU32::new(0)),
        metrics: None,
        write_types: Mutex::new(std::collections::HashMap::new()),
    };

    // 等价热重载整体替换采集器：直接 drop（不调用 disconnect）
    //
    // 注意：AbortFlag guard 是 async 块内的**首条语句**，只有任务被轮询过一次才会
    // 构造。若 spawn 后立刻 abort，future 从未 poll → guard 从未创建 → abort 时
    // 无 guard 可 drop。故先让出调度让两个任务各被轮询一次（进入 pending），
    // 再执行 drop。
    tokio::task::yield_now().await;
    let connected = Arc::clone(&collector.connected);
    drop(collector);

    // abort 异步生效：让出调度，等被取消的 future 完成 drop
    tokio::time::sleep(Duration::from_millis(50)).await;

    assert!(
        event_aborted.load(Ordering::SeqCst),
        "event_loop 任务必须被 abort（否则会话事件循环泄漏）"
    );
    assert!(
        keepalive_aborted.load(Ordering::SeqCst),
        "keepalive 任务必须被 abort（否则探测任务泄漏）"
    );
    assert!(
        !connected.load(Ordering::Relaxed),
        "drop 后 connected 必须置 false"
    );
}

/// teardown_session（read 连续失败 / keepalive 探测失败路径）必须同时清空并
/// abort 旧 event loop；否则重连覆盖句柄后旧任务 detach 泄漏。
#[tokio::test]
async fn teardown_session_aborts_event_loop_and_clears_slot() {
    let aborted = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&aborted);
    let handle: JoinHandle<opcua::types::StatusCode> = tokio::spawn(async move {
        let _g = AbortFlag(flag);
        std::future::pending::<opcua::types::StatusCode>().await
    });
    tokio::task::yield_now().await;
    let event_loop_slot = Arc::new(Mutex::new(Some(handle)));
    let connected = AtomicBool::new(true);
    let mut session: Option<Arc<opcua::client::Session>> = None;

    OpcUaCollector::teardown_session(
        &mut session,
        &connected,
        "opcua-teardown-bus",
        "test teardown",
        &event_loop_slot,
    )
    .await;

    assert!(
        event_loop_slot.lock().await.is_none(),
        "teardown 后 event_loop_handle 必须被取出清空"
    );
    assert!(!connected.load(Ordering::Relaxed), "teardown 后必须置断连");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        aborted.load(Ordering::SeqCst),
        "teardown 后旧的 event loop 任务必须被 abort"
    );
}

// =========================================================
// 修复(审查#B4-b) 运行时回归：Drop 的 session.disconnect() 必须真正把
// CloseSession 送达服务端（真实建链，补上仅假句柄用例覆盖不到的分支）
// =========================================================
//
// 判据依据：async-opcua 服务端 SessionManager 只在两种情况下把会话移出
// sessions 表：
//   1) 收到显式 CloseSession 请求（session/manager.rs 的 close_session）；
//   2) 会话超时到期（check_session_expiry → expire_session）。
// TCP 断开 / CloseSecureChannel / event loop abort 都**不会**移除会话。
// 客户端请求的会话超时为 `SESSION_TIMEOUT_MS`（20s），而观察窗口仅 3s，故
// 「Drop 后 3s 内服务端会话数归零」只能由 CloseSession 送达解释。
//
// 计数取法：直接读服务端 ServerHandle 的 diagnostics（需先
// diagnostics_enabled(true)）中的 CurrentSessionCount——不去复用「第二个会话
// 能否建链」这种判据，因为客户端在 BadTooManySessions 下会按指数退避重试，
// 连接调用要十几秒才返回，无法在秒级窗口内稳定观测。
#[cfg(feature = "opcua-server")]
use opcua::server::{ServerBuilder, ServerHandle};
#[cfg(feature = "opcua-server")]
use opcua::types::{VariableId, Variant};
#[cfg(feature = "opcua-server")]
use tokio::net::TcpListener;

/// 读取服务端当前会话数（须先 `diagnostics_enabled(true)`）
#[cfg(feature = "opcua-server")]
fn server_session_count(handle: &ServerHandle) -> u32 {
    let dv = handle
        .info()
        .diagnostics
        .get(VariableId::Server_ServerDiagnostics_ServerDiagnosticsSummary_CurrentSessionCount)
        .expect("diagnostics_enabled(true) 后 CurrentSessionCount 必须可读");
    match dv.value {
        Some(Variant::UInt32(n)) => n,
        other => panic!("CurrentSessionCount 应为 Variant::UInt32，实际 {other:?}"),
    }
}

#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drop_delivers_close_session_to_real_server() {
    // 进程内真实 OPC UA 服务端，开启 diagnostics 以便直接观测会话数
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定本地端口");
    let port = listener.local_addr().expect("取本地端口").port();
    let endpoint = format!("opc.tcp://127.0.0.1:{port}/");

    let (server, handle) = ServerBuilder::new_anonymous("gw-opcua-drop-test")
        .application_uri("urn:gateway:opcua-test-server")
        .create_sample_keypair(true)
        .trust_client_certs(true)
        .discovery_urls(vec![endpoint.clone()])
        .diagnostics_enabled(true)
        .build()
        .expect("构建测试服务端");
    tokio::spawn(server.run_with(listener));

    // A：真实建链，服务端登记一个会话
    let a = OpcUaCollector::new(endpoint.clone(), "bus_opcua_real".into());
    tokio::time::timeout(Duration::from_secs(10), a.connect())
        .await
        .expect("A connect 超时")
        .expect("A 真实建链必须成功");
    assert!(
        a.connected.load(Ordering::Relaxed),
        "A 建链后 connected 应为 true"
    );

    // 服务端必须已登记 A 的会话（证明真实建链成功、且计数可用）
    let mut counted = false;
    for _ in 0..100 {
        if server_session_count(&handle) == 1 {
            counted = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        counted,
        "A 建链后服务端会话数应为 1，实际 {}",
        server_session_count(&handle)
    );

    // 触发 Drop：应把 CloseSession 送达服务端、移除会话
    drop(a);

    // ≤3s（远小于 `SESSION_TIMEOUT_MS` 会话超时）内服务端会话数必须归零
    let mut released = false;
    for _ in 0..150 {
        if server_session_count(&handle) == 0 {
            released = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        released,
        "Drop 后 3s 内服务端会话必须被 CloseSession 移除（否则 disconnect 未送达），实际 {}",
        server_session_count(&handle)
    );
}

// =========================================================
// UA-E2（ROI-21）：单点 Bad / 取不到值 ≠ 链路失败
// =========================================================

/// 单点 Bad / Uncertain 必须带可辨识的 `<场景>:<稳定错误码>` 原因，
/// 且后缀能被 `CollectErrorCode::from_code` 还原（北向 / 前端按码分类依赖此契约）。
#[test]
fn ua_e2_bad_and_uncertain_carry_identifiable_reason() {
    let (q, reason) = quality_from_status(Some(&StatusCode::BadUserAccessDenied));
    assert_eq!(q, Quality::Bad);
    assert_eq!(reason, "opcua_status_BadUserAccessDenied:OTHER");
    let code = reason.rsplit_once(':').map(|(_, c)| c).unwrap();
    assert_eq!(
        CollectErrorCode::from_code(code),
        Some(CollectErrorCode::Other),
        "原因后缀必须能被 from_code 还原：{reason}"
    );

    let (q, reason) = quality_from_status(Some(&StatusCode::UncertainLastUsableValue));
    assert_eq!(q, Quality::Uncertain, "Uncertain 不得被降级成 Bad");
    assert_eq!(reason, "opcua_status_UncertainLastUsableValue:OTHER");

    // 不同坏因必须可区分：权限不足 vs 节点不存在不能压成同一句
    let (_, denied) = quality_from_status(Some(&StatusCode::BadUserAccessDenied));
    let (_, unknown) = quality_from_status(Some(&StatusCode::BadNodeIdUnknown));
    assert_ne!(denied, unknown);
}

/// Good 不带原因；无状态码按 Bad 处理且原因非空（不伪造 Good）。
#[test]
fn ua_e2_good_has_no_reason_and_missing_status_is_bad() {
    let (q, reason) = quality_from_status(Some(&StatusCode::Good));
    assert_eq!(q, Quality::Good);
    assert!(reason.is_empty(), "Good 不应带失败原因：{reason}");

    let (q, reason) = quality_from_status(None);
    assert_eq!(q, Quality::Bad);
    assert_eq!(reason, "opcua_status_Bad:OTHER");
}

/// ROI-25：Bad 状态且无值是服务端明确拒绝，不得报成 InvalidFrame。
#[test]
fn ua_roi25_bad_status_without_value_is_device_rejected() {
    let dv = DataValue {
        value: None,
        status: Some(StatusCode::BadNodeIdUnknown),
        ..Default::default()
    };
    assert!(extract_value(&dv).is_err(), "前提：确实取不到值");
    match rejected_status(&dv) {
        Some(CollectorError::DeviceRejected(msg)) => {
            assert!(msg.contains("BadNodeIdUnknown"), "原因需可辨识: {msg}");
        }
        other => panic!("期望 DeviceRejected，实际 {other:?}"),
    }

    // Good 状态取不到值仍属解码问题，不冒充拒绝
    let dv = DataValue {
        value: None,
        status: Some(StatusCode::Good),
        ..Default::default()
    };
    assert!(rejected_status(&dv).is_none());
}

/// UA-E1：值提取的错误分类必须可辨识。
///
/// - 不支持的 Variant → `Unsupported`（能力不支持，不是帧错误）；
/// - 无值 / 非数字字符串 → `InvalidFrame`（报文解码问题）；
/// - Bad/Uncertain 且无值 → `DeviceRejected`（已由 `ua_roi25_*` 覆盖）。
#[test]
fn ua_e1_value_extraction_maps_unsupported_and_invalid_frame() {
    // ByteString 不在 extract_value 支持的数值类型白名单内 → Unsupported
    let dv = DataValue {
        value: Some(opcua::types::Variant::ByteString(Default::default())),
        ..Default::default()
    };
    match extract_value(&dv) {
        Err(CollectorError::Unsupported(msg)) => {
            assert!(
                msg.contains("unsupported"),
                "不支持的 Variant 原因需可辨识: {msg}"
            );
        }
        other => panic!("不支持的 Variant 应报 Unsupported（守护 UA-E1），实际 {other:?}"),
    }

    // Byte / SByte 是 OPC UA 原生数值类型（写路径同样支持），读路径不得报 Unsupported
    for (variant, expect) in [
        (opcua::types::Variant::Byte(0x12), 18.0),
        (opcua::types::Variant::SByte(-5), -5.0),
    ] {
        let dv = DataValue {
            value: Some(variant),
            ..Default::default()
        };
        assert_eq!(extract_value(&dv).expect("Byte/SByte 应可读"), expect);
    }

    // 无值：属于报文解码错误，不能冒充设备拒绝
    let dv = DataValue {
        value: None,
        status: Some(StatusCode::Good),
        ..Default::default()
    };
    match extract_value(&dv) {
        Err(CollectorError::InvalidFrame(msg)) => {
            assert!(msg.contains("no value"), "无值原因需可辨识: {msg}");
        }
        other => panic!("无值应报 InvalidFrame（守护 UA-E1），实际 {other:?}"),
    }

    // 非数字字符串：可解析为数值的字符串是合法值，非数字则属帧内容无法解码
    let dv = DataValue {
        value: Some(opcua::types::Variant::String(opcua::types::UAString::from(
            "abc",
        ))),
        ..Default::default()
    };
    match extract_value(&dv) {
        Err(CollectorError::InvalidFrame(msg)) => {
            assert!(
                msg.contains("abc"),
                "非数字字符串原因需带原值便于排查: {msg}"
            );
        }
        other => panic!("非数字字符串应报 InvalidFrame（守护 UA-E1），实际 {other:?}"),
    }

    // 反证：数值字符串仍应正常取值，避免把「非数字」规则扩大成「字符串一律失败」
    let dv = DataValue {
        value: Some(opcua::types::Variant::String(opcua::types::UAString::from(
            "7.5",
        ))),
        ..Default::default()
    };
    assert_eq!(extract_value(&dv).expect("数值字符串应可解析"), 7.5);
}

/// 原因前缀不得命中北向 OPC UA 服务端的细分关键字（小写子串匹配）。
#[test]
fn ua_e2_reason_does_not_trip_north_status_classifier() {
    for code in [
        StatusCode::Bad,
        StatusCode::BadCommunicationError,
        StatusCode::BadTimeout,
        StatusCode::BadUserAccessDenied,
        StatusCode::BadNodeIdUnknown,
    ] {
        let (_, reason) = quality_from_status(Some(&code));
        for needle in ["timeout", "communication", "disconnect", "connection"] {
            assert!(
                !reason.contains(needle),
                "原因 {:?} 误命中北向细分关键字 {:?}",
                reason,
                needle
            );
        }
    }
}

/// 回归：对「取不到值」的点位连续读取超过拆会话阈值次，
/// 链路失败计数必须保持 0、会话不得被拆（旧实现第 3 次就会拆会话）。
#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ua_e2_bad_point_does_not_trip_session_teardown() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定本地端口");
    let port = listener.local_addr().expect("取本地端口").port();
    let endpoint = format!("opc.tcp://127.0.0.1:{port}/");
    let (server, _handle) = ServerBuilder::new_anonymous("gw-opcua-ua-e2-test")
        .application_uri("urn:gateway:opcua-ua-e2-test-server")
        .create_sample_keypair(true)
        .trust_client_certs(true)
        .discovery_urls(vec![endpoint.clone()])
        .diagnostics_enabled(true)
        .build()
        .expect("构建测试服务端");
    tokio::spawn(server.run_with(listener));

    let collector = OpcUaCollector::new(endpoint, "bus_opcua_ua_e2".into());
    tokio::time::timeout(Duration::from_secs(10), collector.connect())
        .await
        .expect("connect 超时")
        .expect("真实建链必须成功");

    let point: PointConfig = serde_json::from_value(serde_json::json!({
        "id": "ua_e2_bad",
        "bus": "bus_opcua_ua_e2",
        "protocol": "opcua",
        "address": "ns=2;i=999999",
        "interval": 1
    }))
    .expect("构造点位配置");

    // 该节点在示例服务端不存在 → 每轮都拿不到值（点级失败，非链路失败）
    for _ in 0..(READ_FAILURE_THRESHOLD + 2) {
        let res = tokio::time::timeout(Duration::from_secs(5), collector.read(&point))
            .await
            .expect("read 超时");
        assert!(res.is_err(), "不存在的节点不应返回成功数据点");
        assert_eq!(
            collector.consecutive_read_failures.load(Ordering::Relaxed),
            0,
            "单点取不到值不得计入拆会话阈值"
        );
        assert!(
            collector.connected.load(Ordering::Relaxed),
            "单点问题不得把整条会话置为断连"
        );
    }
}

/// 调度路径回归：`read_batch_with_slots` 成功完成批量读后必须保留共享槽结果，
/// 不能像旧实现那样在末尾把槽全部 `take()` 抽空导致调度层全判 Timeout。
#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn read_batch_with_slots_keeps_results_in_shared_slots() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定本地端口");
    let port = listener.local_addr().expect("取本地端口").port();
    let endpoint = format!("opc.tcp://127.0.0.1:{port}/");
    let (server, _handle) = ServerBuilder::new_anonymous("gw-opcua-slots-test")
        .application_uri("urn:gateway:opcua-slots-test-server")
        .create_sample_keypair(true)
        .trust_client_certs(true)
        .discovery_urls(vec![endpoint.clone()])
        .diagnostics_enabled(true)
        .build()
        .expect("构建测试服务端");
    tokio::spawn(server.run_with(listener));

    let collector = OpcUaCollector::new(endpoint, "bus_opcua_slots".into());
    tokio::time::timeout(Duration::from_secs(10), collector.connect())
        .await
        .expect("connect 超时")
        .expect("真实建链必须成功");

    let point: PointConfig = serde_json::from_value(serde_json::json!({
        "id": "ua_slot_point",
        "bus": "bus_opcua_slots",
        "protocol": "opcua",
        "address": "ns=2;i=999999",
        "interval": 1
    }))
    .expect("构造点位配置");
    let slots: crate::south::protocol::ResultSlots = Arc::new(std::sync::Mutex::new(vec![None]));

    Collector::read_batch_with_slots(&collector, &[point], slots.clone()).await;

    let guard = slots.lock().unwrap_or_else(|e| e.into_inner());
    assert!(
        guard[0].is_some(),
        "with_slots 必须保留逐点结果（即使点位取不到值也应为 Some(Err)）"
    );
}

/// 惰性建链失败时 `read_batch` 直接路径应返回与输入等长的逐点错误（而非空 Vec）。
#[tokio::test]
async fn read_batch_connect_failure_returns_per_point_errors() {
    let collector = OpcUaCollector::new("not-a-valid-endpoint".into(), "bus_opcua_bad".into());
    let points: Vec<PointConfig> = serde_json::from_value(serde_json::json!([
        {"id":"p1","bus":"b","protocol":"opcua","address":"ns=2;i=1","interval":1},
        {"id":"p2","bus":"b","protocol":"opcua","address":"ns=2;i=2","interval":1}
    ]))
    .expect("points");
    let out = Collector::read_batch(&collector, &points).await;
    assert_eq!(out.len(), points.len(), "失败也必须与输入点位一一对应");
    assert!(out.iter().all(|r| r.is_err()));
}

/// 连续失败触发延迟拆会话前，若已有 read 成功清零失败计数，不得误拆刚恢复的会话。
#[tokio::test]
async fn recovered_read_before_background_teardown_does_not_disconnect() {
    let collector = OpcUaCollector::new("opc.tcp://127.0.0.1:4840".into(), "b".into());
    collector.connected.store(true, Ordering::Relaxed);
    for _ in 0..READ_FAILURE_THRESHOLD {
        collector.record_read_failure().await;
    }
    // 模拟后台 teardown 任务尚未拿到 session 锁时，另一路 read 已成功恢复
    collector.record_read_ok();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        collector.connected.load(Ordering::Relaxed),
        "已恢复的 read 不应被延迟 teardown 误判断连"
    );

    // 持续失败（未恢复）仍必须拆会话并置断连
    for _ in 0..READ_FAILURE_THRESHOLD {
        collector.record_read_failure().await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        !collector.connected.load(Ordering::Relaxed),
        "连续失败达到阈值且未恢复时必须置断连"
    );
}

// ============================================================
// ROI-27：UA-R3 / UA-R8 批量回填不变量
// ============================================================

fn batch_point(id: &str) -> PointConfig {
    PointConfig {
        id: id.into(),
        device_id: Some("dev".into()),
        ..PointConfig::default()
    }
}

fn double_value(v: f64) -> DataValue {
    DataValue {
        value: Some(opcua::types::Variant::Double(v)),
        ..Default::default()
    }
}

/// UA-R3：服务端少返回结果时，只有缺失的下标报 `InvalidFrame`，
/// 已返回的点位仍拿到自己的值，不得整体失败或错位。
#[test]
fn ua_r3_short_batch_marks_only_missing_index() {
    let points = vec![batch_point("p1"), batch_point("p2"), batch_point("p3")];
    let mut out: Vec<Option<CollectorResult<DataPoint>>> = points.iter().map(|_| None).collect();
    fill_batch_results(
        &points,
        &[true, true, true],
        &[],
        &[double_value(1.5), double_value(2.5)],
        100,
        |i, r| out[i] = Some(r),
    );

    let p1 = out[0].take().expect("p1 必须有结果").expect("p1 应成功");
    assert_eq!(p1.point_id, "p1");
    assert!((p1.value - 1.5).abs() < 1e-9);
    let p2 = out[1].take().expect("p2 必须有结果").expect("p2 应成功");
    assert!((p2.value - 2.5).abs() < 1e-9);

    match out[2].take().expect("p3 必须有结果") {
        Err(CollectorError::InvalidFrame(msg)) => {
            assert!(msg.contains("fewer results"), "原因需可辨识: {msg}");
        }
        other => panic!("缺失下标必须报 InvalidFrame，实际 {other:?}"),
    }
}

/// OPC UA 批量读回填必须与其它协议一致应用点位换算与 CT/PT 变比。
#[test]
fn ua_batch_fill_applies_point_conversion_and_ratio() {
    let mut point = batch_point("p1");
    point.scale = 0.1;
    point.offset = 1.0;
    point.unit = Some("kW".into());
    point.ct_ratio = Some(30.0);
    point.pt_ratio = Some(100.0);
    let dv = DataValue {
        value: Some(opcua::types::Variant::Double(2.0)),
        status: Some(StatusCode::Good),
        ..Default::default()
    };
    let mut out: Vec<Option<CollectorResult<DataPoint>>> = vec![None];
    fill_batch_results(&[point], &[true], &[], &[dv], 123, |i, r| {
        out[i] = Some(r);
    });
    let dp = out[0].take().expect("slot filled").expect("good datapoint");
    // raw 2 → ×0.1+1 = 1.2 二次侧 → ×30×100 = 3600 一次侧
    assert!((dp.value - 3600.0).abs() < 1e-9, "got {}", dp.value);
    assert!((dp.raw_value - 2.0).abs() < 1e-9);
}

/// OPC UA 写入前必须按读路径反向还原 scale/offset/变比。
#[test]
fn ua_write_raw_value_reverses_conversion_and_ratio() {
    let mut point = batch_point("p1");
    point.scale = 0.1;
    point.offset = 1.0;
    point.unit = Some("kW".into());
    point.ct_ratio = Some(30.0);
    point.pt_ratio = Some(100.0);
    let raw = prepare_write_raw_value(&point, 3600.0).expect("finite raw");
    assert!((raw - 2.0).abs() < 1e-9, "got {raw}");
}

/// UA-R8：返回顺序必须与请求下标一一对应，不得因某点解析失败而整体前移。
#[test]
fn ua_r8_batch_values_keep_request_order() {
    let points = vec![batch_point("p1"), batch_point("p2"), batch_point("p3")];
    let mut out: Vec<Option<CollectorResult<DataPoint>>> = points.iter().map(|_| None).collect();
    // 第 2 个点地址解析失败（parse_ok=false），但服务端仍按原下标返回 3 个值
    fill_batch_results(
        &points,
        &[true, false, true],
        &["bad node id".into()],
        &[double_value(10.0), double_value(20.0), double_value(30.0)],
        200,
        |i, r| out[i] = Some(r),
    );

    let p1 = out[0].take().unwrap().expect("p1 成功");
    assert!((p1.value - 10.0).abs() < 1e-9, "p1 不得拿到后面的值");
    assert!(matches!(
        out[1].take().unwrap(),
        Err(CollectorError::InvalidFrame(msg)) if msg.contains("bad node id")
    ));
    let p3 = out[2].take().unwrap().expect("p3 成功");
    assert!((p3.value - 30.0).abs() < 1e-9, "p3 必须保持第三个下标的值");
}

/// UA-R2：生产路径不显式 connect，首次 read 必须先惰性建链再发请求。
#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ua_r2_read_connects_lazily_before_first_read() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定本地端口");
    let port = listener.local_addr().expect("取本地端口").port();
    let endpoint = format!("opc.tcp://127.0.0.1:{port}/");
    let (server, _handle) = ServerBuilder::new_anonymous("gw-opcua-ua-r2-test")
        .application_uri("urn:gateway:opcua-ua-r2-test-server")
        .create_sample_keypair(true)
        .trust_client_certs(true)
        .discovery_urls(vec![endpoint.clone()])
        .diagnostics_enabled(true)
        .build()
        .expect("构建测试服务端");
    tokio::spawn(server.run_with(listener));

    let collector = OpcUaCollector::new(endpoint, "bus_opcua_ua_r2".into());
    assert!(
        !collector.connected.load(Ordering::Relaxed),
        "前提：构造后未建链"
    );

    let point: PointConfig = serde_json::from_value(serde_json::json!({
        "id": "ua_r2",
        "bus": "bus_opcua_ua_r2",
        "protocol": "opcua",
        "address": "ns=2;i=999999",
        "interval": 1
    }))
    .expect("构造点位配置");

    // 节点不存在，但 read 入口必须先完成建链；不能因未连接就跳过建链
    let _ = tokio::time::timeout(Duration::from_secs(10), collector.read(&point))
        .await
        .expect("read 超时");
    assert!(
        collector.connected.load(Ordering::Relaxed),
        "read 入口必须先惰性建链"
    );
}

// ============================================================
// 审计批 G-T2a：UA-R2 / UA-R5 / UA-R6 边界与关系断言
// ============================================================

/// UA-R2：重复 connect 不得重建会话。
///
/// 实现 `mod.rs:619-620` 在 session 槽位已有会话时直接返回 `Ok(())`。本用例用两个
/// 可观测点锁定该幂等行为：
/// 1) `Arc::as_ptr` 身份不变——槽位里仍是同一个 `Arc<Session>` 实例；
/// 2) 服务端 `CurrentSessionCount` 仍为 1——没有在服务端登记第二个会话。
/// 若实现改成「先拆再建」，两项断言都会失败。
#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ua_r2_repeated_connect_does_not_rebuild_session() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定本地端口");
    let port = listener.local_addr().expect("取本地端口").port();
    let endpoint = format!("opc.tcp://127.0.0.1:{port}/");
    let (server, handle) = ServerBuilder::new_anonymous("gw-opcua-ua-r2-repeat")
        .application_uri("urn:gateway:opcua-ua-r2-repeat-server")
        .create_sample_keypair(true)
        .trust_client_certs(true)
        .discovery_urls(vec![endpoint.clone()])
        .diagnostics_enabled(true)
        .build()
        .expect("构建测试服务端");
    tokio::spawn(server.run_with(listener));

    let collector = OpcUaCollector::new(endpoint, "bus_opcua_ua_r2_repeat".into());
    tokio::time::timeout(Duration::from_secs(10), collector.connect())
        .await
        .expect("首次 connect 超时")
        .expect("首次真实建链必须成功");
    assert!(
        collector.connected.load(Ordering::Relaxed),
        "首次建链成功后 connected 必须为 true（connect 内部已等到 wait_for_connection 成功）"
    );

    // 服务端登记 1 个会话：证明首次建链真实生效，也确认该计数可作后续判据
    let mut counted = false;
    for _ in 0..100 {
        if server_session_count(&handle) == 1 {
            counted = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        counted,
        "首次建链后服务端会话数应为 1，实际 {}",
        server_session_count(&handle)
    );

    let ptr_before = {
        let guard = collector.session.lock().await;
        let session = guard.as_ref().expect("首次建链后 session 必须存在");
        Arc::as_ptr(session)
    };

    // 重复 connect：实现应在槽位已有会话时直接返回 Ok，不得重建
    tokio::time::timeout(Duration::from_secs(10), collector.connect())
        .await
        .expect("重复 connect 超时")
        .expect("重复 connect 必须幂等成功");

    let ptr_after = {
        let guard = collector.session.lock().await;
        let session = guard.as_ref().expect("重复 connect 后 session 不得丢失");
        Arc::as_ptr(session)
    };
    assert_eq!(
        ptr_before, ptr_after,
        "重复 connect 不得替换会话对象（必须仍是同一个 Arc<Session> 实例）"
    );
    assert_eq!(
        server_session_count(&handle),
        1,
        "重复 connect 不得在服务端新建第二个会话"
    );
    assert!(
        collector.connected.load(Ordering::Relaxed),
        "重复 connect 后仍应保持已连接状态"
    );
}

/// UA-R5：读失败阈值必须在会话超时之前到达。
///
/// 阈值是「连续读失败次数」，会话超时是毫秒；把阈值按采集最快 1s/次 换算成
/// 最长判定耗时，必须严格小于会话超时——否则会出现「会话先掉、计数还没到」，
/// 整站离线但页面仍显示连接中。
// 契约守门：断言对象就是常量之间的关系本身，常量断言属预期，不简化
#[allow(clippy::assertions_on_constants)]
#[test]
fn ua_r5_threshold_is_below_session_timeout() {
    // 采集周期最快按 1s 计（现场最小配置粒度），阈值次失败的总耗时必须早于会话超时。
    let worst_case_ms = u64::from(READ_FAILURE_THRESHOLD) * 1_000;
    assert!(
        worst_case_ms < u64::from(SESSION_TIMEOUT_MS),
        "读失败阈值 {} 次 × 1s = {}ms 必须小于会话超时 {}ms，否则会话先掉、计数还没到",
        READ_FAILURE_THRESHOLD,
        worst_case_ms,
        SESSION_TIMEOUT_MS
    );
}

/// UA-R6：keepalive 失败达阈值必须拆会话；`try_lock` 抢不到必须跳过、不得阻塞采集。
///
/// 一个用例覆盖两个可观测行为：
/// 1) 锁竞争跳过：测试持有 `session` 锁跨越一个完整 `KEEPALIVE_INTERVAL`。supervisor
///    醒来时 `try_lock` 立即返回 `Err`（`mod.rs:347-355` 的跳过分支），烧掉一个周期
///    而不拆会话；同时 `try_lock` 本身不阻塞（耗时 < 100ms），说明探测不会卡住读路径。
/// 2) 达阈值拆会话：让当前 session 失效（直接 `disconnect`，模拟半开会话），
///    supervisor 连续 `KEEPALIVE_MAX_CONSECUTIVE_FAILURES` 次探测失败后必须清空
///    session 槽位并置 `connected=false`。
#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ua_r6_keepalive_threshold_tears_down_and_skips_on_lock_contention() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定本地端口");
    let port = listener.local_addr().expect("取本地端口").port();
    let endpoint = format!("opc.tcp://127.0.0.1:{port}/");
    let (server, _handle) = ServerBuilder::new_anonymous("gw-opcua-ua-r6-test")
        .application_uri("urn:gateway:opcua-ua-r6-test-server")
        .create_sample_keypair(true)
        .trust_client_certs(true)
        .discovery_urls(vec![endpoint.clone()])
        .diagnostics_enabled(true)
        .build()
        .expect("构建测试服务端");
    tokio::spawn(server.run_with(listener));

    let collector = OpcUaCollector::new(endpoint, "bus_opcua_ua_r6".into());
    tokio::time::timeout(Duration::from_secs(10), collector.connect())
        .await
        .expect("connect 超时")
        .expect("真实建链必须成功");
    assert!(
        collector.connected.load(Ordering::Relaxed),
        "建链后 connected 应为 true"
    );

    // ---- 阶段 1：session 锁被读路径占用 → 本周期 try_lock 跳过，不阻塞 ----
    // 持锁等价于 read 正在使用 session；supervisor 此时必须跳过而不是排队等待。
    let guard = collector.session.lock().await;

    let t0 = std::time::Instant::now();
    let busy = collector.session.try_lock().is_err();
    assert!(
        busy,
        "锁被占用时 try_lock 必须返回 Err（supervisor 据此跳过本周期）"
    );
    assert!(
        t0.elapsed() < Duration::from_millis(100),
        "try_lock 抢不到必须立即返回，不得阻塞采集（实测耗时 {:?}）",
        t0.elapsed()
    );

    // 跨过一个完整探测周期：supervisor 应跳过，会话不得被拆除
    tokio::time::sleep(KEEPALIVE_INTERVAL + Duration::from_secs(1)).await;
    assert!(
        collector.connected.load(Ordering::Relaxed),
        "锁竞争导致跳过时，supervisor 不得把连接置为断连"
    );
    assert!(guard.is_some(), "锁竞争导致跳过时，session 槽位不得被清空");

    // ---- 阶段 2：探测连续失败达阈值 → 拆会话 ----
    // 直接断开当前 session（模拟半开会话），让后续 keepalive 探测必然失败；
    // 槽位仍由 collector 持有，由 supervisor 在达到阈值后负责拆除。
    let dead_session = guard.as_ref().expect("session 仍应存在").clone();
    let _ = dead_session.disconnect().await;
    drop(guard);

    // 等 supervisor 累积到阈值次数后拆会话：留出 ≥2 个探测周期 + 单次响应超时的余量
    let mut torn_down = false;
    for _ in 0..300 {
        if !collector.connected.load(Ordering::Relaxed) {
            torn_down = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        torn_down,
        "keepalive 连续失败达阈值 {} 次后必须置 connected=false",
        KEEPALIVE_MAX_CONSECUTIVE_FAILURES
    );
    assert!(
        collector.session.lock().await.is_none(),
        "达阈值拆会话后 session 槽位必须被清空（否则下一次 read 会复用死会话）"
    );
}

// ============================================================
// P1-4：OPC UA 写入（按节点当前类型转换 + Write 服务）
// ============================================================

/// 写入变体必须与节点当前类型一致；整型越界/小数被拒绝（不静默截断）。
#[test]
fn opcua_write_variant_matches_node_type_and_validates_range() {
    let dv = |v: opcua::types::Variant| DataValue {
        value: Some(v),
        ..Default::default()
    };

    match encode_write_variant(&dv(opcua::types::Variant::Double(0.0)), 12.5).unwrap() {
        opcua::types::Variant::Double(v) => assert_eq!(v, 12.5),
        other => panic!("Double 节点应写 Double，实际 {other:?}"),
    }
    match encode_write_variant(&dv(opcua::types::Variant::Float(0.0)), 2.5).unwrap() {
        opcua::types::Variant::Float(v) => assert_eq!(v, 2.5),
        other => panic!("Float 节点应写 Float，实际 {other:?}"),
    }
    match encode_write_variant(&dv(opcua::types::Variant::Boolean(false)), 1.0).unwrap() {
        opcua::types::Variant::Boolean(v) => assert!(v),
        other => panic!("Boolean 节点应写 Boolean，实际 {other:?}"),
    }
    match encode_write_variant(&dv(opcua::types::Variant::Int16(0)), -12.0).unwrap() {
        opcua::types::Variant::Int16(v) => assert_eq!(v, -12),
        other => panic!("Int16 节点应写 Int16，实际 {other:?}"),
    }
    match encode_write_variant(&dv(opcua::types::Variant::UInt16(0)), 65535.0).unwrap() {
        opcua::types::Variant::UInt16(v) => assert_eq!(v, 65535),
        other => panic!("UInt16 节点应写 UInt16，实际 {other:?}"),
    }

    // 越界 / 小数：必须在组包前拒绝
    for bad in [40000.0, -40000.0, 3.5] {
        let err = encode_write_variant(&dv(opcua::types::Variant::Int16(0)), bad)
            .expect_err("越界/小数必须拒绝");
        assert!(
            matches!(err, CollectorError::InvalidConfig(_)),
            "got {err:?}"
        );
    }
    // 非有限值拒绝
    let err = encode_write_variant(&dv(opcua::types::Variant::Double(0.0)), f64::NAN)
        .expect_err("NaN 必须拒绝");
    assert!(
        matches!(err, CollectorError::InvalidConfig(_)),
        "got {err:?}"
    );
    // 节点当前无值：无法推断类型 → Unsupported（不猜测类型硬写）
    let err = encode_write_variant(&DataValue::default(), 1.0).expect_err("无值必须拒绝");
    assert!(matches!(err, CollectorError::Unsupported(_)), "got {err:?}");
    // 不支持的 Variant 类型 → Unsupported
    let err = encode_write_variant(&dv(opcua::types::Variant::Empty), 1.0)
        .expect_err("空/不支持类型必须拒绝");
    assert!(matches!(err, CollectorError::Unsupported(_)), "got {err:?}");
}

/// 服务端非 Good 状态码必须映射为明确失败（设备已回话且拒绝）。
#[test]
fn opcua_write_status_error_maps_to_definite_failure() {
    assert!(matches!(
        write_status_error(StatusCode::BadNotWritable),
        CollectorError::DeviceRejected(_)
    ));
    assert!(matches!(
        write_status_error(StatusCode::BadUserAccessDenied),
        CollectorError::DeviceRejected(_)
    ));
    assert!(matches!(
        write_status_error(StatusCode::BadTypeMismatch),
        CollectorError::InvalidConfig(_)
    ));
    assert!(matches!(
        write_status_error(StatusCode::BadNodeIdUnknown),
        CollectorError::InvalidConfig(_)
    ));
    // 写结果三态：Good=成功；Uncertain=结果未知（禁止重试）；Bad=明确失败
    assert!(map_write_status(StatusCode::Good).is_ok());
    let err = map_write_status(StatusCode::UncertainLastUsableValue)
        .expect_err("Uncertain 必须判为结果未知");
    assert!(
        matches!(err, CollectorError::WriteUncertain(_)),
        "Uncertain 不得压成明确失败（重试可能造成重复写），实际 {err:?}"
    );
    let err = map_write_status(StatusCode::BadNotWritable).expect_err("Bad 必须失败");
    assert!(matches!(err, CollectorError::DeviceRejected(_)));
}

/// 写入类型推断：内建 DataType / 节点 DataType 属性 / 点位 data_type 配置三级来源。
#[test]
fn opcua_write_type_inference_supports_builtin_and_point_data_type() {
    use opcua::types::{DataTypeId, NodeId, Variant};

    assert_eq!(
        write_type_of_data_type_id(DataTypeId::Double as u32),
        Some(WriteType::Double)
    );
    assert_eq!(
        write_type_of_data_type_id(DataTypeId::Boolean as u32),
        Some(WriteType::Boolean)
    );
    assert_eq!(
        write_type_of_data_type_id(DataTypeId::String as u32),
        Some(WriteType::String)
    );
    // DateTime 等非标量支持类型不猜测
    assert_eq!(
        write_type_of_data_type_id(DataTypeId::DateTime as u32),
        None
    );

    // ns=0 的标准 DataType 节点可识别；自定义命名空间/字符串标识不识别
    let std_nid = NodeId::new(0u16, DataTypeId::Double as u32);
    assert_eq!(write_type_of_node_id(&std_nid), Some(WriteType::Double));
    assert_eq!(write_type_of_node_id(&NodeId::new(2u16, 11u32)), None);
    assert_eq!(write_type_of_node_id(&NodeId::new(0u16, "Double")), None);

    // 点位 data_type 兼容前端缩写与 OPC UA 类型名（大小写不敏感）
    assert_eq!(
        write_type_of_point_data_type(" double "),
        Some(WriteType::Double)
    );
    assert_eq!(
        write_type_of_point_data_type("U16"),
        Some(WriteType::UInt16)
    );
    assert_eq!(
        write_type_of_point_data_type("boolean"),
        Some(WriteType::Boolean)
    );
    assert_eq!(write_type_of_point_data_type("bogus"), None);

    match encode_write_variant_for_type(WriteType::Int16, -12.0).unwrap() {
        Variant::Int16(v) => assert_eq!(v, -12),
        other => panic!("Int16 应编码为 Int16，实际 {other:?}"),
    }
    let err = encode_write_variant_for_type(WriteType::UInt16, 70000.0).expect_err("越界必须拒绝");
    assert!(matches!(err, CollectorError::InvalidConfig(_)));

    // 64 位整型边界：f64 无法精确表示 i64::MAX / u64::MAX，2^63 / 2^64 必须拒绝，
    // 不能通过上界校验后被 `as` 饱和成 MAX 静默写错值。
    let two_pow_63 = 9_223_372_036_854_775_808.0_f64;
    let two_pow_64 = 18_446_744_073_709_551_616.0_f64;
    assert!(matches!(
        encode_write_variant_for_type(WriteType::Int64, two_pow_63),
        Err(CollectorError::InvalidConfig(_))
    ));
    assert!(matches!(
        encode_write_variant_for_type(WriteType::UInt64, two_pow_64),
        Err(CollectorError::InvalidConfig(_))
    ));
    assert!(matches!(
        encode_write_variant_for_type(WriteType::UInt64, -1.0),
        Err(CollectorError::InvalidConfig(_))
    ));
    assert!(encode_write_variant_for_type(WriteType::Int64, -two_pow_63).is_ok());
    assert!(encode_write_variant_for_type(WriteType::UInt64, two_pow_63).is_ok());
}

/// 写类型缓存键必须同时区分节点地址与点位 data_type：同一节点不同配置不得串类型
#[test]
fn write_cache_key_distinguishes_address_and_data_type() {
    let a = PointConfig {
        address: "ns=2;s=Setpoint".into(),
        data_type: None,
        ..Default::default()
    };
    let mut b = a.clone();
    b.data_type = Some("double".into());
    let mut c = a.clone();
    c.address = "ns=2;s=Other".into();

    assert_eq!(write_cache_key(&a), write_cache_key(&a.clone()));
    assert_ne!(
        write_cache_key(&a),
        write_cache_key(&b),
        "同节点不同 data_type 必须使用不同缓存键"
    );
    assert_ne!(
        write_cache_key(&a),
        write_cache_key(&c),
        "不同节点地址必须使用不同缓存键"
    );
}

/// P2：写结果未知（含服务端返回 Uncertain 状态）必须计入
/// `gateway_bus_write_uncertain_total`；明确失败不计数。
#[test]
fn opcua_write_uncertain_increments_bus_metric() {
    use crate::engine::metrics::Metrics;
    use std::sync::atomic::Ordering;

    let metrics = Arc::new(Metrics::new());
    let collector = OpcUaCollector::new("opc.tcp://127.0.0.1:4840".into(), "opcua-m".into())
        .with_metrics(metrics.clone());
    let read = || metrics.bus.write_uncertain_total.load(Ordering::Relaxed);
    assert_eq!(read(), 0);

    let err = collector.mark_uncertain(CollectorError::WriteUncertain("status uncertain".into()));
    assert!(matches!(err, CollectorError::WriteUncertain(_)));
    assert_eq!(read(), 1, "WriteUncertain 必须计数");

    let err = collector.mark_uncertain(CollectorError::IoError("timeout".into()));
    assert!(matches!(err, CollectorError::WriteUncertain(_)));
    assert_eq!(read(), 2, "传输层失败转换后必须计数");

    let err = collector.mark_uncertain(CollectorError::DeviceRejected("bad".into()));
    assert!(matches!(err, CollectorError::DeviceRejected(_)));
    assert_eq!(read(), 2, "明确失败不得计入结果未知");
}

/// 仿真从站（进程内 OPC UA 服务端）读回确定性值：覆盖真实会话建链 + Read 服务 +
/// DataValue 解码链路，与其它协议 golden/仿真从站测试同一覆盖维度。
#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opcua_simulated_server_reads_golden_value() {
    let server = crate::test_support::OpcUaTestServer::start()
        .await
        .expect("opcua test server start");
    server.set_value(42.5);
    let collector = OpcUaCollector::new(server.endpoint.clone(), "bus_opcua_sim_read".into());
    let point: PointConfig = serde_json::from_value(serde_json::json!({
        "id": "ua_sim_read",
        "bus": "bus_opcua_sim_read",
        "protocol": "opcua",
        "address": server.address(),
        "interval": 1
    }))
    .expect("构造点位配置");

    let dp = tokio::time::timeout(Duration::from_secs(10), collector.read(&point))
        .await
        .expect("read 超时")
        .expect("仿真从站读必须成功");
    assert!(
        (dp.value - 42.5).abs() < 1e-9,
        "仿真从站应读回 42.5，实际 {}",
        dp.value
    );
    assert_eq!(dp.quality, Quality::Good);
    collector.disconnect().await;
}

/// P1-4 端到端：真实 OPC UA 服务端上，可写 Double 节点写入后读回一致；
/// 只读节点写入必须明确失败（DeviceRejected），不得伪装成功。
#[cfg(feature = "opcua-server")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opcua_write_updates_writable_node_and_rejects_readonly() {
    let server = crate::test_support::OpcUaTestServer::start()
        .await
        .expect("opcua test server start");
    let collector = OpcUaCollector::new(server.endpoint.clone(), "bus_opcua_write".into());
    let mk_point = |addr: String| -> PointConfig {
        serde_json::from_value(serde_json::json!({
            "id": "ua_write",
            "bus": "bus_opcua_write",
            "protocol": "opcua",
            "address": addr,
            "interval": 1
        }))
        .expect("构造点位配置")
    };
    let w_point = mk_point(server.address());
    let ro_point = mk_point(server.readonly_address());

    tokio::time::timeout(Duration::from_secs(10), collector.write(&w_point, 42.5))
        .await
        .expect("write 超时")
        .expect("写入可写节点必须成功");

    // 经真实 Read 服务读回核实值确实生效（不是仅返回 Ok）
    let dp = tokio::time::timeout(Duration::from_secs(5), collector.read(&w_point))
        .await
        .expect("read 超时")
        .expect("写入后读回必须成功");
    assert!(
        (dp.value - 42.5).abs() < 1e-9,
        "写入后读回值应为 42.5，实际 {}",
        dp.value
    );
    assert!(
        matches!(
            collector
                .write_types
                .lock()
                .await
                .get(&write_cache_key(&w_point)),
            Some(WriteType::Double)
        ),
        "首次写入后应缓存节点推断出的 WriteType，避免后续每次写都预读"
    );

    // 只读节点写入：服务端明确拒绝 → DeviceRejected（明确失败）
    let err = tokio::time::timeout(Duration::from_secs(5), collector.write(&ro_point, 1.0))
        .await
        .expect("write 超时")
        .expect_err("写入只读节点必须失败");
    assert!(
        matches!(err, CollectorError::DeviceRejected(_)),
        "只读节点应报 DeviceRejected，实际 {err:?}"
    );

    // 写-only 节点（无 CURRENT_READ，Value/DataType 均不可读）：
    // 未配置 data_type 时必须明确失败，不得伪装成功
    let wo_point = mk_point(server.writeonly_address());
    let err = tokio::time::timeout(Duration::from_secs(5), collector.write(&wo_point, 7.5))
        .await
        .expect("write 超时")
        .expect_err("写-only 节点未配 data_type 必须失败");
    assert!(
        matches!(
            err,
            CollectorError::DeviceRejected(_) | CollectorError::Unsupported(_)
        ),
        "写-only 节点缺类型信息应明确报错，实际 {err:?}"
    );
    // 配置 data_type=double 后不依赖预读 Value，写入必须成功
    let mut wo_typed = mk_point(server.writeonly_address());
    wo_typed.data_type = Some("double".into());
    tokio::time::timeout(Duration::from_secs(5), collector.write(&wo_typed, 7.5))
        .await
        .expect("write 超时")
        .expect("写-only 节点配置 data_type 后必须可写");
    assert!(
        matches!(
            collector
                .write_types
                .lock()
                .await
                .get(&write_cache_key(&wo_typed)),
            Some(WriteType::Double)
        ),
        "写-only 节点按 data_type 推断后也应缓存类型"
    );

    collector.disconnect().await;
    assert!(
        collector.write_types.lock().await.is_empty(),
        "断链后类型缓存必须清空，重连后重新推断"
    );

    drop(collector);
}

// =========================================================================
// Golden 二进制帧回归（决策表 #10）
//
// 样本在 `gateway-core/tests/fixtures/golden/opcua/*.hex`，逐字节锁定：
// - UA-TCP HEL / ACK 握手帧
// - NodeId 二进制编码（字符串 / 数字 / ServerStatus 保活节点）
// - DataValue 二进制编码（Double Good / Bad 无值）
// - ReadRequest / ReadResponse / WriteRequest / WriteResponse 服务报文
//
// OPC UA 底层编解码由 async-opcua 提供，样本锁定当前依赖版本下的线上字节；
// 升级 async-opcua 或改动 NodeId/DataValue 处理逻辑时，任何字节变化都会在此暴露。
// =========================================================================

mod golden {
    use super::*;
    use opcua::core::comms::tcp_types::{AcknowledgeMessage, HelloMessage};
    use opcua::types::{
        AttributeId, BinaryDecodable, BinaryEncodable, ContextOwned, DateTime, ExtensionObject,
        NodeId, NumericRange, QualifiedName, ReadRequest, ReadResponse, ReadValueId, RequestHeader,
        ResponseHeader, TimestampsToReturn, Variant, WriteRequest, WriteResponse, WriteValue,
    };

    fn assert_hex(rel: &str, bytes: &[u8]) {
        crate::south::protocol::golden::assert_golden(rel, bytes);
    }

    fn load(rel: &str) -> Vec<u8> {
        crate::south::protocol::golden::load(rel)
    }

    fn fixed_time() -> DateTime {
        DateTime::ymd_hms(2026, 10, 15, 12, 30, 45)
    }

    fn fixed_request_header() -> RequestHeader {
        let mut header = RequestHeader::new(&NodeId::null(), &fixed_time(), 1);
        header.timeout_hint = 10_000;
        header
    }

    fn fixed_response_header() -> ResponseHeader {
        ResponseHeader {
            timestamp: fixed_time(),
            request_handle: 1,
            service_result: StatusCode::Good,
            service_diagnostics: Default::default(),
            string_table: None,
            additional_header: ExtensionObject::null(),
        }
    }

    /// UA-TCP 握手帧：HEL（客户端 hello）与 ACK（服务端确认）逐字节锁定
    #[test]
    fn golden_opcua_ua_tcp_hello_and_ack() {
        let ctx_owned = ContextOwned::default();
        let ctx = ctx_owned.context();

        let hello = HelloMessage::new("opc.tcp://127.0.0.1:4840/gateway", 65_536, 65_536, 0, 0);
        let bytes = hello.encode_to_vec(&ctx);
        assert_hex("opcua/ua_tcp_hello.hex", &bytes);
        let loaded = load("opcua/ua_tcp_hello.hex");
        assert_eq!(&loaded[..4], b"HELF".as_slice(), "HEL 帧头应为 HELF");
        let decoded = HelloMessage::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden HEL 必须可解码");
        assert_eq!(
            decoded.endpoint_url.as_ref(),
            "opc.tcp://127.0.0.1:4840/gateway"
        );
        assert_eq!(decoded.receive_buffer_size, 65_536);
        assert_eq!(decoded.send_buffer_size, 65_536);

        let ack = AcknowledgeMessage::new(0, 65_536, 65_536, 0, 0);
        let bytes = ack.encode_to_vec(&ctx);
        assert_hex("opcua/ua_tcp_ack.hex", &bytes);
        let loaded = load("opcua/ua_tcp_ack.hex");
        assert_eq!(&loaded[..4], b"ACKF".as_slice(), "ACK 帧头应为 ACKF");
        let decoded =
            AcknowledgeMessage::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
                .expect("golden ACK 必须可解码");
        assert_eq!(decoded.receive_buffer_size, 65_536);
        assert_eq!(decoded.max_chunk_count, 0);
    }

    /// NodeId 二进制编码：字符串 / 数字 / ServerStatus 保活节点
    #[test]
    fn golden_opcua_node_id_encodings() {
        let ctx_owned = ContextOwned::default();
        let ctx = ctx_owned.context();

        // 字符串节点 ns=2;s=Temperature
        let nid = parse_node_id("ns=2;s=Temperature").expect("解析字符串 NodeId");
        let bytes = nid.encode_to_vec(&ctx);
        assert_hex("opcua/nodeid_ns2_string_temperature.hex", &bytes);
        assert_eq!(bytes[0], 0x03, "String NodeId 编码字节应为 0x03");
        let loaded = load("opcua/nodeid_ns2_string_temperature.hex");
        let decoded = NodeId::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden 字符串 NodeId 必须可解码");
        assert_eq!(decoded, nid);

        // 数字节点 ns=2;i=1001
        let nid = parse_node_id("ns=2;i=1001").expect("解析数字 NodeId");
        let bytes = nid.encode_to_vec(&ctx);
        assert_hex("opcua/nodeid_ns2_numeric_1001.hex", &bytes);
        assert_eq!(
            bytes[0], 0x01,
            "ns=2;i=1001 落在 FourByte 紧凑编码范围，编码字节应为 0x01"
        );
        let loaded = load("opcua/nodeid_ns2_numeric_1001.hex");
        let decoded = NodeId::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden 数字 NodeId 必须可解码");
        assert_eq!(decoded, nid);

        // 保活探测节点 ns=0;i=2256（ServerStatus）
        let vid = keepalive_read_value_id();
        let bytes = vid.node_id.encode_to_vec(&ctx);
        assert_hex("opcua/nodeid_server_status_2256.hex", &bytes);
        let loaded = load("opcua/nodeid_server_status_2256.hex");
        let decoded = NodeId::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden ServerStatus NodeId 必须可解码");
        assert_eq!(decoded, vid.node_id);
    }

    /// DataValue 二进制编码：Good Double 可还原读数；Bad 无值必须判设备拒绝
    #[test]
    fn golden_opcua_datavalue_good_and_bad() {
        let ctx_owned = ContextOwned::default();
        let ctx = ctx_owned.context();

        let good = DataValue {
            value: Some(Variant::Double(42.5)),
            status: Some(StatusCode::Good),
            ..Default::default()
        };
        let bytes = good.encode_to_vec(&ctx);
        assert_hex("opcua/datavalue_double_42_5_good.hex", &bytes);
        let loaded = load("opcua/datavalue_double_42_5_good.hex");
        let decoded = DataValue::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden DataValue 必须可解码");
        assert_eq!(extract_value(&decoded).expect("提取 Double"), 42.5);
        assert_eq!(
            quality_from_status(decoded.status.as_ref()).0,
            Quality::Good
        );

        let bad = DataValue {
            value: None,
            status: Some(StatusCode::BadNodeIdUnknown),
            ..Default::default()
        };
        let bytes = bad.encode_to_vec(&ctx);
        assert_hex("opcua/datavalue_bad_node_unknown.hex", &bytes);
        let loaded = load("opcua/datavalue_bad_node_unknown.hex");
        let decoded = DataValue::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden DataValue 必须可解码");
        assert!(
            matches!(
                rejected_status(&decoded),
                Some(CollectorError::DeviceRejected(_))
            ),
            "Bad 无值样本必须判设备拒绝"
        );
    }

    /// ReadRequest 二进制编码（ns=2;i=1001，AttributeId=Value，Both 时间戳）
    #[test]
    fn golden_opcua_read_request_ns2_i1001() {
        let ctx_owned = ContextOwned::default();
        let ctx = ctx_owned.context();

        let node = parse_node_id("ns=2;i=1001").expect("解析数字 NodeId");
        let req = ReadRequest {
            request_header: fixed_request_header(),
            max_age: 0.0,
            timestamps_to_return: TimestampsToReturn::Both,
            nodes_to_read: Some(vec![ReadValueId {
                node_id: node.clone(),
                attribute_id: AttributeId::Value as u32,
                index_range: NumericRange::None,
                data_encoding: QualifiedName::null(),
            }]),
        };
        let bytes = req.encode_to_vec(&ctx);
        assert_hex("opcua/read_request_ns2_i1001.hex", &bytes);

        let loaded = load("opcua/read_request_ns2_i1001.hex");
        let decoded = ReadRequest::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden ReadRequest 必须可解码");
        assert_eq!(decoded.request_header.request_handle, 1);
        assert_eq!(decoded.request_header.timeout_hint, 10_000);
        assert_eq!(decoded.timestamps_to_return, TimestampsToReturn::Both);
        let nodes = decoded.nodes_to_read.expect("nodes_to_read");
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].node_id, node);
        assert_eq!(nodes[0].attribute_id, AttributeId::Value as u32);
    }

    /// ReadResponse 二进制编码：单个 Double Good 结果可还原 42.5
    #[test]
    fn golden_opcua_read_response_double_good() {
        let ctx_owned = ContextOwned::default();
        let ctx = ctx_owned.context();

        let resp = ReadResponse {
            response_header: fixed_response_header(),
            results: Some(vec![DataValue {
                value: Some(Variant::Double(42.5)),
                status: Some(StatusCode::Good),
                ..Default::default()
            }]),
            diagnostic_infos: None,
        };
        let bytes = resp.encode_to_vec(&ctx);
        assert_hex("opcua/read_response_double_42_5_good.hex", &bytes);

        let loaded = load("opcua/read_response_double_42_5_good.hex");
        let decoded = ReadResponse::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden ReadResponse 必须可解码");
        assert_eq!(decoded.response_header.service_result, StatusCode::Good);
        let results = decoded.results.expect("results");
        assert_eq!(results.len(), 1);
        assert_eq!(extract_value(&results[0]).expect("提取 Double"), 42.5);
        assert_eq!(
            quality_from_status(results[0].status.as_ref()).0,
            Quality::Good
        );
    }

    /// WriteRequest / WriteResponse：Good 成功、BadNotWritable 明确失败
    #[test]
    fn golden_opcua_write_request_and_responses() {
        let ctx_owned = ContextOwned::default();
        let ctx = ctx_owned.context();

        let node = parse_node_id("ns=2;s=Setpoint").expect("解析字符串 NodeId");
        let req = WriteRequest {
            request_header: fixed_request_header(),
            nodes_to_write: Some(vec![WriteValue {
                node_id: node.clone(),
                attribute_id: AttributeId::Value as u32,
                index_range: NumericRange::None,
                value: DataValue {
                    value: Some(Variant::Double(12.5)),
                    ..Default::default()
                },
            }]),
        };
        let bytes = req.encode_to_vec(&ctx);
        assert_hex("opcua/write_request_ns2_s_setpoint.hex", &bytes);

        let loaded = load("opcua/write_request_ns2_s_setpoint.hex");
        let decoded = WriteRequest::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden WriteRequest 必须可解码");
        let nodes = decoded.nodes_to_write.expect("nodes_to_write");
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].node_id, node);
        assert_eq!(extract_value(&nodes[0].value).expect("提取 Double"), 12.5);

        let ok = WriteResponse {
            response_header: fixed_response_header(),
            results: Some(vec![StatusCode::Good]),
            diagnostic_infos: None,
        };
        let bytes = ok.encode_to_vec(&ctx);
        assert_hex("opcua/write_response_good.hex", &bytes);
        let loaded = load("opcua/write_response_good.hex");
        let decoded = WriteResponse::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden WriteResponse 必须可解码");
        let results = decoded.results.expect("results");
        assert_eq!(results, vec![StatusCode::Good]);
        assert!(map_write_status(results[0]).is_ok());

        let bad = WriteResponse {
            response_header: fixed_response_header(),
            results: Some(vec![StatusCode::BadNotWritable]),
            diagnostic_infos: None,
        };
        let bytes = bad.encode_to_vec(&ctx);
        assert_hex("opcua/write_response_bad_not_writable.hex", &bytes);
        let loaded = load("opcua/write_response_bad_not_writable.hex");
        let decoded = WriteResponse::decode(&mut std::io::Cursor::new(loaded.as_slice()), &ctx)
            .expect("golden WriteResponse 必须可解码");
        let results = decoded.results.expect("results");
        assert!(matches!(
            map_write_status(results[0]),
            Err(CollectorError::DeviceRejected(_))
        ));
    }
}
