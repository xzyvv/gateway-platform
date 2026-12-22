//! 会话生命周期：失败计数、会话拆除与 keepalive supervisor。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use opcua::client::Session;
use opcua::types::{
    AttributeId, NodeId, NumericRange, QualifiedName, ReadValueId, TimestampsToReturn,
};

use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use super::{
    OpcUaCollector, KEEPALIVE_INTERVAL, KEEPALIVE_MAX_CONSECUTIVE_FAILURES,
    KEEPALIVE_RESPONSE_TIMEOUT, READ_FAILURE_THRESHOLD, SERVER_STATUS_NODE_NUMERIC_ID,
};

/// `event_loop_handle` 字段的共享引用类型（与 `OpcUaCollector` 字段一致）
type EventLoopSlot = Arc<Mutex<Option<JoinHandle<opcua::types::StatusCode>>>>;

impl OpcUaCollector {
    /// C-11: 记录一次 read 成功（清零失败计数）
    pub(super) fn record_read_ok(&self) {
        self.consecutive_read_failures.store(0, Ordering::Relaxed);
    }

    /// C-14: 拆除当前 session 并标记断连（read 失败累计 / keepalive 探测失败共用）
    ///
    /// 从 `guard` 取出 `Arc<Session>` 与旧 `event_loop_handle` 后 fire-and-forget
    /// 执行「先 disconnect（此时 event loop 仍在轮询，CloseSession 才能送达）、
    /// 再 abort event loop」——只清 session 不处理 event loop 会让旧任务在重连
    /// 覆盖句柄后 detach 泄漏，持续占用 transport。`connected` 置 false，让下一次
    /// `read` / `read_batch` 惰性建链时重建 session。
    pub(super) async fn teardown_session(
        guard: &mut Option<Arc<Session>>,
        connected: &AtomicBool,
        bus_name: &str,
        reason: &str,
        event_loop_handle: &EventLoopSlot,
    ) {
        let session = guard.take();
        // 调用方持有 session 锁期间取出旧句柄：避免与随后的 connect 覆盖句柄竞争，
        // 防止清理任务误 abort 新连接的 event loop。
        let event_loop = event_loop_handle.lock().await.take();
        if session.is_some() || event_loop.is_some() {
            tokio::spawn(async move {
                if let Some(session) = session {
                    let _ = session.disconnect().await;
                }
                if let Some(handle) = event_loop {
                    handle.abort();
                }
            });
        }
        connected.store(false, Ordering::Relaxed);
        tracing::warn!(
            "opcua bus {}: session torn down ({}), marked disconnected",
            bus_name,
            reason
        );
    }

    /// C-11: 记录一次 read 失败。达到阈值时清空 session + 标记 disconnected
    /// 让外层 scheduler 触发重连。
    pub(super) async fn record_read_failure(&self) {
        let n = self
            .consecutive_read_failures
            .fetch_add(1, Ordering::Relaxed)
            + 1;
        if n >= READ_FAILURE_THRESHOLD {
            // Bug C3: 本函数由 read()/read_batch() 在「持有 session 锁」期间调用，
            // 若在此直接 lock().await 会因 tokio Mutex 非可重入而自锁死锁
            // （第 3 次连续失败时协程永久挂起、session 永不重建、永不重连）。
            // 改为后台任务 teardown：等调用方释放锁后再 take session（语义不变）。
            //
            // 防误拆竞态：失败到后台任务真正拿到锁之间，若另一路 read 已成功并清零
            // 失败计数，则不应再拆掉刚恢复的会话；任务内复核计数后再执行 teardown。
            let session_slot = self.session.clone();
            let connected = self.connected.clone();
            let bus_name = self.bus_name.clone();
            let failures = self.consecutive_read_failures.clone();
            let event_loop_handle = self.event_loop_handle.clone();
            tokio::spawn(async move {
                let mut session_guard = session_slot.lock().await;
                if failures.load(Ordering::Relaxed) < READ_FAILURE_THRESHOLD {
                    tracing::debug!(
                        "opcua bus {}: read recovered before teardown, skip session teardown",
                        bus_name
                    );
                    return;
                }
                Self::teardown_session(
                    &mut session_guard,
                    &connected,
                    &bus_name,
                    "consecutive read failures",
                    &event_loop_handle,
                )
                .await;
            });
        }
    }

