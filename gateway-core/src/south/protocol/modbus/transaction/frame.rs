//! Modbus TCP MBAP 帧编解码 + reader_loop（从 transaction.rs 拆出）
//!
//! 本模块独立于 TransactionPool 内部状态，只依赖 pub API（deliver/abort_all）。
//! - build_mbap_frame: 构造 MBAP + PDU 帧（pub(crate)，tests 也会用）
//! - read_mbap_response: 解析响应 MBAP 头 + PDU（私有，仅 reader_loop 用）
//! - reader_loop: 独立任务循环读响应并路由到 pool（pub(super)，TransactionPool::with_stream 调用）

use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncReadExt;

use tokio::sync::Notify;

use super::{ModbusRequest, TransactionError, TransactionPool};

/// 构造 Modbus TCP MBAP + PDU 帧。
/// MBAP: tx_id(2) + protocol_id(2)=0 + length(2) + unit_id(1) + function_code(1) + pdu
/// length = 1 (unit_id) + 1 (function_code) + pdu.len()
pub(crate) fn build_mbap_frame(
    tx_id: u16,
    req: &ModbusRequest,
) -> Result<Vec<u8>, TransactionError> {
    let pdu_len = req.pdu.len();
    // Bug 41: check before cast to prevent silent truncation
    if pdu_len > 253 {
        return Err(TransactionError::Malformed(
            "pdu exceeds Modbus limit (253 bytes)".into(),
        ));
    }
    let length = 2u16
        .checked_add(pdu_len as u16)
        .ok_or_else(|| TransactionError::Malformed("pdu too long".into()))?;
    let mut buf = Vec::with_capacity(7 + 1 + pdu_len);
    buf.extend_from_slice(&tx_id.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes()); // protocol_id = 0
    buf.extend_from_slice(&length.to_be_bytes());
    buf.push(req.slave_id);
    buf.push(req.function_code);
    buf.extend_from_slice(&req.pdu);
    Ok(buf)
}

/// MBAP length 字段上界。length = unit_id(1) + function_code(1) + pdu，
/// 与 `build_mbap_frame` 的发送侧上限（pdu ≤ 253，故 length ≤ 255）保持同源口径。
/// Modbus TCP 规范本身也把 ADU 限制在 260 字节内，65534 字节的帧不可能是合法响应。
const MAX_MBAP_LENGTH: u16 = 255;

/// 从累积缓冲区解析一个完整 MBAP 响应：返回 `Ok(None)` 表示字节不足需继续读。
///
/// 返回 (tx_id, unit_id, pdu)，其中 pdu = function_code + data（即 unit_id 之后的所有字节）。
/// 解析前先校验协议号与长度上界，避免畸形头导致大分配或永久等待。
fn parse_mbap_frame(buf: &mut Vec<u8>) -> Result<Option<(u16, u8, Vec<u8>)>, TransactionError> {
    if buf.len() < 7 {
        return Ok(None);
    }
    let protocol_id = u16::from_be_bytes([buf[2], buf[3]]);
    if protocol_id != 0 {
        return Err(TransactionError::Malformed(format!(
            "protocol_id != 0: {}",
            protocol_id
        )));
    }
    let length = u16::from_be_bytes([buf[4], buf[5]]);
    if length < 1 {
        return Err(TransactionError::Malformed(format!(
            "length < 1: {}",
            length
        )));
    }
    if length > MAX_MBAP_LENGTH {
        return Err(TransactionError::Malformed(format!(
            "length {} exceeds Modbus TCP limit {}",
            length, MAX_MBAP_LENGTH
        )));
    }
    let total = 6 + length as usize;
    if buf.len() < total {
        return Ok(None);
    }
    let tx_id = u16::from_be_bytes([buf[0], buf[1]]);
    let unit_id = buf[6];
    let pdu = buf[7..total].to_vec();
    buf.drain(..total);
    Ok(Some((tx_id, unit_id, pdu)))
}

/// Reader loop read timeout: prevents partial-header server hang from blocking forever
const READER_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// 读超时后是否需要判定连接失效。
///
/// 空闲连接（无在途事务、也无半帧缓冲）等待响应数据超时属于正常静默，
/// 不应断开连接；只有存在在途事务（设备不回应/半包头）或已读到部分帧时才判失效。
fn should_close_on_read_timeout(buffered_bytes: usize, active_count: usize) -> bool {
    buffered_bytes > 0 || active_count > 0
}

