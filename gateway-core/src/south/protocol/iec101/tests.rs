//! IEC 60870-5-101 单元测试 + 内存串口桩端到端测试
//!
//! 端到端部分通过 `tokio::io::duplex` 注入内存串口对，驱动**真实**
//! `BusManager`（串行任务）+ 真实 `Iec101Collector`。设备侧桩为独立手写实现
//! （按请求帧结构分派、手工构造响应帧），作为交叉验证 oracle，不复用生产构造逻辑。

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::frames::*;
use super::parse_ioa;
use super::Iec101Collector;
use crate::config::{BusConfig, PointConfig};
use crate::engine::metrics::Metrics;
use crate::engine::model::Quality;
use crate::south::bus::{BusDeps, BusManager, FrameBuffer, SerialHandle};
use crate::south::protocol::common::asdu::{parse_asdu_checked, AsduDecode, IoaDataMap};
use crate::south::protocol::Collector;

// ============================================================
// 纯函数单元测试
// ============================================================

#[test]
fn test_parse_ioa_enforces_24bit_range() {
    assert_eq!(parse_ioa("16777215").expect("max 24-bit IOA"), 0x00FF_FFFF);
    assert!(
        matches!(
            parse_ioa("16777216"),
            Err(crate::south::protocol::CollectorError::InvalidConfig(_))
        ),
        "超过 3 字节 IOA 必须按非法配置拒绝"
    );
    assert!(parse_ioa("abc").is_err());
}

#[test]
fn test_build_fixed_frame_layout() {
    let f = reset_link(1);
    assert_eq!(f.len(), 5);
    assert_eq!(f[0], 0x10);
    assert_eq!(f[1], 0x40); // PRM=1，功能码 0
    assert_eq!(f[2], 1);
    assert_eq!(f[3], 0x41); // (0x40 + 0x01) mod 256
    assert_eq!(f[4], 0x16);
}

#[test]
fn test_request_class2_control() {
    let f = request_class2(1, true);
    assert_eq!(f[1], 0x7B); // PRM|FCV|FCB|功能码11
    assert_eq!(f[1] & 0x0F, 0x0B);
    let f2 = request_class2(1, false);
    assert_eq!(f2[1] & 0x20, 0); // FCB=0
}

#[test]
fn test_interrogation_frame_layout() {
    let f = interrogation(1, 1, true, 2);
    assert_eq!(f[0], 0x68);
    assert_eq!(f[1], f[2]); // 两个长度字节相等
    assert_eq!(f[3], 0x68);
    assert_eq!(f[4], 0x73); // PRM|FCV|FCB|用户数据
    assert_eq!(f[5], 1);
    assert_eq!(f.len(), 6 + f[1] as usize);
    assert_eq!(*f.last().unwrap(), 0x16);
    // 校验和 = body(C..ASDU) 之和
    let l = f[1] as usize;
    let cs = f[4..4 + l].iter().fold(0u8, |a, &b| a.wrapping_add(b));
    assert_eq!(cs, f[4 + l]);
}

#[test]
fn test_parse_frame_fixed() {
    let f = reset_link(1);
    match parse_frame(&f).unwrap() {
        Ft12Frame::Fixed { control, addr } => {
            assert_eq!(control, 0x40);
            assert_eq!(addr, 1);
        }
        other => panic!("expected fixed, got {other:?}"),
    }
}

#[test]
fn test_parse_frame_variable() {
    let asdu = vec![14u8, 1, 20, 0, 1, 0, 0x64, 0, 0, 0, 0, 0xC0, 0x3F, 0];
    let f = build_variable_frame(0x08, 1, &asdu);
    match parse_frame(&f).unwrap() {
        Ft12Frame::Variable {
            control,
            addr,
            asdu: got,
        } => {
            assert_eq!(control, 0x08);
            assert_eq!(addr, 1);
            assert_eq!(got, asdu);
        }
        other => panic!("expected variable, got {other:?}"),
    }
}

#[test]
fn test_parse_frame_checksum_error() {
    let mut f = reset_link(1);
    f[3] ^= 0xFF; // 破坏校验和
    assert!(matches!(
        parse_frame(&f),
        Err(crate::south::protocol::CollectorError::ChecksumError)
    ));
}

#[test]
fn test_parse_frame_ack_and_unknown() {
    assert_eq!(parse_frame(&[0xE5]).unwrap(), Ft12Frame::Ack);
    assert!(parse_frame(&[0x99]).is_err());
    assert!(parse_frame(&[0x10, 0x40]).is_err()); // 固定帧长度不足
}

#[test]
fn test_extract_single_ack() {
    let mut fb = FrameBuffer::new();
    fb.push(&[0xE5]);
    assert_eq!(extract_iec101_frame(&mut fb, None), Some(vec![0xE5]));
    assert!(fb.is_empty());
}

#[test]
fn test_extract_fixed_with_leading_noise() {
    let mut fb = FrameBuffer::new();
    fb.push(&[0xAA, 0xBB]); // 噪声
    fb.push(&reset_link(1));
    let got = extract_iec101_frame(&mut fb, None).expect("extract");
    assert_eq!(got, reset_link(1));
    assert!(fb.is_empty());
}

#[test]
fn test_extract_variable_truncated_returns_none() {
    let f = interrogation(1, 1, false, 2);
    let mut fb = FrameBuffer::new();
    fb.push(&f[..f.len() - 2]); // 截断
    assert_eq!(extract_iec101_frame(&mut fb, None), None);
}

#[test]
fn test_extract_two_frames_back_to_back() {
    let mut fb = FrameBuffer::new();
    fb.push(&[0xE5]);
    fb.push(&reset_link(1));
    assert_eq!(extract_iec101_frame(&mut fb, None), Some(vec![0xE5]));
    assert_eq!(extract_iec101_frame(&mut fb, None), Some(reset_link(1)));
    assert!(fb.is_empty());
}

// ============================================================
// 内存串口桩 + 端到端测试
// ============================================================