    /// C-14: 启动 keepalive supervisor task
    ///
    /// 独立 task 周期性地对 ServerStatus 节点做一次轻量 Read，重置 server 端
    /// 会话计时器（OPC UA 标准会话保活）；与 read 路径共享 `session` 的
    /// Arc<Mutex>（用 try_lock 避免阻塞 read）。连续探测失败 / 超时达阈值 →
    /// 判定会话半开，清空 session 并标记断连。
    pub(super) fn spawn_keepalive_supervisor(&self) {
        // 丢弃可能存在的旧 supervisor，避免任务泄漏（重连时会被覆盖写入）
        if let Ok(mut old) = self.keepalive_handle.try_lock() {
            if let Some(handle) = old.take() {
                handle.abort();
            }
        }

        let session_slot = self.session.clone();
        let connected = self.connected.clone();
        let bus_name = self.bus_name.clone();
        let event_loop_handle = self.event_loop_handle.clone();

        let handle = crate::engine::supervision::spawn_catch_unwind(
            format!("opcua_keepalive[{}]", self.bus_name),
            async move {
                // 连续失败计数：网络抖动容忍，避免连接抖动
                let mut consecutive_failures: u32 = 0;
                loop {
                    tokio::time::sleep(KEEPALIVE_INTERVAL).await;

                    // try_lock 抢锁：抢不到说明 read / read_batch 正在使用 session，
                    // 链路活跃，本周期跳过（下一周期再尝试）
                    let mut guard = match session_slot.try_lock() {
                        Ok(g) => g,
                        Err(_) => {
                            tracing::trace!(
                                "opcua keepalive: session busy, skip cycle ({})",
                                bus_name
                            );
                            continue;
                        }
                    };

                    let session = match guard.as_ref() {
                        Some(s) => s.clone(),
                        None => {
                            // session 已被清空（disconnect / 断连判定）→ supervisor 退出
                            tracing::debug!(
                                "opcua keepalive: session gone, exiting ({})",
                                bus_name
                            );
                            return;
                        }
                    };

                    // C-14: 轻量 keepalive 探测——读标准节点 ServerStatus
                    // （ns=0;i=2256），触发一次完整 Session + SecureChannel 往返，
                    // 让 server 端会话计时器重置，避免 session_timeout 到期被
                    // server 单方面关闭
                    let probe = tokio::time::timeout(
                        KEEPALIVE_RESPONSE_TIMEOUT,
                        session.read(
                            &[keepalive_read_value_id()],
                            TimestampsToReturn::Neither,
                            0.0,
                        ),
                    )
                    .await;

                    let ok = match probe {
                        Ok(Ok(_)) => {
                            consecutive_failures = 0;
                            tracing::trace!("opcua keepalive: probe ok ({})", bus_name);
                            true
                        }
                        Ok(Err(e)) => {
                            consecutive_failures += 1;
                            tracing::warn!(
                                "opcua keepalive: probe failed ({}/{}): {} ({})",
                                consecutive_failures,
                                KEEPALIVE_MAX_CONSECUTIVE_FAILURES,
                                e,
                                bus_name
                            );
                            false
                        }
                        Err(_timeout) => {
                            consecutive_failures += 1;
                            tracing::warn!(
                                "opcua keepalive: probe timeout ({}/{}): {}",
                                consecutive_failures,
                                KEEPALIVE_MAX_CONSECUTIVE_FAILURES,
                                bus_name
                            );
                            false
                        }
                    };

                    if !ok && consecutive_failures >= KEEPALIVE_MAX_CONSECUTIVE_FAILURES {
                        // 连续多次失败：判定会话半开，清空 session + 标记断连，
                        // 下次 read 惰性建链时重建（supervisor 本轮退出）
                        Self::teardown_session(
                            &mut guard,
                            &connected,
                            &bus_name,
                            "keepalive probe failures",
                            &event_loop_handle,
                        )
                        .await;
                        return;
                    }

                    drop(guard);
                }
            },
        );

        if let Ok(mut h) = self.keepalive_handle.try_lock() {
            *h = Some(handle);
        } else {
            // 极端情况：调用方在持锁时调 spawn（实际不可能）——直接 abort 防泄漏
            handle.abort();
        }
    }
}

/// C-14: 构造 keepalive 探测的 ReadValueId（标准 ServerStatus 节点 ns=0;i=2256）
pub(crate) fn keepalive_read_value_id() -> ReadValueId {
    ReadValueId {
        node_id: NodeId::new(0u16, SERVER_STATUS_NODE_NUMERIC_ID),
        attribute_id: AttributeId::Value as u32,
        index_range: NumericRange::default(),
        data_encoding: QualifiedName::null(),
    }
}