/// #8: reader loop——独立任务循环读响应并路由。
/// - 正常：累积解析 MBAP 头 + PDU → pool.deliver(tx_id, unit_id, pdu)
///   （unit_id 与请求从站不一致时按串帧拒绝，只失败该事务）
/// - 读到 EOF/错误：pool.abort_all(Disconnected) 并退出
/// - shutdown notify：退出
/// - Bug 40: 仅在有在途事务或已缓冲半帧时，30s 无进展读超时才断开连接；
///   空闲连接超时继续等待，避免正常 5 分钟采集周期把 reader 杀掉。
pub(super) async fn reader_loop(
    mut reader: tokio::net::tcp::OwnedReadHalf,
    pool: Arc<TransactionPool>,
    shutdown: Arc<Notify>,
) {
    let mut buf: Vec<u8> = Vec::with_capacity(512);
    let mut tmp = [0u8; 1024];
    loop {
        tokio::select! {
            biased;
            _ = shutdown.notified() => {
                break;
            }
            res = tokio::time::timeout(READER_READ_TIMEOUT, reader.read(&mut tmp)) => {
                match res {
                    Ok(Ok(0)) => {
                        let aborted = pool.abort_all().await;
                        tracing::warn!(
                            "modbus reader_loop: connection closed (EOF), aborted {} in-flight transaction(s)",
                            aborted
                        );
                        break;
                    }
                    Ok(Ok(n)) => {
                        buf.extend_from_slice(&tmp[..n]);
                        let mut parse_error: Option<TransactionError> = None;
                        loop {
                            match parse_mbap_frame(&mut buf) {
                                Ok(Some((tx_id, unit_id, pdu))) => {
                                    // 路由到 waiter；若 tx_id 不在 active（超时已移除/晚到），静默丢弃。
                                    pool.deliver(tx_id, unit_id, pdu).await;
                                }
                                Ok(None) => break,
                                Err(e) => {
                                    parse_error = Some(e);
                                    break;
                                }
                            }
                        }
                        if let Some(e) = parse_error {
                            let aborted = pool.abort_all().await;
                            tracing::warn!(
                                "modbus reader_loop: malformed frame ({:?}), \
                                 aborted {} in-flight transaction(s)",
                                e,
                                aborted
                            );
                            break;
                        }
                    }
                    Ok(Err(e)) => {
                        // 读失败通常是连接断开；Malformed 则连接可疑，统一中断。
                        // P2-2：记录被连带作废的在途事务数与具体原因，便于现场区分
                        // 「设备主动断开」与「畸形 MBAP 头导致我们主动断链」。
                        let aborted = pool.abort_all().await;
                        tracing::warn!(
                            "modbus reader_loop: connection closed/error ({:?}), \
                             aborted {} in-flight transaction(s)",
                            e,
                            aborted
                        );
                        break;
                    }
                    Err(_) => {
                        let active = pool.active_count().await;
                        if !should_close_on_read_timeout(buf.len(), active) {
                            // 正常空闲：无在途事务、无半帧数据；read 取消安全，不丢字节，继续等。
                            continue;
                        }
                        tracing::warn!(
                            "modbus reader_loop: read timeout after {}s (buffered={} bytes, active={}), aborting connection",
                            READER_READ_TIMEOUT.as_secs(),
                            buf.len(),
                            active
                        );
                        let aborted = pool.abort_all().await;
                        tracing::warn!(
                            "modbus reader_loop: aborted {} in-flight transaction(s) after read timeout",
                            aborted
                        );
                        break;
                    }
                }
            }
        }
    }
    pool.mark_closed();
}

#[cfg(test)]
mod tests {
    use super::{parse_mbap_frame, should_close_on_read_timeout, MAX_MBAP_LENGTH};
    use crate::south::protocol::modbus::transaction::TransactionError;

    fn header_with_length(tx_id: u16, length: u16) -> Vec<u8> {
        let mut buf = Vec::with_capacity(7);
        buf.extend_from_slice(&tx_id.to_be_bytes());
        buf.extend_from_slice(&0u16.to_be_bytes());
        buf.extend_from_slice(&length.to_be_bytes());
        buf.push(1); // unit_id
        buf
    }

