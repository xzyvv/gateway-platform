//! MQTT 协议版本适配层（3.1.1 / 5.0）。
//!
//! rumqttc 0.25 的 `AsyncClient`/`EventLoop`（3.1.1）与 `rumqttc::v5::{AsyncClient, EventLoop}`
//! 是两套独立类型，事件与确认报文的类型也不同。为了让上层发布/重放/事件循环逻辑
//! 不区分协议版本，这里把两者收敛为 `ClientHandle` / `EventLoopHandle` 与统一的
//! `MqttEvent`；其余模块只依赖这三个类型。

use rumqttc::QoS;

/// 统一客户端句柄：按配置的协议版本封装 3.1.1 或 5.0 的 AsyncClient。
#[derive(Clone)]
pub(crate) enum ClientHandle {
    V311(rumqttc::AsyncClient),
    V5(rumqttc::v5::AsyncClient),
}

impl ClientHandle {
    /// 发布消息（签名与 3.1.1 客户端一致，5.0 内部映射 QoS 枚举）。
    pub(super) async fn publish(
        &self,
        topic: &str,
        qos: QoS,
        retain: bool,
        payload: Vec<u8>,
    ) -> Result<(), String> {
        match self {
            Self::V311(client) => client
                .publish(topic, qos, retain, payload)
                .await
                .map_err(|e| e.to_string()),
            Self::V5(client) => client
                .publish(topic, to_v5_qos(qos), retain, payload)
                .await
                .map_err(|e| e.to_string()),
        }
    }

    /// 订阅主题（反向控制指令通道），3.1.1 / 5.0 统一映射。
    pub(super) async fn subscribe(&self, topic: &str, qos: QoS) -> Result<(), String> {
        match self {
            Self::V311(client) => client
                .subscribe(topic, qos)
                .await
                .map_err(|e| e.to_string()),
            Self::V5(client) => client
                .subscribe(topic, to_v5_qos(qos))
                .await
                .map_err(|e| e.to_string()),
        }
    }
}

/// 统一事件循环句柄。
pub(crate) enum EventLoopHandle {
    // 事件循环结构体较大（数百~上千字节），装箱避免整个枚举撑大调用栈/结构体
    V311(Box<rumqttc::EventLoop>),
    V5(Box<rumqttc::v5::EventLoop>),
}

impl EventLoopHandle {
    /// 拉取下一个事件并归一化为 `MqttEvent`。
    pub(super) async fn poll(&mut self) -> Result<MqttEvent, String> {
        match self {
            Self::V311(eventloop) => eventloop
                .poll()
                .await
                .map(map_v311_event)
                .map_err(|e| e.to_string()),
            Self::V5(eventloop) => eventloop
                .poll()
                .await
                .map(map_v5_event)
                .map_err(|e| e.to_string()),
        }
    }
}

/// 事件循环关心的最小事件集（发布/重连/确认逻辑只需这些）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum MqttEvent {
    /// ConnAck 且返回码为成功
    ConnAckOk,
    /// ConnAck 但返回码拒绝（携带原因文本）
    ConnAckRefused(String),
    /// QoS1 发布确认（3.1.1 与 5.0 的 PUBACK）；5.0 返回错误原因码时 rejected=Some
    PubAck { rejected: Option<String> },
    /// QoS2 握手中间态 PUBREC（rumqttc 自动回 PUBREL，此处仅观测）
    PubRec,
    /// QoS2 发布完成（PUBCOMP）；5.0 返回错误原因码时 rejected=Some
    PubComp { rejected: Option<String> },
    /// 服务端断开（5.0 DISCONNECT 报文）
    Disconnect,
    /// 收到下行 PUBLISH（反向控制指令通道）
    Publish {
        topic: String,
        payload: Vec<u8>,
        qos: u8,
        retain: bool,
    },
    /// SUBACK：指令主题订阅是否被 Broker 接受（ok=false 时 detail 为拒绝原因）
    SubAck { ok: bool, detail: String },
    /// 其它事件（Ping/Outgoing 等）
    Other,
}

fn to_v5_qos(qos: QoS) -> rumqttc::v5::mqttbytes::QoS {
    match qos {
        QoS::AtMostOnce => rumqttc::v5::mqttbytes::QoS::AtMostOnce,
        QoS::AtLeastOnce => rumqttc::v5::mqttbytes::QoS::AtLeastOnce,
        QoS::ExactlyOnce => rumqttc::v5::mqttbytes::QoS::ExactlyOnce,
    }
}

