//! 带状态的 S7 仿真从站端到端：维护 DB/M 区字节内存，Write Var 写入后
//! 同一地址的 Read Var 必须读回写入值；真实走 TCP + S7CommCollector 生产路径。
//!
//! 从站为独立手写实现（TPKT/COTP/S7 头与数据段手工拼装），不复用生产构造逻辑。
use super::*;

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use crate::south::protocol::Collector;

type S7Memory = Arc<Mutex<HashMap<(u16, u8, u32), Vec<u8>>>>;

/// 手工构造多 item Read Var Ack（每个 item 可带不同值与传输类型）
fn s7_read_ack_values(items: &[(Vec<u8>, u8)]) -> Vec<u8> {
    let data_len: usize = items.iter().map(|(v, _)| 4 + v.len()).sum();
    let mut b = vec![0x02, 0xF0, 0x80, 0x32, PDU_ACK, 0x00, 0x00, 0x00, 0x01];
    b.extend_from_slice(&2u16.to_be_bytes()); // Parameter length
    b.extend_from_slice(&(data_len as u16).to_be_bytes()); // Data length
    b.extend_from_slice(&[0x00, 0x00]); // Error class + Error code
    b.push(FUNC_READ);
    b.push(items.len() as u8);
    for (value, ts) in items {
        b.push(RET_OK);
        b.push(*ts);
        b.extend_from_slice(&(value.len() as u16).to_be_bytes());
        b.extend_from_slice(value);
    }
    b
}

/// 解析一个 12 字节 VariableSpec，返回 `(db, area, byte_offset, transport_size, num_elements)`
fn parse_spec(spec: &[u8]) -> (u16, u8, u32, u8, u16) {
    let ts = spec[3];
    let num = u16::from_be_bytes([spec[4], spec[5]]);
    let db = u16::from_be_bytes([spec[6], spec[7]]);
    let area = spec[8];
    let bit_addr = ((spec[9] as u32) << 16) | ((spec[10] as u32) << 8) | spec[11] as u32;
    (db, area, bit_addr >> 3, ts, num)
}

/// 启动仿真 S7 从站，返回（地址, 字节内存, 连接计数）。
async fn spawn_s7_simulated_slave() -> (String, S7Memory, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr").to_string();
    let memory: S7Memory = Arc::new(Mutex::new(HashMap::new()));
    let conns = Arc::new(AtomicUsize::new(0));
    let mem_srv = memory.clone();
    let conns_srv = conns.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            conns_srv.fetch_add(1, Ordering::SeqCst);
            let memory = mem_srv.clone();
            tokio::spawn(async move {
                // 握手：COTP CR → CC
                if read_tpkt_body(&mut sock).await.is_none() {
                    return;
                }
                if !write_tpkt(&mut sock, &s7_cotp_cc_body()).await {
                    return;
                }
                // 握手：Setup → Ack
                if read_tpkt_body(&mut sock).await.is_none() {
                    return;
                }
                if !write_tpkt(&mut sock, &s7_setup_ack_body()).await {
                    return;
                }
                loop {
                    let body = match read_tpkt_body(&mut sock).await {
                        Some(b) => b,
                        None => return,
                    };
                    if body.len() < 15 || body.get(3).copied() != Some(0x32) {
                        return;
                    }
                    // Userdata（Read SZL，诊断用）：回组件标识记录
                    if body[4] == PDU_USERDATA {
                        let mut ack = s7_szl_ack_body();
                        echo_pdu_ref(&body, &mut ack);
                        if !write_tpkt(&mut sock, &ack).await {
                            return;
                        }
                        continue;
                    }
                    let param_len = u16::from_be_bytes([body[9], body[10]]) as usize;
                    let function = body[13];
                    let item_count = body[14] as usize;
                    if item_count == 0 || body.len() < 15 + 12 * item_count {
                        return;
                    }
                    let mut ack = if function == FUNC_WRITE {
                        // 数据段位于 Job 头(13) + param_len 之后
                        let mut data_pos = 13 + param_len;
                        for i in 0..item_count {
                            let spec = &body[15 + 12 * i..27 + 12 * i];
                            let (db, area, offset, _ts, _num) = parse_spec(spec);
                            if data_pos + 4 > body.len() {
                                return;
                            }
                            let len = u16::from_be_bytes([body[data_pos + 2], body[data_pos + 3]])
                                as usize;
                            if data_pos + 4 + len > body.len() {
                                return;
                            }
                            let value = body[data_pos + 4..data_pos + 4 + len].to_vec();
                            memory.lock().unwrap().insert((db, area, offset), value);
                            data_pos += 4 + len;
                            if !len.is_multiple_of(2) {
                                data_pos += 1;
                            }
                        }
                        s7_write_ack_body_multi(item_count)
                    } else if function == FUNC_READ {
                        let mut items = Vec::with_capacity(item_count);
                        let guard = memory.lock().unwrap();
                        for i in 0..item_count {
                            let spec = &body[15 + 12 * i..27 + 12 * i];
                            let (db, area, offset, ts, num) = parse_spec(spec);
                            let len = if ts == TS_BIT {
                                ((num as usize).div_ceil(8)).max(1)
                            } else {
                                num as usize
                            };
                            let mut value = guard
                                .get(&(db, area, offset))
                                .cloned()
                                .unwrap_or_else(|| vec![0u8; len]);
                            // 写入长度与本次读取长度不同时，按请求长度截断/补零
                            value.resize(len, 0);
                            items.push((value, ts));
                        }
                        s7_read_ack_values(&items)
                    } else {
                        return;
                    };
                    echo_pdu_ref(&body, &mut ack);
                    if !write_tpkt(&mut sock, &ack).await {
                        return;
                    }
                }
            });
        }
    });
    (addr, memory, conns)
}

