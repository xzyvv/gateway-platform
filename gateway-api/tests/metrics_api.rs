//! `/api/metrics` 端到端断言：北向 feed 与广播 Lagged 指标必须出现在抓取结果里。
//!
//! 背景：这两组计数此前只存在于进程内部（原子量 + 节流日志），Prometheus 侧
//! 看不到——积压、背压、掉队只能靠翻日志反推。本测试从 HTTP 入口抓取，
//! 锁定指标名、标签与数值口径，防止后续重构把导出悄悄删掉。

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use common::mock_state::mock_app_state_with_north_feed;
use gateway_api::web::AppState;
use gateway_core::engine::bus::BusConsumerKind;
use gateway_core::engine::model::DataPoint;
use gateway_core::north::{NorthConnector, NorthDispatcher, NorthFeed};
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

async fn fetch_metrics(state: Arc<AppState>) -> String {
    let app = gateway_api::web::build_router(state);
    let req = Request::builder()
        .method("GET")
        .uri("/api/metrics")
        .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
        .body(Body::empty())
        .unwrap();
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    String::from_utf8(bytes.to_vec()).expect("Prometheus 文本必须是 UTF-8")
}

fn batch(point_id: &str) -> Arc<Vec<DataPoint>> {
    Arc::new(vec![DataPoint::good(point_id, "d1", 1.0, 1.0, "u16")])
}

struct CountingConnector {
    calls: AtomicUsize,
}

#[async_trait::async_trait]
impl NorthConnector for CountingConnector {
    fn name(&self) -> &str {
        "counting"
    }

    async fn publish_batch(
        &self,
        _batch: &[DataPoint],
    ) -> gateway_core::engine::error::GatewayResult<()> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    fn metrics_prometheus(&self) -> String {
        "gateway_test_connector_custom{connector=\"counting\"} 1\n".to_string()
    }

    fn health(&self) -> gateway_core::north::ConnectorHealth {
        gateway_core::north::ConnectorHealth::default()
    }

    fn is_enabled(&self) -> bool {
        true
    }
}

/// 6 个北向 feed 指标：积压批数/点数、容量、已投递批数/点数、背压次数。
#[tokio::test]
async fn metrics_expose_north_feed_counters() {
    // 容量 1：第一批入队，第二批在 `send` 入口看到剩余槽位为 0 → 记一次背压后挂起。
    let (state, tx, _rx) = mock_app_state_with_north_feed(1);
    tx.send(batch("p1"))
        .await
        .expect("接收端仍在，send 不应失败");

    let blocked = {
        let tx = tx.clone();
        tokio::spawn(async move { tx.send(batch("p2")).await })
    };
    // 容量检查在 await 之前执行，但任务调度是异步的，等计数落账再抓取。
    let started = Instant::now();
    while tx.stats().backpressure_events == 0 && started.elapsed() < Duration::from_secs(2) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let text = fetch_metrics(state).await;
    for needle in [
        "gateway_north_feed_pending_batches 1",
        "gateway_north_feed_pending_points 1",
        "gateway_north_feed_capacity_batches 1",
        "gateway_north_feed_sent_batches_total 1",
        "gateway_north_feed_sent_points_total 1",
        "gateway_north_feed_backpressure_events_total 1",
    ] {
        assert!(text.contains(needle), "缺少 {needle}\n{text}");
    }

    // 释放被背压挂起的发送任务，避免测试结束时留下挂起任务。
    blocked.abort();
}

/// 广播 Lagged 丢批：按消费端分别打标签，不能合并成一个总数。
#[tokio::test]
async fn metrics_expose_broadcast_lagged_counts_per_consumer() {
    let (state, _tx, _rx) = mock_app_state_with_north_feed(4);
    let bus = &state.south.realtime_bus;
    bus.note_lagged(BusConsumerKind::North, 3);
    bus.note_lagged(BusConsumerKind::WebSocket, 5);
    bus.note_lagged(BusConsumerKind::Alarm, 1);

    let text = fetch_metrics(state).await;
    for (consumer, value) in [("north", 3), ("websocket", 5), ("alarm", 1)] {
        let needle =
            format!("gateway_realtime_bus_lagged_batches_total{{consumer=\"{consumer}\"}} {value}");
        assert!(text.contains(&needle), "缺少 {needle}\n{text}");
    }
}

/// connector 调用量、错误、活跃状态与实现自有指标必须经 `/api/metrics` 汇总导出。
#[tokio::test]
async fn metrics_expose_connector_publish_timing_and_custom_metrics() {
    let (mut state, _unused_tx, _unused_rx) = mock_app_state_with_north_feed(4);
    let (tx, rx) = NorthFeed::channel(4);
    let dispatcher = NorthDispatcher::new(rx);
    let connector = Arc::new(CountingConnector {
        calls: AtomicUsize::new(0),
    });
    dispatcher.register_connector(connector.clone());
    Arc::get_mut(&mut state)
        .expect("mock state 应独占")
        .north
        .north_dispatcher = dispatcher.clone();

    let runner = dispatcher.clone();
    let handle = tokio::spawn(async move { runner.run().await });
    tx.send(batch("p1")).await.expect("北向入队失败");
    for _ in 0..200 {
        let metrics = dispatcher.prometheus_lines();
        if metrics.contains("gateway_north_connector_publish_calls_total{connector=\"counting\"} 1")
            && metrics.contains("gateway_north_connector_publish_active{connector=\"counting\"} 0")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let text = fetch_metrics(state).await;
    for needle in [
        "gateway_north_connector_publish_calls_total{connector=\"counting\"} 1",
        "gateway_north_connector_publish_errors_total{connector=\"counting\"} 0",
        "gateway_north_connector_publish_active{connector=\"counting\"} 0",
        "gateway_north_connector_publish_last_duration_seconds{connector=\"counting\"}",
        "gateway_test_connector_custom{connector=\"counting\"} 1",
    ] {
        assert!(text.contains(needle), "缺少 {needle}\n{text}");
    }

    dispatcher.shutdown_token().shutdown();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("dispatcher 应退出")
        .expect("dispatcher 不应 panic");
}
