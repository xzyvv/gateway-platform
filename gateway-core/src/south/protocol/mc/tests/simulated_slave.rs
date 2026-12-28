//! 带状态的 MC 3E 仿真从站端到端：维护字元件内存，批量写后批量读回反映新值。
//!
//! 从站为独立手写实现（3E 响应帧手工拼装），不复用生产构造逻辑。
use super::*;

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

type McMemory = Arc<Mutex<HashMap<(u8, u32), u16>>>;

/// 启动仿真 MC 3E 从站，返回（地址, 字内存, 连接计数）。
///
/// 同一连接内循环处理请求：
/// - 批量读（0x0401）：按软元件码 + 首地址 + 点数从内存取字，小端回包
/// - 批量写（0x1401）：把请求负载中的字写入内存后回空数据成功帧
async fn spawn_mc_simulated_slave() -> (String, McMemory, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr").to_string();
    let memory: McMemory = Arc::new(Mutex::new(HashMap::new()));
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
                loop {
                    let mut head = [0u8; 9];
                    if sock.read_exact(&mut head).await.is_err() {
                        return;
                    }
                    let len = u16::from_le_bytes([head[7], head[8]]) as usize;
                    let mut body = vec![0u8; len];
                    if sock.read_exact(&mut body).await.is_err() {
                        return;
                    }
                    if body.len() < 12 {
                        return;
                    }
                    // body: 定时器(2) 命令(2) 子命令(2) 软元件码(1) 首地址(3) 点数(2) [写数据]
                    let cmd = u16::from_le_bytes([body[2], body[3]]);
                    let dev_code = body[6];
                    let start = u32::from_le_bytes([body[7], body[8], body[9], 0]);
                    let points = u16::from_le_bytes([body[10], body[11]]) as u32;
                    let resp = match cmd {
                        CMD_BATCH_READ => {
                            let guard = memory.lock().unwrap();
                            let mut data = Vec::with_capacity(points as usize * 2);
                            for i in 0..points {
                                let w = *guard.get(&(dev_code, start + i)).unwrap_or(&0);
                                data.extend_from_slice(&w.to_le_bytes());
                            }
                            mc_response(0, &data)
                        }
                        CMD_BATCH_WRITE => {
                            let need = points as usize * 2;
                            if body.len() < 12 + need {
                                return;
                            }
                            let mut guard = memory.lock().unwrap();
                            for i in 0..points {
                                let off = 12 + i as usize * 2;
                                let w = u16::from_le_bytes([body[off], body[off + 1]]);
                                guard.insert((dev_code, start + i), w);
                            }
                            mc_response(0, &[])
                        }
                        _ => return,
                    };
                    if sock.write_all(&resp).await.is_err() {
                        return;
                    }
                    let _ = sock.flush().await;
                }
            });
        }
    });
    (addr, memory, conns)
}

/// 仿真从站端到端：初始读 0 → 写字 → 读回 → 写浮点（双字）→ 读回 →
/// 批量读同时取回，全程复用同一条 TCP 连接。
#[tokio::test]
async fn mc_simulated_slave_write_then_read_roundtrip_end_to_end() {
    let (addr, memory, conns) = spawn_mc_simulated_slave().await;
    let c = McCollector::new(addr, "mc-bus".into(), Duration::from_secs(5), None);
    let pu = point("pu", "D100", "u16");
    let pf = point("pf", "D200", "f32");

    // 1) 初始内存为空 → 读回 0
    let dp0 = c.read(&pu).await.expect("初始读应成功");
    assert_eq!(dp0.raw_value, 0.0, "空内存应读回 0");

    // 2) 写 D100 = 1234 → 同一地址读回 1234
    c.write(&pu, 1234.0).await.expect("写 D100 应成功");
    let dp1 = c.read(&pu).await.expect("写后读回应成功");
    assert_eq!(dp1.raw_value, 1234.0, "D100 写后读回应为 1234");

    // 3) 写浮点 D200 = 1.5（占 D200/D201 两个字）→ 读回 1.5
    c.write(&pf, 1.5).await.expect("写 D200 应成功");
    let dpf = c.read(&pf).await.expect("写后读回浮点应成功");
    assert!(
        (dpf.raw_value - 1.5).abs() < 1e-6,
        "D200 写后读回应为 1.5，实际 {}",
        dpf.raw_value
    );

    // 4) 批量读同时取回两个点
    let rs = c.read_batch(&[pu.clone(), pf.clone()]).await;
    assert_eq!(rs.len(), 2);
    assert_eq!(rs[0].as_ref().expect("D100 批量读").raw_value, 1234.0);
    assert!(
        (rs[1].as_ref().expect("D200 批量读").raw_value - 1.5).abs() < 1e-6,
        "D200 批量读值错误"
    );

    // 5) 内存状态核对：D100=1234；D200/D201 为 f32 1.5 的字内小端 + 低字在前
    {
        let mem = memory.lock().unwrap();
        assert_eq!(*mem.get(&(0xA8, 100)).unwrap(), 1234, "D100 字内存");
        assert_eq!(*mem.get(&(0xA8, 200)).unwrap(), 0x0000, "D200 低字");
        assert_eq!(*mem.get(&(0xA8, 201)).unwrap(), 0x3FC0, "D201 高字");
    }
    assert_eq!(
        conns.load(Ordering::SeqCst),
        1,
        "读、写、批量读必须复用同一条 TCP 连接"
    );
}
