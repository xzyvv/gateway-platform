//! IEC 60870-5-101 写入实现：控制方向命令下发与确认（决策表 #18）。
//!
//! 流程（非平衡 FT1.2 链路）：
//! 1. 用户数据帧（功能码 3）下发命令 ASDU（COT=激活，类型 45/46/50）；
//! 2. 从站先回链路层确认（E5 / 固定帧），再由主站轮询一级数据（功能码 10）
//!    取回应用层确认 ASDU；
//! 3. 仅当确认报文命中**本命令 IOA** 且 COT 为肯定原因时返回 Ok，否定/未知
//!    原因按 COT 映射为明确失败；轮询耗尽无确认按「结果未知」上报。
//!
//! 与 IEC 104 同口径：命令帧走控制通道且禁止传输层自动重发（已下发后重发
//! 可能重复分/合闸）；发送后的一切传输层失败统一转 `WriteUncertain`。

use crate::config::PointConfig;
use crate::south::bus::BusPriority;
use crate::south::protocol::common::asdu::{
    asdu_common_addr, build_command_asdu, command_type_of, encode_command_object,
    parse_command_confirmation, COT_ACTIVATION_CONFIRMATION, COT_ACTIVATION_TERMINATION,
    COT_UNKNOWN_CA, COT_UNKNOWN_COT, COT_UNKNOWN_IOA, COT_UNKNOWN_TYPE_ID,
};
use crate::south::protocol::{mark_write_uncertain_counted, CollectorError, CollectorResult};

use super::frames::{parse_frame, request_class1, user_data_frame, Ft12Frame};
use super::{Iec101Collector, ASDU_ADDR, LINK_ADDR, MAX_WRITE_POLLS};

impl Iec101Collector {
    /// 写点位入口：解析 IOA → 按功能码确定命令类型 → 编码命令对象 → 下发
    pub(super) async fn write_point(&self, point: &PointConfig, value: f64) -> CollectorResult<()> {
        if !value.is_finite() {
            return Err(CollectorError::InvalidConfig(format!(
                "iec101 write value {value} is not finite"
            )));
        }
        let ioa = super::parse_ioa(&point.address)?;
        if ioa > 0x00FF_FFFF {
            return Err(CollectorError::InvalidConfig(format!(
                "iec101 IOA {ioa} exceeds 24-bit range"
            )));
        }
        let type_id = command_type_of(point.function_code);
        let obj = encode_command_object(type_id, value);
        self.send_command(ioa, type_id, obj).await
    }

    /// 下发控制命令并等待应用层确认
    async fn send_command(&self, ioa: u32, type_id: u8, obj: u8) -> CollectorResult<()> {
        // 与总召唤 / 诊断共用链路的 FCB，整段下发+确认轮询必须互斥执行
        let _op = self.op_lock.lock().await;
        let addr_len = self.bus.protocol_config().asdu_addr_len();
        let asdu = build_command_asdu(type_id, ASDU_ADDR, addr_len, ioa, obj);
        let fcb = self.toggle_fcb();
        let request = user_data_frame(LINK_ADDR, fcb, &asdu);
        // 组帧失败（ASDU 超长）发生在下发前，属明确失败（可安全重试）
        if request.is_empty() {
            return Err(CollectorError::InvalidConfig(
                "iec101 command ASDU too long".into(),
            ));
        }

        // 写帧已下发：此后任何传输层失败都无法证明命令未执行 → 结果未知
        let mut first = Some(
            self.bus
                .transaction_no_retry(request, None, BusPriority::Control)
                .await
                .map_err(|e| mark_write_uncertain_counted(&self.bus, e))?,
        );

        for _ in 0..MAX_WRITE_POLLS {
            let frame = match first.take() {
                Some(r) => r,
                None => {
                    let fcb = self.toggle_fcb();
                    self.bus
                        .transaction_no_retry(
                            request_class1(LINK_ADDR, fcb),
                            None,
                            BusPriority::Control,
                        )
                        .await
                        .map_err(|e| mark_write_uncertain_counted(&self.bus, e))?
                }
            };
            match parse_frame(&frame) {
                Ok(Ft12Frame::Variable { addr, asdu, .. }) => {
                    // 他站帧 / 非本站公共地址帧忽略，继续等待本站确认
                    if addr != LINK_ADDR || asdu_common_addr(&asdu, addr_len) != Some(ASDU_ADDR) {
                        continue;
                    }
                    let Some((resp_type, resp_ioa, cot, negative)) =
                        parse_command_confirmation(&asdu, addr_len)
                    else {
                        // 非命令确认报文（如并发上送的数据帧）：忽略继续等
                        continue;
                    };
                    if resp_type != type_id || resp_ioa != ioa {
                        continue;
                    }
                    return match cot {
                        COT_ACTIVATION_CONFIRMATION | COT_ACTIVATION_TERMINATION if !negative => {
                            Ok(())
                        }
                        COT_ACTIVATION_CONFIRMATION | COT_ACTIVATION_TERMINATION => {
                            Err(CollectorError::DeviceRejected(format!(
                                "command rejected by device (negative confirmation, COT={cot})"
                            )))
                        }
                        COT_UNKNOWN_TYPE_ID => Err(CollectorError::Unsupported(
                            "device does not support this command type".into(),
                        )),
                        COT_UNKNOWN_IOA => Err(CollectorError::InvalidConfig(format!(
                            "IOA {ioa} not known by device"
                        ))),
                        COT_UNKNOWN_COT => Err(CollectorError::DeviceRejected(
                            "device reports unknown cause of transmission".into(),
                        )),
                        COT_UNKNOWN_CA => Err(CollectorError::InvalidConfig(
                            "device reports unknown common address".into(),
                        )),
                        other if negative => Err(CollectorError::DeviceRejected(format!(
                            "command rejected by device (negative confirmation, COT={other})"
                        ))),
                        other => Err(CollectorError::DeviceRejected(format!(
                            "command rejected by device, COT={other}"
                        ))),
                    };
                }
                // 链路层确认：下一步轮询一级数据取应用层确认
                Ok(Ft12Frame::Ack) | Ok(Ft12Frame::Fixed { .. }) => continue,
                // 应答帧损坏：无法证明命令未执行 → 结果未知
                Err(e) => return Err(mark_write_uncertain_counted(&self.bus, e)),
            }
        }
        Err(mark_write_uncertain_counted(
            &self.bus,
            CollectorError::NoReply,
        ))
    }
}
