use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

/// 测试用 connector：记录收到的点数
struct CountConnector {
    count: AtomicUsize,
}

#[async_trait::async_trait]
impl NorthConnector for CountConnector {
    fn name(&self) -> &str {
        "test_count"
    }
    async fn start(&self) -> GatewayResult<()> {
        Ok(())
    }
    async fn stop(&self) {}
    async fn publish_batch(&self, batch: &[DataPoint]) -> GatewayResult<()> {
        self.count.fetch_add(batch.len(), Ordering::Relaxed);
        Ok(())
    }
    fn health(&self) -> ConnectorHealth {
        ConnectorHealth::default()
    }
    fn is_enabled(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn test_connector_register_and_publish() {
    let connector = Arc::new(CountConnector {
        count: AtomicUsize::new(0),
    });
    let points = vec![
        DataPoint::good("p1", "d1", 1.0, 1.0, "u16"),
        DataPoint::good("p2", "d1", 2.0, 2.0, "u16"),
    ];
    connector.publish_batch(&points).await.unwrap();
    assert_eq!(connector.count.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn test_connector_publish_multiple_batches() {
    let connector = Arc::new(CountConnector {
        count: AtomicUsize::new(0),
    });
    for _ in 0..5 {
        connector
            .publish_batch(&[DataPoint::good("p", "d", 1.0, 1.0, "u16")])
            .await
            .unwrap();
    }
    assert_eq!(connector.count.load(Ordering::Relaxed), 5);
}

#[test]
fn test_connector_name() {
    let connector = CountConnector {
        count: AtomicUsize::new(0),
    };
    assert_eq!(connector.name(), "test_count");
}

#[tokio::test]
async fn test_connector_async_fanout_concept() {
    // 验证 publish_batch trait 设计契约：
    // - 接受 &[DataPoint]（借用引用）
    // - publish_batch 为 async + 非阻塞语义
    // - 同 connector 实例多次调用累加计数
    let connector = Arc::new(CountConnector {
        count: AtomicUsize::new(0),
    });
    let mut handles = Vec::new();
    for _ in 0..10 {
        let c = connector.clone();
        handles.push(tokio::task::spawn(async move {
            c.publish_batch(&[DataPoint::good("p", "d", 1.0, 1.0, "u16")])
                .await
                .unwrap();
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    assert_eq!(connector.count.load(Ordering::Relaxed), 10);
}

#[test]
fn operation_timing_reports_active_completion_and_errors() {
    let timing = NorthOperationTiming::default();
    {
        let timer = timing.start();
        let active = timing.prometheus_lines("gateway_test_operation", "{connector=\"test\"}");
        assert!(active.contains("gateway_test_operation_active{connector=\"test\"} 1"));
        assert!(active.contains("gateway_test_operation_calls_total{connector=\"test\"} 0"));
        timer.finish(false);
    }

    let completed = timing.prometheus_lines("gateway_test_operation", "{connector=\"test\"}");
    assert!(completed.contains("gateway_test_operation_calls_total{connector=\"test\"} 1"));
    assert!(completed.contains("gateway_test_operation_errors_total{connector=\"test\"} 0"));
    assert!(completed.contains("gateway_test_operation_active{connector=\"test\"} 0"));

    timing.start().finish(true);
    let failed = timing.prometheus_lines("gateway_test_operation", "{connector=\"test\"}");
    assert!(failed.contains("gateway_test_operation_calls_total{connector=\"test\"} 2"));
    assert!(failed.contains("gateway_test_operation_errors_total{connector=\"test\"} 1"));
    assert!(failed.contains("gateway_test_operation_max_duration_seconds"));
}

#[test]
fn operation_timer_drop_records_interrupted_operation() {
    let timing = NorthOperationTiming::default();
    drop(timing.start());
    let text = timing.prometheus_lines("gateway_test_operation", "");
    assert!(text.contains("gateway_test_operation_calls_total 1"));
    assert!(text.contains("gateway_test_operation_errors_total 1"));
    assert!(text.contains("gateway_test_operation_active 0"));
}
