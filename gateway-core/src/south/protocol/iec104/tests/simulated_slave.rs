//! IEC 104 仿真从站端到端：单条 TCP 连接上完成 STARTDT 握手、对时确认、
//! 总召唤（两个短浮点 IOA + 激活终止）与控制命令肯定确认，真实走
//! `Iec104Collector` 生产路径验证 read / read_batch / write 全链路。
//!
//! 从站为独立手写实现（按控制域与 ASDU 类型分派、手工构造响应帧），
//! 不复用生产构造逻辑，作为交叉验证 oracle。
use super::*;

use crate::config::PointConfig;
use crate::engine::model::Quality;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

/// 从站侧观测记录：连接数、总召唤次数、收到的控制命令 ASDU。
#[derive(Default)]
struct SlaveLog {
    connections: usize,
    interrogations: usize,
    commands: Vec<Vec<u8>>,
}

/// 构造短浮点测量值 ASDU（类型 14，单对象，COT=20 响应总召唤，CA=1）。
fn float_measure_asdu(ioa: u32, value: f32) -> Vec<u8> {
    let mut a = vec![14u8, 0x01, 20, 0x00, 0x01, 0x00];
    a.extend_from_slice(&[ioa as u8, (ioa >> 8) as u8, (ioa >> 16) as u8]);
    a.extend_from_slice(&value.to_le_bytes());
    a.push(0x00); // 品质：Good
    a
}

/// 启动仿真 IEC104 从站，返回（地址, 观测记录）。
///
/// 同一连接内循环处理主站请求：
/// - STARTDT act → STARTDT con
/// - TESTFR act → TESTFR con
/// - I 帧对时（103）→ 回一帧 I 帧确认
/// - I 帧总召唤（100）→ 回 2 个测量值 IOA（100=42.5、101=-7.25）+ 激活终止
/// - I 帧控制命令（45/46/50）→ 回肯定激活确认（COT=7）
async fn spawn_iec104_simulated_slave() -> (String, Arc<Mutex<SlaveLog>>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定仿真从站端口");
    let addr = listener.local_addr().expect("取本地端口").to_string();
    let log = Arc::new(Mutex::new(SlaveLog::default()));
    let log_srv = log.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            log_srv.lock().unwrap().connections += 1;
            let log = log_srv.clone();
            tokio::spawn(async move {
                let mut ns: u16 = 0;
                let mut nr: u16 = 0;
                loop {
                    let Ok(frame) = read_frame(&mut stream).await else {
                        return;
                    };
                    if frame.len() < 4 {
                        return;
                    }
                    let cf = [frame[0], frame[1], frame[2], frame[3]];
                    // U 帧：STARTDT act / TESTFR act
                    if cf[0] == 0x07 {
                        if stream
                            .write_all(&build_uframe([0x0B, 0x00, 0x00, 0x00]))
                            .await
                            .is_err()
                        {
                            return;
                        }
                        continue;
                    }
                    if cf[0] == 0x43 {
                        let _ = stream
                            .write_all(&build_uframe([0x83, 0x00, 0x00, 0x00]))
                            .await;
                        continue;
                    }
                    // S 帧：仅更新对端接收序号，不回包
                    if cf[0] & 0x01 != 0 {
                        nr = ((cf[2] >> 1) as u16) | ((cf[3] as u16) << 7);
                        continue;
                    }
                    // I 帧：主站发来的业务请求
                    let asdu = &frame[4..];
                    nr = nr.wrapping_add(1);
                    let type_id = asdu.first().copied().unwrap_or(0);
                    match type_id {
                        // 对时确认：回任意一帧 I 帧即可（best-effort 路径只等一帧）
                        103 => {
                            let ack = [0x67u8, 0x01, 0x07, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00];
                            let f = build_iframe(ns, nr, &ack).expect("对时确认 I 帧");
                            ns = ns.wrapping_add(1);
                            if stream.write_all(&f).await.is_err() {
                                return;
                            }
                        }
                        // 总召唤：两帧测量值 + 激活终止
                        100 => {
                            log.lock().unwrap().interrogations += 1;
                            for asdu in [
                                float_measure_asdu(100, 42.5),
                                float_measure_asdu(101, -7.25),
                            ] {
                                let f = build_iframe(ns, nr, &asdu).expect("测量值 I 帧");
                                ns = ns.wrapping_add(1);
                                if stream.write_all(&f).await.is_err() {
                                    return;
                                }
                            }
                            // 总召唤激活终止：type=100, COT=10, CA=1, IOA=0, QOI=20
                            let term =
                                [100u8, 0x01, 0x0A, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x14];
                            let f = build_iframe(ns, nr, &term).expect("终止 I 帧");
                            ns = ns.wrapping_add(1);
                            if stream.write_all(&f).await.is_err() {
                                return;
                            }
                        }
                        // 控制命令：回肯定激活确认（COT=7），并记录收到的命令 ASDU
                        45 | 46 | 50 => {
                            log.lock().unwrap().commands.push(asdu.to_vec());
                            let mut confirm = asdu.to_vec();
                            if confirm.len() >= 10 {
                                confirm[2] = 7; // 激活确认
                                confirm[3] = 0; // 源发地址
                            }
                            let f = build_iframe(ns, nr, &confirm).expect("命令确认 I 帧");
                            ns = ns.wrapping_add(1);
                            if stream.write_all(&f).await.is_err() {
                                return;
                            }
                        }
                        _ => {}
                    }
                }
            });
        }
    });
    (addr, log)
}