    /// 畸形头声称 65534 字节 PDU 却只发头：必须在分配/等待 body 之前判 Malformed。
    #[test]
    fn oversized_mbap_length_is_rejected_before_reading_body() {
        let mut bytes = header_with_length(0x1234, u16::MAX);
        let started = std::time::Instant::now();

        match parse_mbap_frame(&mut bytes) {
            Err(TransactionError::Malformed(msg)) => assert!(msg.contains("exceeds"), "{msg}"),
            other => panic!("expected Malformed for oversized length, got {other:?}"),
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "超长帧必须立即拒绝，不得等待 body 填满"
        );
    }

    #[test]
    fn mbap_length_one_over_limit_is_rejected() {
        let mut bytes = header_with_length(1, MAX_MBAP_LENGTH + 1);
        bytes.resize(7 + (MAX_MBAP_LENGTH + 1) as usize, 0);

        match parse_mbap_frame(&mut bytes) {
            Err(TransactionError::Malformed(msg)) => assert!(msg.contains("exceeds"), "{msg}"),
            other => panic!("expected Malformed for length at limit + 1, got {other:?}"),
        }
    }

    /// 边界内最大帧（PDU = function_code 1 + data 253）仍须正常解析，防止误杀合法大帧。
    #[test]
    fn maximum_mbap_length_is_accepted() {
        let tx_id = 0x1234u16;
        let body_len = (MAX_MBAP_LENGTH - 1) as usize;
        let mut bytes = header_with_length(tx_id, MAX_MBAP_LENGTH);
        bytes.push(3); // function code
        bytes.resize(7 + body_len, 0xAB);

        let (got_tx_id, got_unit_id, pdu) = match parse_mbap_frame(&mut bytes) {
            Ok(Some(v)) => v,
            other => panic!("maximum legal frame must parse, got {other:?}"),
        };
        assert_eq!(got_tx_id, tx_id);
        assert_eq!(got_unit_id, 1);
        assert_eq!(pdu.len(), body_len);
        assert_eq!(pdu[0], 3);
        assert_eq!(pdu[body_len - 1], 0xAB);
        assert!(bytes.is_empty(), "完整帧解析后应从缓冲区移除");
    }

    /// 半帧 / 粘连多帧：不足时返回 None 且保留缓冲，足够时逐帧切分。
    #[test]
    fn partial_and_coalesced_frames_are_buffered_and_split() {
        let mut one = header_with_length(7, 2);
        one.push(0x03);
        let mut bytes = one.clone();
        bytes.extend_from_slice(&one);
        // 仅 3 字节：需继续等待
        let mut partial = bytes[..3].to_vec();
        assert!(parse_mbap_frame(&mut partial).unwrap().is_none());
        assert_eq!(partial.len(), 3, "不足一帧时不得消费缓冲");

        // 两帧粘连：一次可解析出两帧
        let first = parse_mbap_frame(&mut bytes).unwrap().expect("first frame");
        let second = parse_mbap_frame(&mut bytes).unwrap().expect("second frame");
        assert_eq!(first.0, 7);
        assert_eq!(first.1, 1);
        assert_eq!(first.2, vec![0x03]);
        assert_eq!(second.0, 7);
        assert!(bytes.is_empty());
    }

    /// unit_id 必须随响应回传给路由层：多从站共享 TCP 网关时，
    /// tx_id 只保证「回的是我们发起的」，串帧只能靠 unit_id 发现。
    #[test]
    fn unit_id_is_returned_to_router() {
        let mut bytes = header_with_length(7, 2);
        bytes.push(0x03); // function code

        let (_, unit_id, pdu) = parse_mbap_frame(&mut bytes).unwrap().unwrap();
        assert_eq!(unit_id, 1);
        assert_eq!(pdu, vec![0x03]);
    }

    #[test]
    fn read_timeout_only_closes_when_busy_or_partial() {
        assert!(!should_close_on_read_timeout(0, 0), "空闲无半帧不得断链");
        assert!(should_close_on_read_timeout(1, 0), "已读到半帧应断链");
        assert!(should_close_on_read_timeout(0, 1), "有在途事务无响应应断链");
    }
}
