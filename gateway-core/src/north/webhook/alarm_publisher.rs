//! 报警上报端口的 Webhook 实现。
//!
//! `engine::ports::AlarmPublisher` 由引擎定义，MQTT 与 Webhook 各自提供实现；
//! 两者同时启用时由 `FanoutAlarmPublisher` 扇出到所有通道。
//!
//! Webhook 侧忽略 MQTT 语义的 `topic` 参数：报警事件 POST/PUT 到配置的报警回调
//! 地址（留空复用数据回调地址），先写持久化 outbox（`protocol='http_alarm'`），
//! 由 run 循环按既有重试/退避/超时/鉴权/自定义头/mTLS 逻辑投递。

use std::future::Future;
use std::pin::Pin;

use super::WebhookClient;
use crate::engine::ports::AlarmPublisher;

impl AlarmPublisher for WebhookClient {
    fn publish_alarm<'a>(
        &'a self,
        _topic: &'a str,
        payload: Vec<u8>,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        let gateway_id = self.effective_gateway_id();
        let payload = crate::north::payload::stamp_gateway_id(payload, &gateway_id);
        Box::pin(async move {
            self.enqueue_alarm_persisted(payload).await;
        })
    }
}