/// 仿真从站端到端：初始读 0 → 写 → 读回新值 → 批量写 → 逐点读回，
/// 全程复用同一条 TCP 连接。
#[tokio::test]
async fn s7_simulated_slave_write_then_read_roundtrip_end_to_end() {
    let (addr, memory, conns) = spawn_s7_simulated_slave().await;
    let c = S7CommCollector::new(addr, "s7-bus".into(), Duration::from_secs(5));
    let p1 = s7_point("p1", "DB1.DBD0", "real");
    let p2 = s7_point("p2", "DB2.DBD0", "real");

    // 1) 初始内存为空 → 读回 0.0
    let dp0 = c.read(&p1).await.expect("初始读取应成功");
    assert_eq!(dp0.raw_value, 0.0, "空内存应读回 0.0");

    // 2) 写 DB1.DBD0 = 123.5 → 同一地址读回 123.5
    c.write(&p1, 123.5).await.expect("写应成功");
    let dp1 = c.read(&p1).await.expect("写后读回应成功");
    assert!(
        (dp1.raw_value - 123.5).abs() < 1e-4,
        "写后读回应为 123.5，实际 {}",
        dp1.raw_value
    );

    // 3) 批量写两个 DB → 逐点读回各自新值
    let rs = c.write_multi(&[(&p1, 7.25), (&p2, -1.5)]).await;
    assert!(rs.iter().all(|r| r.is_ok()), "批量写应全部成功: {rs:?}");
    let d1 = c.read(&p1).await.expect("读回 p1");
    let d2 = c.read(&p2).await.expect("读回 p2");
    assert!((d1.raw_value - 7.25).abs() < 1e-4, "got {}", d1.raw_value);
    assert!((d2.raw_value + 1.5).abs() < 1e-4, "got {}", d2.raw_value);

    // 4) 仿真内存确实保存了最后写入的 f32 大端字节
    {
        let mem = memory.lock().unwrap();
        assert_eq!(
            mem.get(&(1, AREA_DB, 0)).unwrap(),
            &7.25f32.to_be_bytes().to_vec(),
            "DB1.DBD0 内存应为 7.25 的 f32 大端字节"
        );
        assert_eq!(
            mem.get(&(2, AREA_DB, 0)).unwrap(),
            &(-1.5f32).to_be_bytes().to_vec(),
            "DB2.DBD0 内存应为 -1.5 的 f32 大端字节"
        );
    }
    assert_eq!(
        conns.load(Ordering::SeqCst),
        1,
        "读、写、批量写必须复用同一条 TCP 连接"
    );
}
