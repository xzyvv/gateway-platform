//! 报警上报端口的 MQTT 实现（依赖倒置的"依赖方实现"侧）。
//!
//! `engine::ports::AlarmPublisher` 由引擎定义（它只关心"把报警载荷发出去"），
//! MQTT 是它当前唯一的实现方。引擎不感知 MQTT，本模块也不感知引擎的业务逻辑——
//! 只做一件事：把已序列化的载荷投到指定 topic。

use std::future::Future;
use std::pin::Pin;

use super::MqttClient;
use crate::engine::ports::AlarmPublisher;

impl AlarmPublisher for MqttClient {
    /// 发布一条已序列化的报警载荷。
    ///
    /// 写入持久化 `alarm_outbox` 并唤醒发布循环按 QoS1/PubAck 投递；失败/超时
    /// 保留在 outbox 下轮重试，重启后自动回放。DB 不可用时退化为 best-effort 直发。
    fn publish_alarm<'a>(
        &'a self,
        topic: &'a str,
        payload: Vec<u8>,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        let gateway_id = self.effective_gateway_id();
        let payload = crate::north::payload::stamp_gateway_id(payload, &gateway_id);
        Box::pin(async move {
            self.enqueue_alarm_persisted(topic, payload).await;
        })
    }
}