/// 设备桩状态（测试可跨轮次读写，用于模拟"先失败后恢复"）。
#[derive(Default)]
struct StubState {
    /// 复位链路（固定帧功能码 != 11）的回复
    reset_reply: Vec<u8>,
    /// 总召唤（可变帧）的回复
    interrogation_reply: Vec<u8>,
    /// 依次响应二级数据请求；耗尽后回单字符 ACK
    class2_queue: Vec<Vec<u8>>,
    /// 已处理的二级数据请求（功能码 11）次数，用于断言轮询上限
    class2_polls: usize,
    /// 控制命令可变帧的链路层回复；空 = 回单字符 ACK
    command_reply: Vec<u8>,
    /// 依次响应一级数据请求（写命令后的应用层确认）；耗尽后回单字符 ACK
    class1_queue: Vec<Vec<u8>>,
    /// 已处理的一级数据请求（功能码 10）次数
    class1_polls: usize,
    /// 收到的控制命令 ASDU（按帧顺序），用于断言命令报文内容
    command_asdus: Vec<Vec<u8>>,
    /// 已处理的主站请求（总召唤 / 二级数据请求 / 控制命令）控制域字节（按发送顺序），
    /// 用于断言 FCB 逐次翻转
    link_controls: Vec<u8>,
}

fn ack() -> Vec<u8> {
    vec![0xE5]
}

/// 构造测试用可变帧（含校验和），独立于生产构造逻辑。
fn test_var_frame(asdu: &[u8]) -> Vec<u8> {
    test_var_frame_with_link(asdu, 1)
}

/// 构造测试用可变帧，指定链路地址（用于模拟同网段他站报文）。
fn test_var_frame_with_link(asdu: &[u8], link_addr: u8) -> Vec<u8> {
    let l = (2 + asdu.len()) as u8;
    let mut body = vec![0x08u8, link_addr]; // 从站用户数据 + 链路地址
    body.extend_from_slice(asdu);
    let cs = body.iter().fold(0u8, |a, &b| a.wrapping_add(b));
    let mut f = vec![0x68, l, l, 0x68];
    f.extend_from_slice(&body);
    f.push(cs);
    f.push(0x16);
    f
}

/// 构造短浮点测量值 ASDU（类型 14，SQ=0，单对象，COT=20 响应站召唤）。
fn float_asdu(ioa: u32, value: f32) -> Vec<u8> {
    float_asdu_ca(ioa, value, 1)
}

/// 构造短浮点测量值 ASDU，指定公共地址（模拟他站 / 地址不一致）。
fn float_asdu_ca(ioa: u32, value: f32, ca: u16) -> Vec<u8> {
    let mut a = vec![14u8, 0x01, 20, 0x00];
    a.extend_from_slice(&ca.to_le_bytes());
    a.extend_from_slice(&[ioa as u8, (ioa >> 8) as u8, (ioa >> 16) as u8]);
    a.extend_from_slice(&value.to_le_bytes());
    a.push(0x00); // 品质：Good
    a
}

/// 构造归一化测量值 ASDU（类型 9，COT=20）。
fn normalized_asdu(ioa: u32, raw: i16) -> Vec<u8> {
    let mut a = vec![9u8, 0x01, 20, 0x00, 0x01, 0x00];
    a.extend_from_slice(&[ioa as u8, (ioa >> 8) as u8, (ioa >> 16) as u8]);
    a.extend_from_slice(&raw.to_le_bytes());
    a.push(0x00);
    a
}

/// 构造总召唤激活终止 ASDU（类型 100，COT=10）。
fn termination_asdu() -> Vec<u8> {
    vec![100u8, 0x01, 10, 0x00, 0x01, 0x00, 0x14]
}

/// 从缓冲中按 FT1.2 结构取出一个完整请求帧（设备桩侧，独立实现）。
fn try_take_frame(buf: &mut Vec<u8>) -> Option<Vec<u8>> {
    loop {
        let first = *buf.first()?;
        match first {
            0xE5 => {
                buf.drain(..1);
                return Some(vec![0xE5]);
            }
            0x10 => {
                if buf.len() < 5 {
                    return None;
                }
                let f = buf[..5].to_vec();
                buf.drain(..5);
                return Some(f);
            }
            0x68 => {
                if buf.len() < 4 {
                    return None;
                }
                let total = 6 + buf[1] as usize;
                if buf.len() < total {
                    return None;
                }
                let f = buf[..total].to_vec();
                buf.drain(..total);
                return Some(f);
            }
            _ => {
                buf.drain(..1);
            }
        }
    }
}

/// 设备桩任务：按请求帧类型分派，回写手工构造的响应。
async fn run_stub(mut dev: tokio::io::DuplexStream, st: Arc<Mutex<StubState>>) {
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 256];
    loop {
        if let Some(frame) = try_take_frame(&mut buf) {
            let reply: Option<Vec<u8>> = {
                let mut g = st.lock().unwrap();
                match frame.first().copied() {
                    Some(0x68) => {
                        // 用户数据帧（总召唤 / 控制命令）同样消耗一次 FCB 翻转
                        g.link_controls.push(frame[4]);
                        let asdu = frame
                            .get(6..frame.len().saturating_sub(2))
                            .unwrap_or(&[])
                            .to_vec();
                        if asdu.first().copied() == Some(100) {
                            Some(g.interrogation_reply.clone())
                        } else {
                            g.command_asdus.push(asdu);
                            if g.command_reply.is_empty() {
                                Some(ack())
                            } else {
                                Some(g.command_reply.clone())
                            }
                        }
                    }
                    Some(0x10) => {
                        let fc = frame[1] & 0x0F;
                        if fc == 11 {
                            g.class2_polls += 1;
                            g.link_controls.push(frame[1]);
                            Some(if g.class2_queue.is_empty() {
                                ack()
                            } else {
                                g.class2_queue.remove(0)
                            })
                        } else if fc == 10 {
                            g.class1_polls += 1;
                            g.link_controls.push(frame[1]);
                            Some(if g.class1_queue.is_empty() {
                                ack()
                            } else {
                                g.class1_queue.remove(0)
                            })
                        } else {
                            Some(g.reset_reply.clone())
                        }
                    }
                    _ => None,
                }
            };
            if let Some(reply) = reply {
                if dev.write_all(&reply).await.is_err() {
                    break;
                }
                let _ = dev.flush().await;
            }
            continue;
        }
        match dev.read(&mut tmp).await {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
}

/// 启动一条注入内存串口桩的 IEC101 总线，返回总线管理器。
fn spawn_bus(st: Arc<Mutex<StubState>>) -> Arc<BusManager> {
    let (gw, dev) = tokio::io::duplex(4096);
    let serial = SerialHandle::from_stream(gw);
    let cfg = BusConfig {
        port_name: "iec101-test".to_string(),
        protocol: "iec101".to_string(),
        timeout_ms: 300,
        retry_count: Some(0),
        retry_delay_ms: Some(10),
        ..Default::default()
    };
    let bus = Arc::new(BusManager::spawn_with(
        &cfg,
        Some(serial),
        Arc::new(Metrics::new()),
        BusDeps::production(),
    ));
    tokio::spawn(run_stub(dev, st));
    bus
}

fn stub_state() -> Arc<Mutex<StubState>> {
    Arc::new(Mutex::new(StubState {
        reset_reply: ack(),
        interrogation_reply: ack(),
        class2_queue: Vec::new(),
        class2_polls: 0,
        command_reply: Vec::new(),
        class1_queue: Vec::new(),
        class1_polls: 0,
        command_asdus: Vec::new(),
        link_controls: Vec::new(),
    }))
}

fn point(id: &str, ioa: u32) -> PointConfig {
    PointConfig {
        id: id.to_string(),
        bus: "iec101-bus".to_string(),
        protocol: "iec101".to_string(),
        address: ioa.to_string(),
        interval: 1,
        ..Default::default()
    }
}

#[tokio::test]
async fn test_diag_reports_reset_and_interrogation_count() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(100, 1.5)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let msg = c.diag().await;
    assert!(msg.contains("链路复位成功"), "{msg}");
    assert!(msg.contains("总召唤返回 1 个 IOA"), "{msg}");
}

