//! 单笔串口事务的物理层实现：写帧（DE 控制）、按协议分帧读取、调试直发。
//!
//! 从 `serial_task.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use super::super::frame_buffer::FrameBuffer;
use super::super::frame_extract::extract_frame;
use super::super::transport::GpioOutput;
use super::super::SerialHandle;
use crate::engine::metrics::Metrics;
use crate::south::protocol::codec::{ascii_to_rtu, rtu_to_ascii};
use crate::south::protocol::common::is_modbus_ascii;
use crate::south::protocol::CollectorError;

use super::{
    rtu_inter_frame_gap, shrink_ascii_buf, write_timeout_for, ASCII_BUF_LIMIT, DE_SETUP_TIME,
};

/// `do_transaction` 的入参集合：单次事务的可变参数较多且均为值/借用，
/// 用结构体承载以避免超长参数列表（clippy::too_many_arguments）。
pub(super) struct TransactionParams<'a> {
    pub(super) request: &'a [u8],
    pub(super) timeout: Duration,
    pub(super) protocol: &'a str,
    pub(super) expected_count: Option<u16>,
    pub(super) de_pin: Option<u32>,
    pub(super) modbus_mode: &'a str,
    /// Bug 225: 总线波特率，用于按帧长推算写超时（原固定 100ms 对长帧/低速总线过短）
    pub(super) baud: u32,
    /// ROI-20：写帧下发标记。事务一旦开始写帧即置 true；任务被取消时
    /// 写路径据此判断「可能已生效」。自检 / 读事务传 `None`。
    pub(super) frame_sent: Option<&'a AtomicBool>,
}

