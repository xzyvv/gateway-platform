//! OPC UA Client 采集器
//!
//! 作为 OPC UA Client 连接到第三方 OPC UA Server，读取变量值。
//! 使用 async-opcua 的 client 特性，支持匿名 / 用户名密码 / 客户端证书认证
//! （P0-3），以及 None / Basic256Sha256 安全策略。
//!
//! 配置：
//! - bus.tcp_addr: OPC UA Server 端点，如 "opc.tcp://192.168.1.100:4840"
//! - bus.opcua: 认证与安全策略（缺省 = 匿名 + None 明文，兼容存量配置）
//! - point.address: Node ID，如 "ns=2;s=Temperature" 或 "ns=2;i=1001"
//!
//! 模块结构（C24 行数预算，行为不变）：
//! - `frames`：NodeId 解析 / DataValue 值提取等协议辅助函数
//! - `auth`：P0-3 认证 / 安全策略映射
//! - `quality`：读结果质量判定与批量回填（纯函数）
//! - `lifecycle`：会话拆除、失败计数与 keepalive supervisor
//! - `collector`：`Collector` 实现（建链 / 断开 / 单点 / 批量 / 诊断）
//! - `tests`：单元测试
//!
//! C-11 修复：长连接 keepalive + 半开连接检测
//!
//! 旧实现：
//! 1. `is_connected` 直接读 `AtomicBool`，但 `read` 失败时不会更新它
//! 2. event_loop_handle 在 disconnect 时直接 abort，**不 await 返回的 StatusCode**
//!    ——server 单方面关闭时 event loop 正常完成（StatusCode=Bad）但我们丢失信号
//! 3. 没有主动健康探测，server 半开（TCP 通但 OPC UA 层死）永远不被发现
//!
//! 修复策略（async-opcua 0.19 库自身不发 keepalive，靠 Subscription 探测
//! ServerStatus 实现 OPC UA 标准 keepalive 协议；本实现选择更轻的"read 失败
//! 累计"机制）：
//! 0. `read` / `read_batch` 入口惰性建链（生产路径不调 `Collector::connect`，
//!    同 mc 模块背景）——既是首连入口，也是失败计数判定断连后的重建入口
//! 1. `read` / `read_batch` 失败时累加 `consecutive_read_failures` 计数
//! 2. 计数达到阈值（READ_FAILURE_THRESHOLD = 3）→ 标记 `connected=false` +
//!    清空 session（让外层 supervisor 触发重连）
//! 3. `read` 成功时计数清零
//!
//! 为什么不监听 event_loop_handle 完成？
//! JoinHandle 不可 Arc 共享（await 需要 &mut），move 进 watchdog 后
//! `self.event_loop_handle` 为 None，disconnect 时 abort 失效。
//! 工程上更稳的做法：让 read 失败计数驱动状态切换——read 本身就是
//! 与 server 真实通信的探测器；event loop 完成导致的下一次 read 失败
//! 会被同一计数器捕获。
//!
//! C-14 修复：会话 keepalive（OPC UA 标准会话保活）
//!
//! 旧实现（C-11）只有"read 失败累计"这种**被动**探测：只要外层调度没有触发
//! read（例如点位表为空、采集周期很长、或本总线暂时没有采集任务），server 端
//! 的会话计时器到期后就会**单方面关闭 Session**，而本地 `connected` 仍为 true，
//! 直到下一次 read 才暴露——这期间的数据全部丢失，最长可达一个采集周期。
//!
//! 修复策略（镜像 IEC 104 C-12）：
//! 1. `connect` 成功后启动独立 keepalive supervisor（spawn_catch_unwind 包装）
//! 2. supervisor 每 KEEPALIVE_INTERVAL 主动 Read 标准节点 ServerStatus
//!    （ns=0;i=2256）——一次轻量往返即重置 server 端会话计时器，实现 OPC UA
//!    标准的"会话保活"
//! 3. 与 read 共享同一把 session Mutex，用 `try_lock` 抢锁（抢不到说明 read
//!    正在使用 session、链路活跃，跳过本周期），避免阻塞采集路径
//! 4. 单次探测加超时上限；连续失败达 KEEPALIVE_MAX_CONSECUTIVE_FAILURES
//!    （容忍网络抖动）→ 清空 session + 标记 `connected=false`
//! 5. `read` / `read_batch` 入口惰性建链（C-11 已具备）：判定断连后的下一次
//!    调用自动重建 session 并重启 supervisor
//! 6. `disconnect` 先停 supervisor 再拆 session

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use opcua::client::Session;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::config::OpcUaClientConfig;

mod auth;
mod collector;
mod frames;
mod lifecycle;
mod quality;
mod write;

#[cfg(test)]
mod tests;

#[allow(unused_imports)] // 测试模块经 `use super::*` 消费
pub(crate) use lifecycle::keepalive_read_value_id;