#[tokio::test]
async fn test_diag_reports_no_data_honestly() {
    let st = stub_state();
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let msg = c.diag().await;
    assert!(msg.contains("链路复位成功"), "{msg}");
    assert!(msg.contains("总召唤未返回任何数据"), "{msg}");
}

/// 起一条没有串口句柄的总线：模拟现场「从站掉线 / 串口配错 / 转换器掉电」。
fn dead_bus() -> Arc<BusManager> {
    let cfg = BusConfig {
        port_name: "COM9999".to_string(),
        protocol: "iec101".to_string(),
        timeout_ms: 300,
        retry_count: Some(0),
        retry_delay_ms: Some(0),
        ..Default::default()
    };
    Arc::new(BusManager::spawn_with(
        &cfg,
        None,
        Arc::new(Metrics::new()),
        BusDeps::production(),
    ))
}

/// 不可达端点必须如实报错，不得伪造「链路复位成功 / 总召唤成功」。
#[tokio::test]
async fn test_diag_reports_unreachable_endpoint_instead_of_fake_success() {
    let c = Iec101Collector::new("iec101-diag-dead", dead_bus());
    let msg = c.diag().await;
    assert!(msg.contains("链路复位失败"), "{msg}");
    assert!(msg.contains("总召唤失败"), "{msg}");
    assert!(
        !msg.contains("链路复位成功"),
        "不可达端点不得报复位成功: {msg}"
    );
    assert!(
        !msg.contains("总召唤返回"),
        "不可达端点不得报总召唤成功: {msg}"
    );
}

#[tokio::test]
async fn test_e2e_read_float_via_interrogation() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(100, 1.5)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let dp = c.read(&point("p1", 100)).await.expect("read ok");
    assert!((dp.raw_value - 1.5).abs() < 1e-6, "got {}", dp.raw_value);
    assert_eq!(dp.raw_type, "iec101");
    assert_eq!(dp.quality, Quality::Good);
    assert_eq!(dp.point_id, "p1");
}

/// 新一轮总召唤只返回部分 IOA 时，上一轮缓存中未被上报的 IOA 必须失效，
/// 不能继续以陈旧 Good 值返回。
#[tokio::test]
async fn test_stale_cached_ioa_is_dropped_after_next_interrogation() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(100, 1.5)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);

    let first = c.read(&point("p1", 100)).await.expect("first read ok");
    assert!((first.raw_value - 1.5).abs() < 1e-6);

    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(200, 2.5)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let pts = vec![point("p1", 100), point("p2", 200)];
    let res = c.read_batch(&pts).await;
    assert_eq!(res.len(), 2);
    assert!(
        matches!(res[0], Err(crate::south::protocol::CollectorError::NoReply)),
        "未在本轮总召唤上报的旧 IOA 不得返回缓存值: {:?}",
        res[0]
    );
    let p2 = res[1].as_ref().expect("p2 read ok");
    assert!((p2.raw_value - 2.5).abs() < 1e-6);
}

#[tokio::test]
async fn test_e2e_read_normalized() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue
            .push(test_var_frame(&normalized_asdu(200, 32767)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let dp = c.read(&point("p2", 200)).await.expect("read ok");
    assert!((dp.raw_value - 1.0).abs() < 1e-3, "got {}", dp.raw_value);
}

#[tokio::test]
async fn test_e2e_batch_read_two_points() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(10, 2.5)));
        g.class2_queue.push(test_var_frame(&float_asdu(11, 3.5)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let pts = vec![point("b10", 10), point("b11", 11)];
    let res = c.read_batch(&pts).await;
    assert_eq!(res.len(), 2);
    assert!((res[0].as_ref().unwrap().raw_value - 2.5).abs() < 1e-6);
    assert!((res[1].as_ref().unwrap().raw_value - 3.5).abs() < 1e-6);
}

#[tokio::test]
async fn test_unknown_ioa_returns_no_reply() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(10, 2.5)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c
        .read(&point("missing", 999))
        .await
        .expect_err("should fail");
    assert!(matches!(
        err,
        crate::south::protocol::CollectorError::NoReply
    ));
}