/// 执行单次事务：写请求 -> 按协议分帧读取响应
///
/// 写超时与读超时分离：
/// - 写使用自适应短超时（见 `write_timeout_for`），防止串口流控异常永久阻塞总线，
///   同时保证长帧 / 低速总线下的正常写入不被误判超时（Bug 225）
/// - 读使用完整 `timeout`，给设备足够响应时间
///
/// DE/RE 控制：写前拉高 DE，写后（flush 完成）拉低 DE 再开始读。
pub(super) async fn do_transaction(
    serial: &mut SerialHandle,
    params: TransactionParams<'_>,
    gpio: &dyn GpioOutput,
    metrics: Option<&Metrics>,
) -> Result<Vec<u8>, CollectorError> {
    let TransactionParams {
        request,
        timeout,
        protocol,
        expected_count,
        de_pin,
        modbus_mode,
        baud,
        frame_sent,
    } = params;
    // Modbus ASCII 模式：将 RTU 请求转为 ASCII 发送
    let tx_data: Vec<u8> = if is_modbus_ascii(protocol, Some(modbus_mode)) {
        rtu_to_ascii(request)
    } else {
        request.to_vec()
    };

    // Bug C15: 事务开始前清空接收缓冲，丢弃上一事务超时 / 被中断后残留的字节，
    // 否则本次响应解析会先读到旧帧，导致 CRC / 长度错位、恒定解析失败。
    let stale = serial.clear_input().await;
    if stale > 0 {
        // 陈旧字节非 0 = 上一事务没把帧收完整（超时/被中断）。这是「CRC 错」类
        // 现象最直接的证据：只看错误码无法区分「设备回帧不完整」和「总线噪声
        // 导致 CRC 算错」，所以既要计数上报（供 Prometheus 抓趋势），也要打日志。
        if let Some(m) = metrics {
            m.inc_bus_stale_bytes(stale as u64);
        }
        tracing::warn!(
            "serial: drained {} stale byte(s) before transaction (previous frame was incomplete)",
            stale
        );
    }

    // 写请求（含 DE 方向控制与自适应写超时）。
    // ROI-20：进入写帧前先标记「已尝试下发」——write_all 中途被取消时无法
    // 证明一个字节都没发出去，保守按「结果未知」处理。
    if let Some(sent) = frame_sent {
        sent.store(true, Ordering::SeqCst);
    }
    write_frame(serial, &tx_data, de_pin, gpio, baud, timeout).await?;

    // 用 FrameBuffer 累积数据，按协议提取完整帧
    let mut fb = FrameBuffer::new();
    // Bug 80: ASCII 模式响应可能跨多次 read 到达，原实现对分片数据直接
    // ascii_to_rtu 失败后把裸 ASCII 字节 push 进 RTU 帧缓冲，
    // 被 extract_modbus_frame 逐字节丢弃，导致完整响应永远拼不出来。
    // 改为独立 ascii_buf 累积，直到收到完整的 :...\r\n 帧再转 RTU。
    let mut ascii_buf: Vec<u8> = Vec::new();
    let mut buf = [0u8; 256];
    let deadline = tokio::time::Instant::now() + timeout;

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline - now;
        match tokio::time::timeout(remaining, serial.read(&mut buf)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                // Modbus ASCII 模式：将读到的 ASCII 转回 RTU 再分帧
                if is_modbus_ascii(protocol, Some(modbus_mode)) {
                    ascii_buf.extend_from_slice(&buf[..n]);
                    // 原 #112：硬上限保护。异常设备持续发无 CRLF 数据时，
                    // ascii_buf 会无限增长直到 OOM。
                    // 超限时不再整段 clear：溢出点通常落在「垃圾前缀 + 一个刚开始的半帧」
                    // 上，全丢会让下一个 read 到的数据缺帧头，LRC 永远对不上。改为保留最后
                    // 一个 ':' 及其后的字节（该半帧最长也超不过 ASCII_BUF_LIMIT，超了说明它
                    // 本身就不可能合法），找不到 ':' 才全丢。
                    // 计数与 warn 让现场能区分「设备灌噪声」与「正常的偶发 CRC 错帧」。
                    if ascii_buf.len() > ASCII_BUF_LIMIT {
                        let overflowed = ascii_buf.len();
                        let dropped = shrink_ascii_buf(&mut ascii_buf);
                        tracing::warn!(
                            "bus serial: ASCII buffer overflow ({overflowed} bytes > {ASCII_BUF_LIMIT}), dropped {dropped} bytes, kept {} bytes",
                            ascii_buf.len()
                        );
                        if let Some(m) = metrics {
                            m.inc_ascii_frame_dropped();
                        }
                    }
                    while let Some(crlf_pos) = ascii_buf.windows(2).position(|w| w == b"\r\n") {
                        let frame_end = crlf_pos + 2;
                        // 查找帧起始符 :
                        match ascii_buf[..frame_end].iter().position(|&b| b == b':') {
                            Some(0) => {
                                // 完整 ASCII 帧：尝试转 RTU（含 LRC 校验）
                                if let Some(rtu) = ascii_to_rtu(&ascii_buf[..frame_end]) {
                                    fb.push(&rtu);
                                } // LRC 错误，丢弃此帧
                                ascii_buf.drain(..frame_end);
                            }
                            Some(c) => {
                                // 丢弃起始符前的垃圾字节
                                ascii_buf.drain(..c);
                            }
                            None => {
                                // 帧内无起始符，丢弃到 \r\n
                                ascii_buf.drain(..frame_end);
                            }
                        }
                    }
                } else {
                    fb.push(&buf[..n]);
                }
                if let Some(frame) = extract_frame(&mut fb, protocol, expected_count) {
                    return Ok(frame);
                }
            }
            Ok(Err(e)) => {
                if e.kind() == std::io::ErrorKind::TimedOut {
                    break;
                }
                return Err(CollectorError::IoError(e.to_string()));
            }
            Err(_) => break,
        }
    }

    if let Some(frame) = extract_frame(&mut fb, protocol, expected_count) {
        return Ok(frame);
    }

    if fb.is_empty() {
        Err(CollectorError::NoReply)
    } else {
        tracing::debug!(
            "incomplete frame ({} bytes, protocol={}): {:?}",
            fb.len(),
            protocol,
            fb.peek_all()
        );
        Err(CollectorError::NoReply)
    }
}

/// 调试直发模式的「帧尾判定」空闲间隔。
///
/// 设备不会告知帧长，只能靠线上静默切帧。取 50ms：即便 1200bps 下（1 字节 ≈ 8.3ms）
/// 也远大于 3.5 字符间隔，不会把同一帧切成两段；相对 1500ms 的默认等待又足够短，
/// 不会让「设备已回完」的调试请求白等一整个超时。
const RAW_IDLE_GAP: Duration = Duration::from_millis(50);