// 测试模块经 `use super::*` 消费的协议/模型类型与辅助函数。
#[cfg(test)]
pub(crate) use crate::config::PointConfig;
#[cfg(test)]
pub(crate) use crate::engine::metrics::CollectErrorCode;
#[cfg(test)]
pub(crate) use crate::engine::model::DataPoint;
#[cfg(test)]
pub(crate) use crate::engine::model::Quality;
#[cfg(test)]
pub(crate) use crate::south::protocol::{Collector, CollectorError, CollectorResult};
#[cfg(test)]
pub(crate) use frames::{extract_value, parse_node_id};
#[cfg(test)]
pub(crate) use opcua::types::{DataValue, StatusCode};
#[allow(unused_imports)] // 测试模块经 `use super::*` 消费
pub(crate) use quality::{
    fill_batch_results, quality_from_status, rejected_status, status_quality_reason,
};
#[cfg(test)]
pub(crate) use write::{
    encode_write_variant, encode_write_variant_for_type, map_write_status, prepare_write_raw_value,
    write_cache_key, write_status_error, write_type_of_data_type_id, write_type_of_node_id,
    write_type_of_point_data_type, WriteType,
};

/// C-11: 连续 read 失败阈值（达到后标记 connected=false 让外层重连）
pub(crate) const READ_FAILURE_THRESHOLD: u32 = 3;

/// C-14: 向 server 请求的 OPC UA Session 超时（毫秒）。
/// server 端在此时间内未收到本端任何请求即单方面关闭会话——
/// keepalive 周期必须显著小于该值。
///
/// NB-08：该值必须**严格大于** keepalive 最坏判定窗口
/// （`KEEPALIVE_WORST_CASE_DETECT_MS`），否则会出现「服务端已按会话超时关会话、
/// 本端探测次数还没攒够」，页面一直显示「连接中」。取 20s 对 16s 窗口留 4s 余量。
pub(crate) const SESSION_TIMEOUT_MS: u32 = 20_000;

/// C-14: keepalive 探测周期（毫秒）。必须小于 SESSION_TIMEOUT_MS。
const KEEPALIVE_INTERVAL_MS: u32 = 5_000;

/// C-14: 单次 keepalive 探测响应等待上限（毫秒）。必须小于探测周期。
const KEEPALIVE_RESPONSE_TIMEOUT_MS: u32 = 3_000;

/// C-14: keepalive 探测周期
pub(crate) const KEEPALIVE_INTERVAL: Duration = Duration::from_millis(KEEPALIVE_INTERVAL_MS as u64);

/// C-14: 单次 keepalive 探测响应等待上限
pub(crate) const KEEPALIVE_RESPONSE_TIMEOUT: Duration =
    Duration::from_millis(KEEPALIVE_RESPONSE_TIMEOUT_MS as u64);

/// C-14: 连续探测失败容忍次数（避免网络抖动导致连接抖动）
pub(crate) const KEEPALIVE_MAX_CONSECUTIVE_FAILURES: u32 = 2;

/// C-14 / NB-08: 从最近一次真实通信到判定「会话已断」的最坏耗时（毫秒）。
///
/// 单个探测周期的耗时上限 = 探测周期 + 单次响应等待上限（探测超时后再进入
/// 下一个 sleep），连续失败达阈值才拆会话，故：
/// `阈值 × (探测周期 + 响应等待上限)`。该窗口必须严格小于 `SESSION_TIMEOUT_MS`，
/// 保证「本端先判出断连」而不是「服务端先按会话超时关掉、本端仍显示连接中」。
///
/// 仅用于测试锁定上述契约，不参与运行时计算。
#[cfg(test)]
pub(crate) const KEEPALIVE_WORST_CASE_DETECT_MS: u32 =
    (KEEPALIVE_INTERVAL_MS + KEEPALIVE_RESPONSE_TIMEOUT_MS) * KEEPALIVE_MAX_CONSECUTIVE_FAILURES;

/// C-14: keepalive 探测节点——OPC UA 标准 ServerStatus（ns=0;i=2256）
pub(crate) const SERVER_STATUS_NODE_NUMERIC_ID: u32 = 2256;

