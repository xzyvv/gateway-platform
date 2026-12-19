//! MqttClient 状态访问与变更（从 client.rs 拆出）
//!
//! 纯状态方法：配置查询、点位配置注入、模板编译缓存、断路器状态、连接状态。
//! 这些方法不直接触发 I/O，只读写 MqttClient 内部原子 / 锁字段。

use std::time::Duration;

use super::*;

impl MqttClient {
    /// 获取 MQTT 配置引用
    pub fn config(&self) -> &MqttConfig {
        &self.config
    }

    /// 记录断路器失败：连续失败超过阈值则断开
    pub(crate) fn record_circuit_failure(&self) {
        let failures = self
            .circuit_failures
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        if failures >= CIRCUIT_FAILURE_THRESHOLD
            && !self.circuit_open.load(std::sync::atomic::Ordering::Relaxed)
        {
            self.circuit_open
                .store(true, std::sync::atomic::Ordering::Relaxed);
            // 单调钟：挂钟回拨会让冷却判定恒为真 → 断路器永久卡死（见 mono_secs）。
            self.circuit_opened_at
                .store(super::mono_secs(), std::sync::atomic::Ordering::Relaxed);
            tracing::error!(
                "mqtt circuit breaker opened after {} consecutive failures, cooldown {}s",
                failures,
                CIRCUIT_COOLDOWN_SECS
            );
        }
    }

    /// 断路器是否处于断开状态（供健康检查使用）
    pub fn is_circuit_open(&self) -> bool {
        self.circuit_open.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// MQTT 是否已连接
    pub fn is_connected(&self) -> bool {
        // Bug 54: connected 是 Arc<AtomicBool>，共享给事件循环
        self.connected.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// 等待客户端连接成功（收到 ConnAck Success）。
    ///
    /// 用于热重载场景：在替换旧客户端前确认新客户端已连上 broker，
    /// 避免新客户端连不上时旧客户端已被停掉导致上报中断。
    ///
    /// 轮询间隔 100ms，超时返回 false。
    pub async fn wait_connected(&self, timeout: Duration) -> bool {
        if self.is_connected() {
            return true;
        }
        let start = std::time::Instant::now();
        loop {
            if self.is_connected() {
                return true;
            }
            if start.elapsed() >= timeout {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}
