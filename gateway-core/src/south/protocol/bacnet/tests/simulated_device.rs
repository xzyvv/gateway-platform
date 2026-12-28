//! 带状态的 BACnet/IP 仿真设备端到端：同一 UDP 从站同时处理
//! ReadProperty / ReadPropertyMultiple / WriteProperty，写入后读回反映新值。
//!
//! 从站为独立手写实现（BVLC/NPDU/APDU 手工拼装），不复用生产构造逻辑。
use super::*;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

type DeviceMemory = Arc<Mutex<HashMap<u32, f32>>>;

fn oid_of(obj_type: u16, instance: u32) -> u32 {
    ((obj_type as u32) << 22) | (instance & 0x3FFFFF)
}

/// 包一层 BVLC + NPDU（独立手写，等价于生产 wrap_bvlc_npdu 的线格式）
fn wrap_apdu(apdu: &[u8]) -> Vec<u8> {
    let total = 4 + 2 + apdu.len();
    let mut pkt = vec![0x81u8, 0x0a];
    pkt.extend_from_slice(&(total as u16).to_be_bytes());
    pkt.extend_from_slice(&[0x01, 0x00]);
    pkt.extend_from_slice(apdu);
    pkt
}

/// 构造 ReadProperty ComplexACK（指定对象 ID 与当前值）
fn build_read_property_ack_oid(invoke_id: u8, oid: u32, value: f32) -> Vec<u8> {
    let mut apdu = vec![0x30, invoke_id, SERVICE_READ_PROPERTY, 0x0C];
    apdu.extend_from_slice(&oid.to_be_bytes());
    apdu.extend_from_slice(&[0x19, 0x55, 0x3E, (TAG_REAL << 4) | 4]);
    apdu.extend_from_slice(&value.to_be_bytes());
    apdu.push(0x3F);
    wrap_apdu(&apdu)
}

/// 构造 RPM-ACK（按请求对象列表逐个回当前值）
fn build_rpm_ack_oids(invoke_id: u8, entries: &[(u32, f32)]) -> Vec<u8> {
    let mut apdu = vec![0x30, invoke_id, SERVICE_READ_PROPERTY_MULTIPLE];
    for (oid, value) in entries {
        apdu.push(0x0C);
        apdu.extend_from_slice(&oid.to_be_bytes());
        apdu.push(0x1E);
        apdu.extend_from_slice(&[0x29, 0x55]);
        apdu.push(0x4E);
        apdu.push(0x44); // REAL, len 4
        apdu.extend_from_slice(&value.to_be_bytes());
        apdu.push(0x4F);
        apdu.push(0x1F);
    }
    wrap_apdu(&apdu)
}

/// 启动仿真 BACnet/IP 设备，返回（地址, 内存状态）。
async fn spawn_simulated_bacnet_device(initial: &[(u16, u32, f32)]) -> (String, DeviceMemory) {
    let sock = UdpSocket::bind("127.0.0.1:0").await.expect("绑定仿真设备");
    let addr = sock.local_addr().expect("取本地端口").to_string();
    let memory: DeviceMemory = Arc::new(Mutex::new(
        initial
            .iter()
            .map(|&(ot, inst, v)| (oid_of(ot, inst), v))
            .collect(),
    ));
    let mem_srv = memory.clone();
    tokio::spawn(async move {
        let mut buf = [0u8; 1500];
        loop {
            let Ok((n, from)) = sock.recv_from(&mut buf).await else {
                break;
            };
            if n < 10 {
                continue;
            }
            let Ok(apdu) = BacnetCollector::skip_npdu(&buf[4..n]) else {
                continue;
            };
            // 仅处理 Confirmed-Request（0x00），忽略 COV 订阅等其它报文
            if apdu.len() < 4 || apdu[0] != 0x00 {
                continue;
            }
            let invoke = apdu[2];
            let service = apdu[3];
            let reply = match service {
                SERVICE_READ_PROPERTY => {
                    if apdu.len() < 9 || apdu[4] != 0x0C {
                        continue;
                    }
                    let oid = u32::from_be_bytes([apdu[5], apdu[6], apdu[7], apdu[8]]);
                    let value = *mem_srv.lock().unwrap().get(&oid).unwrap_or(&0.0);
                    Some(build_read_property_ack_oid(invoke, oid, value))
                }
                SERVICE_READ_PROPERTY_MULTIPLE => {
                    // 每个 ReadAccessSpecification = 0x0C + oid(4) + 0x1E...0x1F
                    let mut oids = Vec::new();
                    let mut pos = 4;
                    while pos + 5 <= apdu.len() && apdu[pos] == 0x0C {
                        let oid = u32::from_be_bytes([
                            apdu[pos + 1],
                            apdu[pos + 2],
                            apdu[pos + 3],
                            apdu[pos + 4],
                        ]);
                        oids.push(oid);
                        pos += 5;
                        while pos < apdu.len() && apdu[pos] != 0x1F {
                            pos += 1;
                        }
                        pos += 1; // 跳过 closing tag 1
                    }
                    let guard = mem_srv.lock().unwrap();
                    let entries: Vec<(u32, f32)> = oids
                        .iter()
                        .map(|oid| (*oid, *guard.get(oid).unwrap_or(&0.0)))
                        .collect();
                    Some(build_rpm_ack_oids(invoke, &entries))
                }
                SERVICE_WRITE_PROPERTY => {
                    // 请求布局：头(4) + 0x0C + oid(4) + 0x19 0x55 + 0x3E + 值标签 + 值 + 0x3F...
                    if apdu.len() < 17 || apdu[4] != 0x0C {
                        continue;
                    }
                    let oid = u32::from_be_bytes([apdu[5], apdu[6], apdu[7], apdu[8]]);
                    let value = match apdu[12] {
                        t if t == ((TAG_REAL << 4) | 4) => {
                            f32::from_be_bytes([apdu[13], apdu[14], apdu[15], apdu[16]])
                        }
                        t if t == ((TAG_ENUMERATED << 4) | 1) => apdu[13] as f32,
                        _ => continue,
                    };
                    mem_srv.lock().unwrap().insert(oid, value);
                    Some(wrap_apdu(&[0x20, invoke, SERVICE_WRITE_PROPERTY]))
                }
                _ => None,
            };
            if let Some(resp) = reply {
                let _ = sock.send_to(&resp, from).await;
            }
        }
    });
    (addr, memory)
}

