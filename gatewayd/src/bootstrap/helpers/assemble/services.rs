//! 报警引擎与 MQTT 透传模式的启动（含停机句柄透传）。
//!
//! 从 `assemble.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use tracing::info;

use gateway_core::engine::metrics::Metrics;
use gateway_core::engine::supervision::spawn_supervised;
use gateway_core::north::server::MqttPacketPassthrough;

use super::super::super::{CollectionChain, NorthProcessing};

/// 启动报警引擎（Step 13d）：限值报警 + MQTT 上报。
///
/// 仅当至少一个点位配置了 alarm_high/alarm_low 时才 spawn；否则跳过。
///
/// r73-SD1：返回 (AlarmEngine, run 循环 JoinHandle)，供 graceful_shutdown
/// 先 stop 再 await —— 旧实现句柄被丢弃且无停机接口，报警引擎在整个停机窗口
/// 内仍持续评估并向已停的 MQTT 上报。
pub(crate) fn start_alarm_engine(
    chain: &CollectionChain,
    north: &NorthProcessing,
    config: &gateway_core::config::GatewayConfig,
    mqtt_topic: &str,
    metrics: Arc<Metrics>,
) -> (
    Option<Arc<gateway_core::engine::alarm::AlarmEngine>>,
    Option<tokio::task::JoinHandle<()>>,
) {
    use gateway_core::engine::alarm::AlarmEngine;
    // 可配置报警规则（alarm_rules）：把规则编译为后端 point_id 映射并注入全局规则引擎
    let compiled = gateway_core::engine::alarm_rules::compile_rules(
        &config.alarm_rules,
        &chain.expanded_points,
        config,
    );
    gateway_core::engine::alarm_rules::set_compiled_rules(compiled);
    let alarm_points: Vec<_> = chain
        .expanded_points
        .iter()
        .filter(|p| p.alarm_high.is_some() || p.alarm_low.is_some())
        .cloned()
        .collect();
    let alarm_count = alarm_points.len();
    let rule_count = config.alarm_rules.len();
    // 即使当前没有点级阈值/规则也启动引擎：配置通过 API 热更后新增的规则需要引擎已在
    // 消费 RealtimeBus 才能立即生效（避免「保存成功但规则不评估」）。
    let _ = (alarm_count, rule_count);
    {
        // 依赖倒置：报警引擎只认 `AlarmPublisher` 契约，MQTT 是它当前的实现方。
        // 这里是唯一的"实现 → 契约"装配点，引擎侧不感知 MQTT。
        let alarm_publisher: Option<
            std::sync::Arc<dyn gateway_core::engine::ports::AlarmPublisher>,
        > = north
            .mqtt
            .clone()
            .map(|m| m as std::sync::Arc<dyn gateway_core::engine::ports::AlarmPublisher>);
        let alarm_engine = std::sync::Arc::new(AlarmEngine::new(
            alarm_points,
            alarm_publisher,
            mqtt_topic.to_string(),
            Some(metrics),
        ));
        let bus = north.realtime_bus.clone();
        let engine_for_run = alarm_engine.clone();
        let handle = spawn_supervised("alarm_engine", move || {
            let engine = engine_for_run.clone();
            let bus = bus.clone();
            async move {
                engine.run(bus).await;
            }
        });
        info!(
            "alarm engine started: {} threshold point(s), {} configured rule(s)",
            alarm_count, rule_count
        );
        (Some(alarm_engine), Some(handle))
    }
}

/// 启动 MQTT 透传模式（Step 13e）：服务器通过 MQTT 下发原始报文，网关转发到设备并回传响应。
///
/// r73-SD1：返回 (MqttPacketPassthrough, run 循环 JoinHandle)，供 graceful_shutdown
/// 先 stop 再 await。
pub(crate) fn start_passthrough_mode(
    passthrough_manager: &Option<Arc<MqttPacketPassthrough>>,
    mqtt_topic: &str,
) -> (
    Option<Arc<MqttPacketPassthrough>>,
    Option<tokio::task::JoinHandle<()>>,
) {
    if let Some(passthrough) = passthrough_manager.clone() {
        let pt_for_run = passthrough.clone();
        let handle = spawn_supervised("passthrough_manager", move || {
            let pt = pt_for_run.clone();
            async move {
                pt.run().await;
            }
        });
        info!(
            "passthrough mode enabled (in={}/passthrough/in, out={}/passthrough/out)",
            mqtt_topic, mqtt_topic
        );
        (Some(passthrough), Some(handle))
    } else {
        info!("passthrough mode skipped: mqtt disabled");
        (None, None)
    }
}