/// 异常注入：设备回一帧校验和损坏的可变帧，采集器应报错且不 panic。
#[tokio::test]
async fn test_corrupt_frame_injection_is_rejected() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        let mut bad = test_var_frame(&float_asdu(100, 1.5));
        let n = bad.len();
        bad[n - 2] ^= 0xFF; // 破坏校验和
        g.class2_queue.push(bad);
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c.read(&point("p1", 100)).await.expect_err("should fail");
    assert!(
        matches!(
            err,
            crate::south::protocol::CollectorError::NoReply
                | crate::south::protocol::CollectorError::ChecksumError
                | crate::south::protocol::CollectorError::IoError(_)
        ),
        "unexpected: {err:?}"
    );
}

/// 恢复场景：首轮无数据（设备未就绪）→ 采集失败；补上数据后再次采集成功。
#[tokio::test]
async fn test_recovers_after_transient_empty_interrogation() {
    let st = stub_state();
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);

    // 首轮：class2_queue 为空，设备只回 ACK → 无数据 → NoReply
    let first = c.read(&point("p1", 100)).await;
    assert!(first.is_err(), "first read should fail");

    // 设备恢复：补上数据帧与终止帧
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(100, 7.25)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let dp = c.read(&point("p1", 100)).await.expect("recovered read ok");
    assert!((dp.raw_value - 7.25).abs() < 1e-6, "got {}", dp.raw_value);
}

#[tokio::test]
async fn test_invalid_ioa_config_error() {
    let st = stub_state();
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);
    let bad = point("bad", 0);
    let mut bad = bad;
    bad.address = "not-a-number".to_string();
    let err = c.read(&bad).await.expect_err("should fail");
    assert!(matches!(
        err,
        crate::south::protocol::CollectorError::InvalidConfig(_)
    ));
}

// 保留：验证多轮读取复用同一链路（总事务数 > 单轮），确保 FCB 翻转与轮询逻辑可用。
#[tokio::test]
async fn test_multiple_reads_share_link() {
    let st = stub_state();
    let counter = Arc::new(AtomicUsize::new(0));
    {
        let mut g = st.lock().unwrap();
        for _ in 0..2 {
            g.class2_queue.push(test_var_frame(&float_asdu(100, 1.0)));
            g.class2_queue.push(test_var_frame(&termination_asdu()));
        }
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);
    for _ in 0..2 {
        let dp = c.read(&point("p1", 100)).await.expect("read ok");
        counter.fetch_add(1, Ordering::SeqCst);
        assert!((dp.raw_value - 1.0).abs() < 1e-6);
    }
    assert_eq!(counter.load(Ordering::SeqCst), 2);
}

// =========================================================================
// P0-3：黄金报文（Golden）
// -------------------------------------------------------------------------
// FT1.2 的字节级基线。这里冻结三个最容易写错、且现场无法自证的字段：
// 1) 固定帧的 CS = (C + A) mod 256（单字符帧 E5 无校验，容易混淆）；
// 2) 可变帧的两个长度字节 L 必须相等，且 L 含 C、A 本身；
// 3) ASDU 公共地址长度 1 / 2 字节两种形态（决策表 #28：现场老站常用 2 字节）。
//
// 刷新方式：$env:GOLDEN_UPDATE='1'; cargo test -p gateway-core --lib golden
// =========================================================================

#[test]
fn golden_iec101_link_control_frames() {
    crate::south::protocol::golden::assert_golden("iec101/reset_link.hex", &reset_link(1));

    let fcb0 = request_class2(1, false);
    crate::south::protocol::golden::assert_golden("iec101/request_class2_fcb0.hex", &fcb0);
    let fcb1 = request_class2(1, true);
    crate::south::protocol::golden::assert_golden("iec101/request_class2_fcb1.hex", &fcb1);

    // FCB 位必须真的翻转，否则从站会判定为重发帧而丢弃
    assert_eq!(fcb1[1] ^ fcb0[1], C_FCB);

    for rel in [
        "iec101/reset_link.hex",
        "iec101/request_class2_fcb0.hex",
        "iec101/request_class2_fcb1.hex",
    ] {
        let loaded = crate::south::protocol::golden::load(rel);
        match parse_frame(&loaded).expect("golden 固定帧必须可解析") {
            Ft12Frame::Fixed { control, addr } => {
                assert_eq!(addr, 1, "{rel}: 链路地址");
                assert_eq!(
                    loaded[1], control,
                    "{rel}: 解析出的控制域必须与线上字节一致"
                );
            }
            other => panic!("{rel}: 期望固定帧，实际 {other:?}"),
        }
    }
}

#[test]
fn golden_iec101_interrogation_addr_len_1() {
    let f = interrogation(1, 1, false, 1);
    crate::south::protocol::golden::assert_golden("iec101/interrogation_addr1.hex", &f);
    let loaded = crate::south::protocol::golden::load("iec101/interrogation_addr1.hex");
    match parse_frame(&loaded).expect("golden 可变帧必须可解析") {
        Ft12Frame::Variable {
            control,
            addr,
            asdu,
        } => {
            assert_eq!(control, f[4]);
            assert_eq!(addr, 1);
            assert_eq!(asdu, f[6..f.len() - 2], "ASDU 必须逐字节一致");
        }
        other => panic!("期望可变帧，实际 {other:?}"),
    }
}

#[test]
fn golden_iec101_interrogation_addr_len_2() {
    let f = interrogation(1, 1, true, 2);
    crate::south::protocol::golden::assert_golden("iec101/interrogation_addr2.hex", &f);
    // 2 字节公共地址比 1 字节形态多 1 字节 ASDU
    let one = interrogation(1, 1, false, 1);
    assert_eq!(
        f.len(),
        one.len() + 1,
        "公共地址 2 字节形态的帧长应比 1 字节形态多 1"
    );
}

/// 请求一级数据（写确认轮询）固定帧逐字节锁定
#[test]
fn golden_iec101_request_class1_fcb1() {
    let f = request_class1(1, true);
    crate::south::protocol::golden::assert_golden("iec101/request_class1_fcb1.hex", &f);
    match parse_frame(&f).expect("class1 固定帧必须可解析") {
        Ft12Frame::Fixed { control, addr } => {
            assert_eq!(addr, 1);
            assert_eq!(control, f[1]);
        }
        other => panic!("期望固定帧，实际 {other:?}"),
    }
}