fn qos_to_u8(qos: QoS) -> u8 {
    match qos {
        QoS::AtMostOnce => 0,
        QoS::AtLeastOnce => 1,
        QoS::ExactlyOnce => 2,
    }
}

fn v5_qos_to_u8(qos: rumqttc::v5::mqttbytes::QoS) -> u8 {
    match qos {
        rumqttc::v5::mqttbytes::QoS::AtMostOnce => 0,
        rumqttc::v5::mqttbytes::QoS::AtLeastOnce => 1,
        rumqttc::v5::mqttbytes::QoS::ExactlyOnce => 2,
    }
}

fn map_v311_event(event: rumqttc::Event) -> MqttEvent {
    match event {
        rumqttc::Event::Incoming(rumqttc::Incoming::ConnAck(ack)) => {
            if ack.code == rumqttc::ConnectReturnCode::Success {
                MqttEvent::ConnAckOk
            } else {
                MqttEvent::ConnAckRefused(format!("{:?}", ack.code))
            }
        }
        rumqttc::Event::Incoming(rumqttc::Incoming::Publish(p)) => MqttEvent::Publish {
            topic: p.topic,
            payload: p.payload.to_vec(),
            qos: qos_to_u8(p.qos),
            retain: p.retain,
        },
        rumqttc::Event::Incoming(rumqttc::Incoming::PubAck(_)) => {
            MqttEvent::PubAck { rejected: None }
        }
        rumqttc::Event::Incoming(rumqttc::Incoming::PubRec(_)) => MqttEvent::PubRec,
        rumqttc::Event::Incoming(rumqttc::Incoming::PubComp(_)) => {
            MqttEvent::PubComp { rejected: None }
        }
        rumqttc::Event::Incoming(rumqttc::Incoming::Disconnect) => MqttEvent::Disconnect,
        rumqttc::Event::Incoming(rumqttc::Incoming::SubAck(ack)) => {
            let ok = !ack.return_codes.is_empty()
                && ack
                    .return_codes
                    .iter()
                    .all(|c| matches!(c, rumqttc::SubscribeReasonCode::Success(_)));
            MqttEvent::SubAck {
                ok,
                detail: format!("{:?}", ack.return_codes),
            }
        }
        _ => MqttEvent::Other,
    }
}