fn measure_point(id: &str, ioa: u32) -> PointConfig {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "bus": "bus_iec104_sim",
        "protocol": "iec104",
        "address": ioa.to_string(),
        "interval": 1,
    }))
    .expect("point config")
}

fn control_point(id: &str, ioa: u32) -> PointConfig {
    serde_json::from_value(serde_json::json!({
        "id": id,
        "bus": "bus_iec104_sim",
        "protocol": "iec104",
        "address": ioa.to_string(),
        "function_code": 45,
        "interval": 1,
    }))
    .expect("point config")
}

/// 仿真从站端到端：单点读 → 批量读 → 控制写，全程复用同一条 TCP 连接。
#[tokio::test]
async fn iec104_simulated_slave_read_and_write_end_to_end() {
    let (addr, log) = spawn_iec104_simulated_slave().await;
    let collector = Iec104Collector::new(
        addr,
        "bus_iec104_sim".to_string(),
        Duration::from_millis(800),
        2,
    );

    let p100 = measure_point("p100", 100);
    let p101 = measure_point("p101", 101);

    // 1) 单点读：惰性建链（STARTDT + 对时）+ 总召唤，取回 42.5
    let dp = collector.read(&p100).await.expect("单点读应成功");
    assert_eq!(dp.point_id, "p100");
    assert_eq!(dp.raw_type, "iec104");
    assert_eq!(dp.quality, Quality::Good);
    assert!(
        (dp.raw_value - 42.5).abs() < 1e-6,
        "IOA 100 应读回 42.5，实际 {}",
        dp.raw_value
    );

    // 2) 批量读：一次总召唤同时覆盖两个 IOA，按入参顺序回填
    let results = collector.read_batch(&[p100.clone(), p101.clone()]).await;
    assert_eq!(results.len(), 2);
    let a = results[0].as_ref().expect("IOA 100 批量读应成功");
    let b = results[1].as_ref().expect("IOA 101 批量读应成功");
    assert!(
        (a.raw_value - 42.5).abs() < 1e-6,
        "IOA 100 批量读值错误: {}",
        a.raw_value
    );
    assert!(
        (b.raw_value + 7.25).abs() < 1e-6,
        "IOA 101 批量读值错误: {}",
        b.raw_value
    );

    // 3) 控制写：从站回肯定激活确认 → 写成功，且抓到的命令 ASDU 逐字段正确
    let cmd = control_point("cmd100", 100);
    collector
        .write(&cmd, 1.0)
        .await
        .expect("控制命令应获肯定确认");

    let g = log.lock().unwrap();
    assert_eq!(g.connections, 1, "读、批量读与写必须复用同一条 TCP 连接");
    assert_eq!(g.interrogations, 2, "单点读与批量读各触发一次总召唤");
    assert_eq!(g.commands.len(), 1, "从站应收到一条控制命令");
    let sent = &g.commands[0];
    assert_eq!(sent[0], 45, "未指定功能码 → 单点命令 C_SC_NA_1");
    assert_eq!(sent[2], 6, "命令 COT 必须为激活(6)");
    assert_eq!(&sent[4..6], &[1, 0], "公共地址 CA=1");
    assert_eq!(&sent[6..9], &[100, 0, 0], "IOA 必须为点位地址 100");
    assert_eq!(sent[9], 0x81, "非 0 → 执行位|合");
}