/// 从站可变帧响应（单点遥信 M_SP_NA_1）逐字节锁定并验证 ASDU 解码
#[test]
fn golden_iec101_variable_response_single_point() {
    // ASDU: type=1(M_SP_NA_1), VSQ=1, COT=0x14(总召唤), CA=1, IOA=100, SIQ=1(ON)
    let asdu = vec![0x01, 0x01, 0x14, 0x00, 0x01, 0x64, 0x00, 0x00, 0x01];
    let f = build_variable_frame(0x08, 1, &asdu);
    crate::south::protocol::golden::assert_golden("iec101/variable_response_single_point.hex", &f);

    let loaded = crate::south::protocol::golden::load("iec101/variable_response_single_point.hex");
    match parse_frame(&loaded).expect("golden 可变帧必须可解析") {
        Ft12Frame::Variable {
            control,
            addr,
            asdu,
        } => {
            assert_eq!(control, 0x08);
            assert_eq!(addr, 1);
            assert_eq!(asdu, f[6..f.len() - 2], "ASDU 必须逐字节一致");
            let mut map = IoaDataMap::new();
            let decoded = parse_asdu_checked(&asdu, &mut map, 1);
            assert!(
                matches!(decoded, AsduDecode::Decoded),
                "ASDU 应可解码: {decoded:?}"
            );
            let (v, q, _, _) = map.get(&100).expect("IOA 100 必须解码出值");
            assert_eq!(*v, 1.0);
            assert_eq!(*q, Quality::Good);
        }
        other => panic!("期望可变帧，实际 {other:?}"),
    }
}

// ============================================================
// 畸形帧负例：FT1.2 截断 / 长度字节撒谎 / 校验和错误
// ============================================================

#[test]
fn malformed_iec101_variable_frame_is_rejected_without_panic() {
    let asdu = [0x64u8, 0x01, 0x06, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x14];
    let full = build_variable_frame(0x08, 1, &asdu);
    assert!(parse_frame(&full).is_ok(), "构造的合法变长帧应可解析");

    // 任意严格前缀都不得 panic（长度/起止符/校验任一不满足即报错）
    for cut in 0..full.len() {
        assert!(
            parse_frame(&full[..cut]).is_err(),
            "截断到 {cut} 字节应被拒绝"
        );
    }

    // 长度字段整体放大 1：与实际长度不一致
    let mut lying = full.clone();
    let l = lying[1].wrapping_add(1);
    lying[1] = l;
    lying[2] = l;
    assert!(parse_frame(&lying).is_err());

    // 两个长度字节互相矛盾
    let mut mismatch = full.clone();
    mismatch[2] = mismatch[1].wrapping_add(1);
    assert!(parse_frame(&mismatch).is_err());

    // 校验和破坏
    let mut bad_cs = full.clone();
    let l = bad_cs[1] as usize;
    bad_cs[4 + l] ^= 0xFF;
    assert!(matches!(
        parse_frame(&bad_cs),
        Err(crate::south::protocol::CollectorError::ChecksumError)
    ));

    // 尾标破坏
    let mut bad_end = full.clone();
    *bad_end.last_mut().unwrap() = 0x00;
    assert!(parse_frame(&bad_end).is_err());

    // 第二个起始符破坏
    let mut bad_start = full.clone();
    bad_start[3] = 0x10;
    assert!(parse_frame(&bad_start).is_err());
}

#[test]
fn malformed_iec101_fixed_and_ack_frames_are_rejected() {
    // 单字符确认帧必须恰好 1 字节
    assert!(parse_frame(&[0xE5, 0x00]).is_err());

    let full = reset_link(1);
    // 任意截断
    for cut in 0..full.len() {
        assert!(
            parse_frame(&full[..cut]).is_err(),
            "定长帧截断到 {cut} 字节应被拒绝"
        );
    }
    // 尾标破坏
    let mut bad_end = full.clone();
    *bad_end.last_mut().unwrap() = 0x00;
    assert!(parse_frame(&bad_end).is_err());
    // 校验和破坏
    let mut bad_cs = full;
    bad_cs[3] ^= 0xFF;
    assert!(matches!(
        parse_frame(&bad_cs),
        Err(crate::south::protocol::CollectorError::ChecksumError)
    ));
    // 未知起始字节
    assert!(parse_frame(&[0xFF, 0x00, 0x00, 0x00, 0x16]).is_err());
}

// ============================================================
// IEC-R4 / IEC-R5：变长帧长度边界与轮询上限
// ============================================================

/// IEC-R4：变长帧两个 L 字节必须一致且 `L>=2`；ASDU 长度上限 253。
#[test]
fn variable_frame_rejects_l_lt_2_and_asdu_over_253() {
    // 两个 L 字节一致但 L<2：L 至少需容纳 C、A 两字节，属结构非法。
    for l in [0u8, 1u8] {
        let l = l as usize;
        let body = vec![0x08u8; l]; // C + A 占位
        let mut f = vec![0x68u8, l as u8, l as u8, 0x68];
        f.extend_from_slice(&body);
        let cs = body.iter().fold(0u8, |a, &b| a.wrapping_add(b));
        f.push(cs);
        f.push(0x16);
        assert_eq!(f.len(), 6 + l, "构造帧总长应为 6+L");
        match parse_frame(&f) {
            Err(crate::south::protocol::CollectorError::InvalidFrame(_)) => {}
            other => panic!("L={l} 的变长帧应被 InvalidFrame 拒绝，实际 {other:?}"),
        }
    }

    // ASDU 长度 254 > 253：构造端必须拒绝（返回空帧，供发送端判定失败）。
    let over = build_variable_frame(0x08, 1, &vec![0u8; 254]);
    assert!(over.is_empty(), "ASDU 长度 254 超过上限 253，应拒绝构造");

    // ASDU 长度恰好 253：上限内，必须可构造且可解析。
    let edge = build_variable_frame(0x08, 1, &vec![0u8; 253]);
    assert_eq!(edge.len(), 6 + 255, "ASDU 253 字节对应 L=255");
    assert!(parse_frame(&edge).is_ok(), "ASDU 长度 253 是合法上限");
}