fn map_v5_event(event: rumqttc::v5::Event) -> MqttEvent {
    match event {
        rumqttc::v5::Event::Incoming(rumqttc::v5::mqttbytes::v5::Packet::ConnAck(ack)) => {
            if ack.code == rumqttc::v5::mqttbytes::v5::ConnectReturnCode::Success {
                MqttEvent::ConnAckOk
            } else {
                MqttEvent::ConnAckRefused(format!("{:?}", ack.code))
            }
        }
        rumqttc::v5::Event::Incoming(rumqttc::v5::mqttbytes::v5::Packet::Publish(p)) => {
            MqttEvent::Publish {
                topic: String::from_utf8_lossy(&p.topic).into_owned(),
                payload: p.payload.to_vec(),
                qos: v5_qos_to_u8(p.qos),
                retain: p.retain,
            }
        }
        rumqttc::v5::Event::Incoming(rumqttc::v5::mqttbytes::v5::Packet::PubAck(ack)) => {
            use rumqttc::v5::mqttbytes::v5::PubAckReason;
            let rejected = match ack.reason {
                PubAckReason::Success | PubAckReason::NoMatchingSubscribers => None,
                other => Some(format!("{other:?}")),
            };
            MqttEvent::PubAck { rejected }
        }
        rumqttc::v5::Event::Incoming(rumqttc::v5::mqttbytes::v5::Packet::PubRec(_)) => {
            MqttEvent::PubRec
        }
        rumqttc::v5::Event::Incoming(rumqttc::v5::mqttbytes::v5::Packet::PubComp(ack)) => {
            use rumqttc::v5::mqttbytes::v5::PubCompReason;
            let rejected = match ack.reason {
                PubCompReason::Success => None,
                other => Some(format!("{other:?}")),
            };
            MqttEvent::PubComp { rejected }
        }
        rumqttc::v5::Event::Incoming(rumqttc::v5::mqttbytes::v5::Packet::Disconnect(_)) => {
            MqttEvent::Disconnect
        }
        rumqttc::v5::Event::Incoming(rumqttc::v5::mqttbytes::v5::Packet::SubAck(ack)) => {
            let ok = !ack.return_codes.is_empty()
                && ack.return_codes.iter().all(|c| {
                    matches!(
                        c,
                        rumqttc::v5::mqttbytes::v5::SubscribeReasonCode::Success(_)
                    )
                });
            MqttEvent::SubAck {
                ok,
                detail: format!("{:?}", ack.return_codes),
            }
        }
        _ => MqttEvent::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qos_mapping_covers_all_levels() {
        assert_eq!(
            to_v5_qos(QoS::AtMostOnce),
            rumqttc::v5::mqttbytes::QoS::AtMostOnce
        );
        assert_eq!(
            to_v5_qos(QoS::AtLeastOnce),
            rumqttc::v5::mqttbytes::QoS::AtLeastOnce
        );
        assert_eq!(
            to_v5_qos(QoS::ExactlyOnce),
            rumqttc::v5::mqttbytes::QoS::ExactlyOnce
        );
    }

    #[test]
    fn v311_suback_maps_success_and_failure() {
        let ok = map_v311_event(rumqttc::Event::Incoming(rumqttc::Incoming::SubAck(
            rumqttc::SubAck::new(
                1,
                vec![rumqttc::SubscribeReasonCode::Success(QoS::AtLeastOnce)],
            ),
        )));
        assert!(matches!(ok, MqttEvent::SubAck { ok: true, .. }), "{ok:?}");
        let fail = map_v311_event(rumqttc::Event::Incoming(rumqttc::Incoming::SubAck(
            rumqttc::SubAck::new(1, vec![rumqttc::SubscribeReasonCode::Failure]),
        )));
        assert!(
            matches!(fail, MqttEvent::SubAck { ok: false, .. }),
            "{fail:?}"
        );
    }

    #[test]
    fn v5_suback_maps_success_and_failure() {
        use rumqttc::v5::mqttbytes::v5::{SubAck as V5SubAck, SubscribeReasonCode};
        use rumqttc::v5::mqttbytes::QoS as V5QoS;
        let ok = map_v5_event(rumqttc::v5::Event::Incoming(
            rumqttc::v5::mqttbytes::v5::Packet::SubAck(V5SubAck {
                pkid: 1,
                return_codes: vec![SubscribeReasonCode::Success(V5QoS::AtLeastOnce)],
                properties: None,
            }),
        ));
        assert!(matches!(ok, MqttEvent::SubAck { ok: true, .. }), "{ok:?}");
        let fail = map_v5_event(rumqttc::v5::Event::Incoming(
            rumqttc::v5::mqttbytes::v5::Packet::SubAck(V5SubAck {
                pkid: 1,
                return_codes: vec![SubscribeReasonCode::NotAuthorized],
                properties: None,
            }),
        ));
        assert!(
            matches!(fail, MqttEvent::SubAck { ok: false, .. }),
            "{fail:?}"
        );
    }

    #[test]
    fn v5_puback_and_pubcomp_reason_codes_map_to_rejected() {
        use rumqttc::v5::mqttbytes::v5::{PubAck, PubAckReason, PubComp, PubCompReason};
        let ok = map_v5_event(rumqttc::v5::Event::Incoming(
            rumqttc::v5::mqttbytes::v5::Packet::PubAck(PubAck {
                pkid: 1,
                reason: PubAckReason::Success,
                properties: None,
            }),
        ));
        assert!(matches!(ok, MqttEvent::PubAck { rejected: None }), "{ok:?}");
        let no_sub = map_v5_event(rumqttc::v5::Event::Incoming(
            rumqttc::v5::mqttbytes::v5::Packet::PubAck(PubAck {
                pkid: 1,
                reason: PubAckReason::NoMatchingSubscribers,
                properties: None,
            }),
        ));
        assert!(
            matches!(no_sub, MqttEvent::PubAck { rejected: None }),
            "{no_sub:?}"
        );
        let denied = map_v5_event(rumqttc::v5::Event::Incoming(
            rumqttc::v5::mqttbytes::v5::Packet::PubAck(PubAck {
                pkid: 1,
                reason: PubAckReason::NotAuthorized,
                properties: None,
            }),
        ));
        assert!(
            matches!(denied, MqttEvent::PubAck { rejected: Some(ref r) } if r == "NotAuthorized"),
            "{denied:?}"
        );
        let comp_bad = map_v5_event(rumqttc::v5::Event::Incoming(
            rumqttc::v5::mqttbytes::v5::Packet::PubComp(PubComp {
                pkid: 1,
                reason: PubCompReason::PacketIdentifierNotFound,
                properties: None,
            }),
        ));
        assert!(
            matches!(comp_bad, MqttEvent::PubComp { rejected: Some(_) }),
            "{comp_bad:?}"
        );
    }
}