/// 写一帧（含 DE/RE 方向控制与按帧长/波特率自适应的写超时）。
///
/// 采集事务与调试直发共用，确保两条路径的物理层时序完全一致——
/// 若各写一份，DE 拉低时机一旦不同，就会出现「采集正常、调试丢首字节」这类
/// 极难复现的问题。
async fn write_frame(
    serial: &mut SerialHandle,
    data: &[u8],
    de_pin: Option<u32>,
    gpio: &dyn GpioOutput,
    baud: u32,
    timeout: Duration,
) -> Result<(), CollectorError> {
    // DE 拉高：进入发送模式。用 RAII guard 保证即使 future 在建立延时/写期间
    // 被取消（热重载/停机 abort），Drop 也会把 DE 拉回接收态，避免 RS485 总线
    // 永久停在发送方向。
    let mut de_guard = DeGuard {
        pin: de_pin,
        gpio,
        released: false,
    };
    if let Some(pin) = de_pin {
        if let Err(e) = gpio.set(pin, true) {
            tracing::warn!("set DE pin {} high failed: {}", pin, e);
        }
        // DE 建立时间：收发器从「接收」切到「发送」到总线真正可驱动需要一小段时间
        // （典型 0.1~1ms，少数老转换器要求更长）。建立时间不够时，头几个字节会被
        // 吃掉，表现为「写成功但从站只收到半帧 / 报 CRC 错」。
        // 只在外部 DE 控制时等待：自动方向收发的适配器无需此延时。
        tokio::time::sleep(DE_SETUP_TIME).await;
    }

    // 使用按帧长/波特率自适应的短写超时（Bug 225），
    // 既防止串口流控异常永久阻塞总线，又不误杀长帧在低速总线上的正常写入。
    let write_timeout = write_timeout_for(data.len(), baud, timeout);
    match tokio::time::timeout(write_timeout, serial.write(data)).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => return Err(CollectorError::IoError(e.to_string())),
        Err(_) => return Err(CollectorError::IoError("serial write timeout".into())),
    }

    // DE 拉低：进入接收模式（flush 已在 SerialHandle::write 中完成）
    de_guard.release();

    // 修复(第一批#2 R-7)：Modbus RTU 要求帧间至少 3.5 个字符的静默。
    // 部分老表在 DE 下降沿过早、紧接着就开始收时会吃掉回帧首字节，
    // 表现为「偶发 CRC 错 → 重试又成功」这类难复现问题。
    // 静默时长 = 3.5 字符 × 10 bit / 波特率，向上取整并至少 1ms
    // （9600bps ≈ 4ms，115200bps ≈ 1ms，对整体采集周期影响可忽略）。
    tokio::time::sleep(rtu_inter_frame_gap(baud)).await;

    Ok(())
}

/// 调试直发：写帧后把设备回的全部字节原样收齐（不分帧、不校验）。
///
/// 收帧策略：收到首批字节后，以 [`RAW_IDLE_GAP`] 的静默作为帧尾；
/// 一个字节都没收到时则等满整个 `timeout`（与现场「设备到底回没回」的直觉一致，
/// 也让 latency_ms 反映真实等待）。
pub(super) async fn do_raw_transaction(
    serial: &mut SerialHandle,
    request: &[u8],
    timeout: Duration,
    de_pin: Option<u32>,
    gpio: &dyn GpioOutput,
    baud: u32,
) -> Result<Vec<u8>, CollectorError> {
    // 与采集事务一致：先清空上一事务残留，否则会把旧帧字节当成本次响应
    let _ = serial.clear_input().await;
    write_frame(serial, request, de_pin, gpio, baud, timeout).await?;

    let mut out: Vec<u8> = Vec::new();
    let mut buf = [0u8; 256];
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline - now;
        // 已收到数据 → 只等一个静默间隔判帧尾；尚未收到 → 等满剩余时间
        let wait = if out.is_empty() {
            remaining
        } else {
            remaining.min(RAW_IDLE_GAP)
        };
        match tokio::time::timeout(wait, serial.read(&mut buf)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => out.extend_from_slice(&buf[..n]),
            Ok(Err(e)) => {
                if e.kind() == std::io::ErrorKind::TimedOut {
                    break;
                }
                return Err(CollectorError::IoError(e.to_string()));
            }
            // 静默间隔到期：帧结束（或本来就没有任何应答）
            Err(_) => break,
        }
    }

    if out.is_empty() {
        Err(CollectorError::NoReply)
    } else {
        Ok(out)
    }
}

/// DE 引脚 RAII 守卫：无论正常返回、错误返回还是 future 被取消，都保证拉低。
struct DeGuard<'a> {
    pin: Option<u32>,
    gpio: &'a dyn GpioOutput,
    released: bool,
}

impl DeGuard<'_> {
    fn release(&mut self) {
        if !self.released {
            de_low(self.pin, self.gpio);
            self.released = true;
        }
    }
}

impl Drop for DeGuard<'_> {
    fn drop(&mut self) {
        self.release();
    }
}

/// 拉低 DE 引脚（接收模式）
fn de_low(de_pin: Option<u32>, gpio: &dyn GpioOutput) {
    if let Some(pin) = de_pin {
        if let Err(e) = gpio.set(pin, false) {
            tracing::warn!("set DE pin {} low failed: {}", pin, e);
        }
    }
}