/// IEC-R5：总召唤后轮询二级数据必须在 `MAX_POLLS=8` 轮后停止，不得多问。
#[tokio::test]
async fn interrogation_polling_stops_at_max_polls() {
    let st = stub_state();
    // 总召唤回 ACK、二级数据队列始终为空：设备每轮只回 ACK。
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c.read(&point("p1", 100)).await.expect_err("无数据应报错");
    assert!(
        matches!(err, crate::south::protocol::CollectorError::NoReply),
        "unexpected: {err:?}"
    );

    let polls = st.lock().unwrap().class2_polls;
    assert_eq!(
        polls, 8,
        "MAX_POLLS=8：应恰好轮询 8 次后停止，实际 {polls} 次"
    );
}

/// IEC-R10：主站请求的 FCB 必须逐次翻转。
///
/// `golden_iec101_link_control_frames` 只做静态两帧对比；本用例走真实运行时连续
/// 三轮轮询，从设备桩侧抓取**实际发出**的主站请求控制域（总召唤 + 二级数据请求）。
/// 两个请求方向共享同一个 FCB，故必须按发送顺序整体校验；非平衡模式下从站应答
/// （单字符 ACK / 可变帧）不回显 FCB，因此不校验应答方向。
#[tokio::test]
async fn request_fcb_toggles_across_consecutive_polls() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        // 每轮：1 个数据帧 + 1 个激活终止帧，保证每轮至少发出两次二级数据请求
        for _ in 0..3 {
            g.class2_queue.push(test_var_frame(&float_asdu(100, 1.0)));
            g.class2_queue.push(test_var_frame(&termination_asdu()));
        }
    }
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);

    for round in 0..3 {
        let dp = c
            .read(&point("p1", 100))
            .await
            .unwrap_or_else(|e| panic!("第 {} 轮读取失败: {e}", round + 1));
        assert!(
            (dp.raw_value - 1.0).abs() < 1e-6,
            "第 {} 轮值错误",
            round + 1
        );
    }

    let controls = st.lock().unwrap().link_controls.clone();
    assert!(
        controls.len() >= 4,
        "三轮轮询应捕获 ≥4 个主站请求，实际 {} 个",
        controls.len()
    );
    for (i, control) in controls.iter().enumerate() {
        assert_eq!(
            control & (C_PRM | C_FCV),
            C_PRM | C_FCV,
            "第 {i} 个主站请求必须是 PRM=1/FCV=1 的用户数据类请求（守护 IEC-R10 的校验前提），实际 0x{control:02X}"
        );
    }
    for (i, pair) in controls.windows(2).enumerate() {
        // 总召唤与二级数据请求的功能码不同，故只比较 FCB 位本身是否翻转
        assert_ne!(
            pair[0] & C_FCB,
            pair[1] & C_FCB,
            "第 {i}→{} 个相邻主站请求的 FCB 位必须翻转（守护 IEC-R10），实际控制域 0x{:02X} → 0x{:02X}",
            i + 1,
            pair[0],
            pair[1]
        );
    }
    assert!(
        controls.iter().any(|c| c & 0x0F == FUNC_REQUEST_CLASS2),
        "翻转序列必须包含二级数据请求，否则未覆盖实际轮询路径"
    );
}

// ============================================================
// ROI-22（IEC-R6 / IEC-R7 / IEC-E2）
// 应答归属校验：链路地址 / 公共地址不符的帧不得填进本站缓存；
// 解码失败必须如实报 InvalidFrame，不能吞成 NoReply。
// ============================================================

#[test]
fn asdu_common_addr_handles_one_and_two_byte_ca() {
    use crate::south::protocol::common::asdu::asdu_common_addr;
    // 1 字节 CA：type, vsq, cot(2), ca
    assert_eq!(asdu_common_addr(&[14, 1, 20, 0, 7], 1), Some(7));
    // 2 字节 CA：低字节在前
    assert_eq!(
        asdu_common_addr(&[14, 1, 20, 0, 0x02, 0x01], 2),
        Some(0x0102)
    );
    // 头部不足 → None（调用方必须视为解码失败）
    assert_eq!(asdu_common_addr(&[14, 1, 20, 0, 0x02], 2), None);
}

/// 同网段他站（链路地址 != 1）的数据不得被当成本站值。
#[tokio::test]
async fn foreign_link_addr_frame_is_never_cached() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue
            .push(test_var_frame_with_link(&float_asdu(100, 99.0), 2));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c
        .read(&point("p1", 100))
        .await
        .expect_err("他站数据不得被采信");
    assert!(
        matches!(err, crate::south::protocol::CollectorError::NoReply),
        "unexpected: {err:?}"
    );
}

/// 链路地址相同但公共地址不同的帧（他站广播/串扰）同样不得采信。
#[tokio::test]
async fn foreign_common_addr_frame_is_never_cached() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue
            .push(test_var_frame(&float_asdu_ca(100, 88.0, 2)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c
        .read(&point("p1", 100))
        .await
        .expect_err("公共地址不符的数据不得被采信");
    assert!(
        matches!(err, crate::south::protocol::CollectorError::NoReply),
        "unexpected: {err:?}"
    );
}

/// 他站帧只是噪声，不能覆盖本站已经解析出的值。
#[tokio::test]
async fn foreign_frame_does_not_overwrite_own_value() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(100, 1.5)));
        g.class2_queue
            .push(test_var_frame_with_link(&float_asdu(100, 99.0), 2));
        g.class2_queue
            .push(test_var_frame(&float_asdu_ca(100, 88.0, 2)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let dp = c.read(&point("p1", 100)).await.expect("read ok");
    assert!(
        (dp.raw_value - 1.5).abs() < 1e-6,
        "本站值被他站帧覆盖: {}",
        dp.raw_value
    );
}

/// 总召唤应答里的他站帧同样要丢弃。
#[tokio::test]
async fn foreign_frame_in_interrogation_reply_is_ignored() {
    let st = stub_state();
    st.lock().unwrap().interrogation_reply = test_var_frame_with_link(&float_asdu(100, 77.0), 2);
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c
        .read(&point("p1", 100))
        .await
        .expect_err("总召唤应答中的他站帧不得采信");
    assert!(
        matches!(err, crate::south::protocol::CollectorError::NoReply),
        "unexpected: {err:?}"
    );
}

/// 收到本站帧但类型未实现：必须报 Unsupported（可辨识的能力不支持），不能是 NoReply。
#[tokio::test]
async fn unsupported_measurement_asdu_reports_unsupported() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        // 类型 3 = 双点信息（本采集器未实现）
        let mut asdu = vec![3u8, 0x01, 20, 0x00, 0x01, 0x00];
        asdu.extend_from_slice(&[100, 0, 0, 0x00]);
        g.class2_queue.push(test_var_frame(&asdu));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c.read(&point("p1", 100)).await.expect_err("应报不支持");
    match err {
        crate::south::protocol::CollectorError::Unsupported(msg) => {
            assert!(msg.contains("类型 3"), "原因需可辨识: {msg}");
        }
        other => panic!("期望 Unsupported，实际 {other:?}"),
    }
}

