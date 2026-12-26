//! 报警多通道扇出：MQTT 与 Webhook 同时启用时，报警事件同时投递到所有通道。
//!
//! `AlarmRuntimeState` 只持有单个 `AlarmPublisher`，但现场可能同时配置 MQTT
//! 与 Webhook 两条北向通道，报警（点位阈值/磁盘健康）需要两条通道都能收到。
//! 这里用组合模式把多个实现聚合成一个端口实现，各通道内部仍各自维护
//! 持久化队列/重试，互不阻塞：某通道不可用时其内部队列保留待补发。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use crate::engine::ports::AlarmPublisher;

/// 把多个报警发布端口聚合为一个（顺序调用各通道）。
pub struct FanoutAlarmPublisher {
    publishers: Vec<Arc<dyn AlarmPublisher>>,
}

impl FanoutAlarmPublisher {
    /// 按启用情况组合：0 个返回 None，1 个直接返回原实现（不额外包一层）。
    pub fn compose(publishers: Vec<Arc<dyn AlarmPublisher>>) -> Option<Arc<dyn AlarmPublisher>> {
        match publishers.len() {
            0 => None,
            1 => publishers.into_iter().next(),
            _ => Some(Arc::new(Self { publishers })),
        }
    }
}

impl AlarmPublisher for FanoutAlarmPublisher {
    fn publish_alarm<'a>(
        &'a self,
        topic: &'a str,
        payload: Vec<u8>,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            for publisher in &self.publishers {
                publisher.publish_alarm(topic, payload.clone()).await;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    struct RecordingPublisher {
        name: &'static str,
        seen: Arc<Mutex<Vec<(String, String)>>>,
    }

    impl AlarmPublisher for RecordingPublisher {
        fn publish_alarm<'a>(
            &'a self,
            topic: &'a str,
            payload: Vec<u8>,
        ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
            Box::pin(async move {
                self.seen.lock().push((
                    format!("{}:{}", self.name, topic),
                    String::from_utf8_lossy(&payload).to_string(),
                ));
            })
        }
    }

    #[test]
    fn compose_returns_none_for_empty_and_single_directly() {
        assert!(FanoutAlarmPublisher::compose(vec![]).is_none());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let single: Arc<dyn AlarmPublisher> = Arc::new(RecordingPublisher {
            name: "mqtt",
            seen: seen.clone(),
        });
        assert!(FanoutAlarmPublisher::compose(vec![single.clone()]).is_some());
    }

    #[tokio::test]
    async fn fanout_delivers_to_all_channels() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mqtt: Arc<dyn AlarmPublisher> = Arc::new(RecordingPublisher {
            name: "mqtt",
            seen: seen.clone(),
        });
        let webhook: Arc<dyn AlarmPublisher> = Arc::new(RecordingPublisher {
            name: "webhook",
            seen: seen.clone(),
        });
        let fanout = FanoutAlarmPublisher::compose(vec![mqtt, webhook]).expect("fanout");
        fanout
            .publish_alarm("site/alarm", b"{\"event\":\"high\"}".to_vec())
            .await;
        let seen = seen.lock().clone();
        assert_eq!(seen.len(), 2, "两个通道都应收到报警: {seen:?}");
        assert_eq!(seen[0].0, "mqtt:site/alarm");
        assert_eq!(seen[1].0, "webhook:site/alarm");
        assert!(seen.iter().all(|(_, p)| p.contains("high")));
    }
}