/// OPC UA Client 采集器
pub struct OpcUaCollector {
    endpoint: String,
    /// P0-3: 认证/安全配置；`None` = 历史匿名 + None 明文行为
    auth: Option<OpcUaClientConfig>,
    /// C-14: session 用 Arc<Mutex<...>> 包装，让 keepalive supervisor 与 read 共享所有权
    session: Arc<Mutex<Option<Arc<Session>>>>,
    /// 用 `Arc<Mutex<...>>` 包装，使 `teardown_session` 能从后台任务/keepalive
    /// 一并取出并 abort 旧 event loop，避免重连时覆盖句柄导致任务泄漏。
    event_loop_handle: Arc<Mutex<Option<JoinHandle<opcua::types::StatusCode>>>>,
    /// C-14: keepalive supervisor task 句柄
    keepalive_handle: Mutex<Option<JoinHandle<()>>>,
    bus_name: String,
    /// C-14: 用 Arc<AtomicBool> 让 supervisor 能独立观测 / 改写连接状态
    connected: Arc<AtomicBool>,
    /// C-11: 连续 read 失败计数（达到阈值 → 标记断连）
    ///
    /// 用 `Arc` 包装让延迟 teardown 任务在真正拆会话前复核计数——若期间已有 read
    /// 成功（计数被清零），不得把刚恢复的会话误拆。
    consecutive_read_failures: Arc<AtomicU32>,
    /// G-08: 指标句柄（工厂注入；写结果未知统一计入 gateway_bus_write_uncertain_total）
    metrics: Option<Arc<crate::engine::metrics::Metrics>>,
    /// 写入类型缓存（点位地址 → 推断出的 WriteType）：避免每次写都在 session 锁内
    /// 预读 Value/DataType；类型不匹配/被拒或断链时失效，下次写重新推断。
    write_types: Mutex<HashMap<String, write::WriteType>>,
}

impl OpcUaCollector {
    /// 历史入口：匿名 + None 明文端点（存量配置 / 测试使用）
    pub fn new(endpoint: String, bus_name: String) -> Self {
        Self::with_auth(endpoint, bus_name, None)
    }

    /// P0-3: 带认证配置的构造入口（opcua 采集器工厂使用）
    pub fn with_auth(endpoint: String, bus_name: String, auth: Option<OpcUaClientConfig>) -> Self {
        Self {
            endpoint,
            auth,
            session: Arc::new(Mutex::new(None)),
            event_loop_handle: Arc::new(Mutex::new(None)),
            keepalive_handle: Mutex::new(None),
            bus_name,
            connected: Arc::new(AtomicBool::new(false)),
            consecutive_read_failures: Arc::new(AtomicU32::new(0)),
            metrics: None,
            write_types: Mutex::new(HashMap::new()),
        }
    }

    /// 注入指标句柄（生产路径：`registry::factories::create_opcua`）。
    pub fn with_metrics(mut self, metrics: Arc<crate::engine::metrics::Metrics>) -> Self {
        self.metrics = Some(metrics);
        self
    }
}

/// 修复(审查#B4)：热重载整体替换 `collectors` 时不会调用 `disconnect()`，
/// 若不在此收尾，keepalive supervisor 与 OPC UA event loop 会继续运行、session
/// 一直挂着——旧连接不释放且任务泄漏（每次热重载都堆积一份）。
/// Drop 中不能 await，故把收尾交给后台任务。
///
/// 修复(审查#B4-b)：**不能先 abort event loop 再交后台任务 disconnect**。
/// async-opcua 的请求只有 event loop 被轮询时才会经 transport 写出
/// （session/event_loop.rs：event loop drives the client），event loop 一旦 abort，
/// 后台 `session.disconnect()` 里的 CloseSession 永远到不了服务端，服务端会话
/// 只能等 session_timeout 到期才释放。
/// 故把 event loop 句柄一并交给后台任务：**先 await disconnect（此时 loop 仍存活、
/// CloseSession 可送达），完成后再 abort event loop**；无 session 时直接 abort
/// event loop 防泄漏。Drop 本身仍不阻塞。
impl Drop for OpcUaCollector {
    fn drop(&mut self) {
        // keepalive 只做探测、与通道收发无关，可立即 abort
        if let Ok(mut h) = self.keepalive_handle.try_lock() {
            if let Some(handle) = h.take() {
                handle.abort();
            }
        }
        self.connected.store(false, Ordering::Relaxed);

        // event loop 与 session 一并取出，交给后台任务「先断开、后停 loop」
        let event_loop_handle = self
            .event_loop_handle
            .try_lock()
            .ok()
            .and_then(|mut h| h.take());
        // 尽力断开：若 session 正被 read 占用（try_lock 失败）则跳过——此时
        // Arc<Session> 会随最后一个持有者释放而 drop，底层 TCP 连接随之关闭。
        let session = self
            .session
            .try_lock()
            .ok()
            .and_then(|mut guard| guard.take());

        match (session, event_loop_handle) {
            (Some(session), el) => {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        // 此刻 event loop 仍在运行，CloseSession 才能送达服务端
                        let _ = session.disconnect().await;
                        // 断开完成后再停 event loop（避免任务泄漏）
                        if let Some(handle) = el {
                            handle.abort();
                        }
                    });
                } else if let Some(handle) = el {
                    // 无运行时无法异步断开：至少停掉 event loop 防泄漏
                    handle.abort();
                }
            }
            (None, Some(handle)) => handle.abort(),
            (None, None) => {}
        }
    }
}