/// 从站否定确认（COT 44~47）：应报 DeviceRejected，而不是 NoReply。
#[tokio::test]
async fn negative_confirmation_reports_device_rejected() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        // 类型 100，COT=45（未知传送原因），CA=1
        g.class2_queue
            .push(test_var_frame(&[100u8, 0x01, 45, 0x00, 0x01, 0x00]));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c.read(&point("p1", 100)).await.expect_err("应报设备拒绝");
    match err {
        crate::south::protocol::CollectorError::DeviceRejected(msg) => {
            assert!(msg.contains("COT=45"), "原因需可辨识: {msg}");
        }
        other => panic!("期望 DeviceRejected，实际 {other:?}"),
    }
}

/// 本站帧但信息体被截断：同样报 InvalidFrame。
#[tokio::test]
async fn truncated_measurement_asdu_reports_invalid_frame() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        let mut asdu = float_asdu(100, 1.5);
        asdu.truncate(9); // 头部 6 + IOA 3，缺少 4 字节值与品质
        g.class2_queue.push(test_var_frame(&asdu));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c.read(&point("p1", 100)).await.expect_err("应报解码失败");
    match err {
        crate::south::protocol::CollectorError::InvalidFrame(msg) => {
            assert!(msg.contains("截断"), "原因需可辨识: {msg}");
        }
        other => panic!("期望 InvalidFrame，实际 {other:?}"),
    }
}

// ============================================================
// P1-5：IEC 101 写入（控制方向命令下发 + 应用层确认）
// ============================================================

/// 构造从站对控制命令的确认 ASDU（2 字节公共地址）：
/// 类型(1) + VSQ(1) + COT+OA(2) + CA(2) + IOA(3) + 命令值(1)。
fn command_confirm_asdu(type_id: u8, ioa: u32, cot: u8, ca: u16) -> Vec<u8> {
    let mut a = vec![type_id, 0x01, cot, 0x00];
    a.extend_from_slice(&ca.to_le_bytes());
    a.extend_from_slice(&[ioa as u8, (ioa >> 8) as u8, (ioa >> 16) as u8]);
    a.push(0x81);
    a
}

/// 单点命令（功能码未指定 → 45）：下发后经一级数据轮询取到肯定确认 → Ok，
/// 且抓到的命令 ASDU 必须是 COT=激活、目标 IOA、执行位|合。
#[tokio::test]
async fn test_e2e_write_single_command_confirmed() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class1_queue
            .push(test_var_frame(&command_confirm_asdu(45, 100, 7, 1)));
    }
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);
    let p = point("w1", 100);

    c.write(&p, 1.0).await.expect("单点命令应成功");
    let g = st.lock().unwrap();
    assert_eq!(g.class1_polls, 1, "命令下发后应轮询一级数据一次");
    let cmd = g.command_asdus.first().expect("必须实际下发命令帧");
    assert_eq!(cmd[0], 45, "未指定功能码 → 单点命令 C_SC_NA_1");
    assert_eq!(cmd[2], 6, "COT 必须为激活(6)");
    assert_eq!(&cmd[6..9], &[100, 0, 0], "IOA 必须为点位地址 100");
    assert_eq!(cmd[9], 0x81, "非 0 → 执行位|合");
}

/// 双点命令（功能码 46）且 value=0 → 分闸对象字节 0x81；确认 COT=10 也视为成功。
#[tokio::test]
async fn test_e2e_write_double_command_confirmed_by_termination() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class1_queue
            .push(test_var_frame(&command_confirm_asdu(46, 300, 10, 1)));
    }
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);
    let mut p = point("w2", 300);
    p.function_code = Some(46);

    c.write(&p, 0.0).await.expect("双点命令应成功");
    let g = st.lock().unwrap();
    let cmd = g.command_asdus.first().expect("必须实际下发命令帧");
    assert_eq!(cmd[0], 46, "功能码 46 → 双点命令 C_DC_NA_1");
    assert_eq!(&cmd[6..9], &[44, 1, 0], "IOA=300 三字节小端");
    assert_eq!(cmd[9], 0x81, "0 → 执行位|分");
}

/// 否定确认（未知 IOA / 未知类型等）必须映射为明确失败，不能静默当成功。
#[tokio::test]
async fn test_e2e_write_negative_confirmation_rejected() {
    // COT=45 未知传送原因 → DeviceRejected
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class1_queue
            .push(test_var_frame(&command_confirm_asdu(45, 100, 45, 1)));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);
    let err = c.write(&point("w", 100), 1.0).await.expect_err("应报拒绝");
    match err {
        crate::south::protocol::CollectorError::DeviceRejected(msg) => {
            assert!(
                msg.contains("unknown cause of transmission"),
                "原因需可辨识: {msg}"
            );
        }
        other => panic!("期望 DeviceRejected，实际 {other:?}"),
    }

    // COT=44 未知类型 → Unsupported（能力不支持，明确失败）
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class1_queue
            .push(test_var_frame(&command_confirm_asdu(45, 100, 44, 1)));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);
    let err = c
        .write(&point("w", 100), 1.0)
        .await
        .expect_err("应报不支持");
    assert!(
        matches!(err, crate::south::protocol::CollectorError::Unsupported(_)),
        "期望 Unsupported，实际 {err:?}"
    );

    // 否定激活确认（COT=7 | P/N 0x40 = 0x47）→ DeviceRejected，不得当成肯定确认
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class1_queue
            .push(test_var_frame(&command_confirm_asdu(45, 100, 7 | 0x40, 1)));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);
    let err = c
        .write(&point("w", 100), 1.0)
        .await
        .expect_err("否定激活确认应失败");
    assert!(
        matches!(
            err,
            crate::south::protocol::CollectorError::DeviceRejected(_)
        ),
        "期望 DeviceRejected，实际 {err:?}"
    );

    // 命令类型不匹配（点位于 45 单点命令，从站回 46 双点确认）→ 不能匹配成功
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class1_queue
            .push(test_var_frame(&command_confirm_asdu(46, 100, 7, 1)));
    }
    let bus = spawn_bus(st);
    let c = Iec101Collector::new("iec101-bus", bus);
    let err = c
        .write(&point("w", 100), 1.0)
        .await
        .expect_err("不同类型确认不得匹配");
    assert!(
        matches!(
            err,
            crate::south::protocol::CollectorError::WriteUncertain(_)
        ),
        "类型不匹配应继续等待至 WriteUncertain，实际 {err:?}"
    );
}