/// 仿真设备端到端：单点读 → 批量读 → 写 → 读回反映新值（全链路走真实 UDP）。
#[tokio::test]
async fn bacnet_simulated_device_read_write_roundtrip_end_to_end() {
    let (addr, memory) = spawn_simulated_bacnet_device(&[
        (OBJECT_ANALOG_INPUT, 1, 12.5),
        (OBJECT_ANALOG_VALUE, 100, 3.25),
    ])
    .await;
    let collector =
        BacnetCollector::new(addr, "bacnet-sim".to_string(), Duration::from_millis(500));
    collector.connect().await.expect("连接仿真设备");

    let ai = PointConfig {
        id: "ai1".to_string(),
        address: "analog-input:1".to_string(),
        ..Default::default()
    };
    let av = PointConfig {
        id: "av100".to_string(),
        address: "analog-value:100".to_string(),
        ..Default::default()
    };
    let ao = PointConfig {
        id: "ao5".to_string(),
        address: "analog-output:5".to_string(),
        ..Default::default()
    };

    // 1) 单点读（ReadProperty）
    let dp = collector.read(&ai).await.expect("AI:1 单点读应成功");
    assert_eq!(dp.point_id, "ai1");
    assert_eq!(dp.quality, Quality::Good);
    assert!((dp.raw_value - 12.5).abs() < 1e-6, "got {}", dp.raw_value);

    // 2) 批量读（RPM）：一次事务取回两个对象，按入参顺序回填
    let results = collector.read_batch(&[ai.clone(), av.clone()]).await;
    assert_eq!(results.len(), 2);
    let a = results[0].as_ref().expect("AI:1 批量读应成功");
    let b = results[1].as_ref().expect("AV:100 批量读应成功");
    assert!((a.raw_value - 12.5).abs() < 1e-6, "got {}", a.raw_value);
    assert!((b.raw_value - 3.25).abs() < 1e-6, "got {}", b.raw_value);

    // 3) 写入 AO:5 = 42.0（WriteProperty → SimpleACK），仿真设备内存更新
    collector.write(&ao, 42.0).await.expect("AO:5 写入应成功");
    assert_eq!(
        *memory
            .lock()
            .unwrap()
            .get(&oid_of(OBJECT_ANALOG_OUTPUT, 5))
            .unwrap(),
        42.0,
        "仿真设备内存必须记录写入值"
    );

    // 4) 读回 AO:5 必须反映刚写入的 42.0（证明写→读全链路闭环）
    let dp_after = collector.read(&ao).await.expect("AO:5 写后读回应成功");
    assert!(
        (dp_after.raw_value - 42.0).abs() < 1e-6,
        "写后读回应为 42.0，实际 {}",
        dp_after.raw_value
    );
}