/// 命令帧已下发但轮询耗尽仍无确认 → 结果未知（WriteUncertain），禁止自动重发。
#[tokio::test]
async fn test_e2e_write_no_confirmation_is_uncertain() {
    let st = stub_state();
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c
        .write(&point("w", 100), 1.0)
        .await
        .expect_err("无确认必须报错");
    assert!(
        matches!(
            err,
            crate::south::protocol::CollectorError::WriteUncertain(_)
        ),
        "无确认必须映射为写结果未知，实际 {err:?}"
    );
    let g = st.lock().unwrap();
    assert_eq!(g.command_asdus.len(), 1, "写帧不得自动重发（只发一次）");
    assert_eq!(
        g.class1_polls,
        super::MAX_WRITE_POLLS - 1,
        "一级数据轮询次数应受限"
    );
}

/// 链路事务互斥：写命令必须等待在途的总召唤/诊断事务（共用 FCB 与串行链路），
/// 不得交错下发帧。
#[tokio::test]
async fn test_write_waits_for_in_flight_link_transaction() {
    let st = stub_state();
    let bus = spawn_bus(st);
    let c = std::sync::Arc::new(Iec101Collector::new("iec101-bus", bus));
    // 模拟在途总召唤/诊断事务持有链路锁
    let guard = c.op_lock.lock().await;
    let c2 = c.clone();
    let task = tokio::spawn(async move { c2.write(&point("w", 100), 1.0).await });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert!(
        !task.is_finished(),
        "写命令在链路锁被占用时必须等待，不能交错下发"
    );
    drop(guard);
    // 锁释放后写命令开始执行（桩无确认 → 结果未知），必须能够结束
    let res = tokio::time::timeout(std::time::Duration::from_secs(2), task)
        .await
        .expect("释放链路锁后写命令必须继续执行")
        .expect("join");
    assert!(matches!(
        res,
        Err(crate::south::protocol::CollectorError::WriteUncertain(_))
    ));
}

/// 非法配置/非法值必须在组帧下发前拒绝（无任何写帧上线）。
#[tokio::test]
async fn test_write_invalid_value_and_ioa_rejected_before_send() {
    let st = stub_state();
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);

    let err = c
        .write(&point("w", 100), f64::NAN)
        .await
        .expect_err("NaN 必须拒绝");
    assert!(matches!(
        err,
        crate::south::protocol::CollectorError::InvalidConfig(_)
    ));

    let mut big = point("big", 100);
    big.address = (0x0100_0000u32).to_string();
    let err = c.write(&big, 1.0).await.expect_err("超 24 位 IOA 必须拒绝");
    assert!(matches!(
        err,
        crate::south::protocol::CollectorError::InvalidConfig(_)
    ));

    assert!(
        st.lock().unwrap().command_asdus.is_empty(),
        "非法请求不得下发任何写帧"
    );
}

// ============================================================
// 仿真从站端到端：同一内存串口桩上读（总召唤）+ 写（控制命令）全链路
// ============================================================

/// 同一总线连续执行批量读与单点控制写：读回测量值，写入获一级数据肯定确认。
#[tokio::test]
async fn simulated_slave_read_and_write_end_to_end() {
    let st = stub_state();
    {
        let mut g = st.lock().unwrap();
        g.class2_queue.push(test_var_frame(&float_asdu(100, 12.5)));
        g.class2_queue.push(test_var_frame(&float_asdu(101, -3.25)));
        g.class2_queue.push(test_var_frame(&termination_asdu()));
        g.class1_queue
            .push(test_var_frame(&command_confirm_asdu(45, 100, 7, 1)));
    }
    let bus = spawn_bus(st.clone());
    let c = Iec101Collector::new("iec101-bus", bus);

    // 1) 批量读两个 IOA
    let pts = vec![point("m100", 100), point("m101", 101)];
    let rs = c.read_batch(&pts).await;
    assert_eq!(rs.len(), 2);
    assert!(
        (rs[0].as_ref().expect("IOA 100").raw_value - 12.5).abs() < 1e-6,
        "IOA 100 读值错误"
    );
    assert!(
        (rs[1].as_ref().expect("IOA 101").raw_value + 3.25).abs() < 1e-6,
        "IOA 101 读值错误"
    );

    // 2) 单点控制命令写入 → 一级数据轮询取回肯定确认
    c.write(&point("cmd100", 100), 1.0)
        .await
        .expect("控制命令应获肯定确认");

    let g = st.lock().unwrap();
    assert_eq!(g.class1_polls, 1, "写后应轮询一级数据一次");
    assert!(!g.command_asdus.is_empty(), "必须实际下发控制命令帧");
    let cmd = &g.command_asdus[0];
    assert_eq!(cmd[0], 45, "未指定功能码 → 单点命令");
    assert_eq!(cmd[2], 6, "命令 COT 必须为激活(6)");
    assert_eq!(&cmd[6..9], &[100, 0, 0], "IOA 必须为 100");
    assert_eq!(cmd[9], 0x81, "非 0 → 执行位|合");
}
