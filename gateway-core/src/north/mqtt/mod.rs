//! MQTT 客户端（§6）
//!
//! - MQTT 3.1.1 / 5.0 双协议（协议适配层见 `protocol`），上行 QoS 可配（0 / 1 / 2）
//! - 每 publish_interval 秒批量上传（JSON 数组）
//! - 断线指数退避自动重连：1s → 2s → 5s → 10s → 30s
//! - 重连期间数据继续入 SQLite 队列，恢复后按 ID 顺序补传
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：常量、客户端结构体、NorthConnector 适配
//! - `ack`：PubAck 槽位登记 / 对账、断连与 ConnAck 收尾、关停等待
//! - `replay`：outbox 分页重放与队列确认汇合
//! - `outbox_writer`：outbox 异步写入器（命令通道 + 批量持久化）

pub mod broker;
pub mod outbox;

pub use outbox::{OutboxStore, OutgoingMsg};

mod ack;
mod alarm_outbox;
mod alarm_publisher;
mod command;
mod connection;
mod event_loop;
mod event_loop_inputs;
mod outbox_writer;
mod payload;
mod protocol;
mod publish;
mod replay;
mod state;
mod status;

#[cfg(test)]
mod tests;

pub(crate) use ack::*;
pub(crate) use command::{command_worker_loop, CommandProcessor, COMMAND_CHANNEL_CAPACITY};
pub use command::{
    CommandHealth, CommandResponse, CommandResultItem, PointWriteExecutor,
    MAX_COMMAND_PAYLOAD_BYTES, SUPPORTED_COMMAND_OPERATIONS, SUPPORTED_COMMAND_VERSIONS,
};
pub(crate) use outbox_writer::{outbox_writer_loop, OutboxCmd};
pub(crate) use protocol::{ClientHandle, EventLoopHandle, MqttEvent};
#[cfg(test)]
pub(crate) use replay::replay_ack_converged;
pub(crate) use replay::{replay_pending_outbox, ReplayHandles};
pub(crate) use state::record_circuit_failure_shared;

// 子模块通过 `use super::*` 共享这些基础类型。
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use rumqttc::{LastWill, MqttOptions, QoS, Transport};
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex, Notify};
use tokio::task::JoinHandle;

use crate::config::MqttConfig;
use crate::crypto::cert::CertPair;
use crate::engine::error::GatewayResult;
use crate::queue::DataQueue;

/// 断路器：连续失败超过此阈值则断开
const CIRCUIT_FAILURE_THRESHOLD: u32 = 5;
/// 断路器：断开后此时间内拒绝所有 publish
const CIRCUIT_COOLDOWN_SECS: u64 = 30;

/// 断路器冷却计时用的单调时钟（秒，自进程启动起算）。
///
/// 不用 `SystemTime`（挂钟）：NTP / 手动校时把系统时钟**往回**拨后
/// `now < opened_at`，`circuit_cooldown_active` 的饱和减法恒得 `elapsed = 0`
/// → 恒判「冷却中」→ `circuit_open` 的唯一清除点（`publish_batch` 半开分支）
/// 永不执行，断路器**永久卡死**：MQTT 上行静默停摆且故障态自我维持，数据一路
/// 积压到队列按 `max_rows` 淘汰（淘汰未送达行 = 真实数据丢失）。
///
/// 与 `platform::hardware_watchdog::mono_millis` / `engine::monitor::heartbeat`
/// 口径统一——那两处已因同类挂钟问题改用 `Instant`。
pub(super) fn mono_secs() -> u64 {
    mono_start().elapsed().as_secs()
}

/// 令牌桶补充计时用的单调时钟（毫秒，自进程启动起算）。
///
/// 与 [`mono_secs`] 共用同一个锚点 [`mono_start`]，只是单位不同：令牌桶补充量按
/// `rate * elapsed_ms / 1000` 计算，需要毫秒精度。不用挂钟的理由同 [`mono_secs`]：
/// 时钟回拨后 `now_ms < last_refill` → `token_bucket_refill` 的 `elapsed_ms` 饱和为
/// 0 且 `last_refill` 永不更新 → 令牌耗尽后不再补充 → `rate_available` 恒 0 →
/// `publish_batch` 恒 `Throttled`，MQTT 上行静默停摆直到队列按 `max_rows` 淘汰数据。
pub(super) fn mono_millis() -> u64 {
    mono_start().elapsed().as_millis() as u64
}

/// 单调钟锚点（进程启动时刻），`mono_secs` / `mono_millis` 共用，保证两个口径的
/// 时间差可比。
fn mono_start() -> std::time::Instant {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    *START.get_or_init(std::time::Instant::now)
}

/// C-6 修复：并发 publish 数量上限。
///
/// rumqttc 0.24 的 `AsyncClient::publish` 不返回 packet_id（pkid），`Incoming::PubAck`
/// 字段也不对外暴露（只导出 `Incoming` type alias 隐藏内部），所以无法用
/// `HashMap<u16, oneshot::Sender>` 做严格 pkid→sender 映射。旧实现基于
/// "rumqttc QoS1 保序 → push_back/pop_front FIFO 严格成立" 的假设，但
/// `MAX_CONCURRENT_PUBLISH = 4` 时多个 publish 并发 in-flight，**PubAck
/// 到达顺序由 broker 决定，不一定等于 push_back 顺序**——一旦乱序，错误的
/// sender 会被错误地 signal，触发：
/// 1. 数据未真正出队却误释放（重复上报），或
/// 2. 已 ack 的 sender 永远等不到自己的 ack（pending_ack 队列堆积）。
///
/// 工程上唯一不依赖 pkid 的可靠方案是 **publish 串行**：一次只允许一个
/// publish 在飞，FIFO 严格成立。代价是单次 publish 间隔内的吞吐降低到 1，
/// 但 publish 路径还有 dequeue + build_payload + maybe_compress 等 CPU 密集
/// 步骤，串行后端到端延迟可控。如未来升级到能拿 pkid 的 rumqttc 版本（或
/// 切换到 mqttv5 类型化 PubAck），可恢复并发并改用 HashMap 映射。
const MAX_CONCURRENT_PUBLISH: usize = 1;

/// MQTT 上传客户端
pub struct MqttClient {
    client: ClientHandle,
    queue: Arc<DataQueue>,
    config: MqttConfig,
    shutdown: Arc<Notify>,

    /// r48-MQTT1：关停标志。`stop()` 先置位再 `notify_waiters()`；两个后台任务
    /// （事件循环 / 发布循环）统一走 [`wait_shutdown`]，先 `enable()` 注册 waiter
    /// 再复查标志，消除纯 `notify_waiters()` 在无 waiter 挂起时通知丢失导致的漏停。
    stopping: Arc<std::sync::atomic::AtomicBool>,

    /// 待确认的发布：收到 PubAck 时 signal，publish_batch 据此删除队列数据。
    /// 类型与设计不变量见 `PendingAckSlot` / `PendingAckQueue` 的文档注释。
    pending_ack: PendingAckQueue,

    /// P1-4：孤儿 PubAck 计数。超时/失败路径按 ack_id 移除槽位时递增
    /// （publish 可能已发出、PubAck 迟到）；事件循环 `reconcile_puback`
    /// 用它对账迟到的 PubAck，防止其偷走 FIFO 头部槽位。
    orphan_acks: Arc<std::sync::atomic::AtomicU64>,

    /// P1-4：槽位 ack_id 生成器（进程内唯一递增）。
    ack_id_gen: Arc<std::sync::atomic::AtomicU64>,

    /// MQTT 连接状态（供健康检查使用）
    connected: Arc<std::sync::atomic::AtomicBool>,

    /// 最近一次连接失败/断开原因（ConnAck 成功后清空）；供运行状态页展示，
    /// 让「已保存但 Broker 暂不可达」有明确原因而不是笼统的未连接。
    last_conn_error: Arc<parking_lot::RwLock<Option<String>>>,

    /// 事件循环 task 句柄（用于 stop 时等待退出）
    eventloop_handle: parking_lot::Mutex<Option<JoinHandle<()>>>,

    /// 发布循环 task 句柄
    publish_handle: parking_lot::Mutex<Option<JoinHandle<()>>>,

    /// 断点续传令牌桶：当前可用令牌数
    rate_tokens: std::sync::atomic::AtomicU64,

    /// 上次补充令牌的时间戳（ms，单调钟，见 [`mono_millis`]）
    rate_last_refill: std::sync::atomic::AtomicU64,

    /// QoS1 持久化 outbox（可选，启用后未确认消息持久化到 SQLite）
    outbox: Option<Arc<AsyncMutex<OutboxStore>>>,

    /// 断路器：连续失败计数（Arc 共享给事件循环的 outbox replay 路径）
    circuit_failures: Arc<std::sync::atomic::AtomicU32>,
    /// 断路器：是否处于断开状态（拒绝 publish）
    circuit_open: Arc<std::sync::atomic::AtomicBool>,
    /// 断路器：上次断开时间戳（ms），用于冷却后自动重置
    circuit_opened_at: Arc<std::sync::atomic::AtomicU64>,

    /// publish 串行信号量（permit=1，见 MAX_CONCURRENT_PUBLISH）。
    /// Arc 包装以便事件循环 task 共享（replay 路径同样遵守串行）。
    publish_semaphore: Arc<tokio::sync::Semaphore>,
    /// P3: outbox 异步写入器命令通道（解耦 publish 路径与锁竞争）
    outbox_cmd_tx: arc_swap::ArcSwapOption<mpsc::Sender<OutboxCmd>>,
    /// P3: outbox 写入器 task 句柄
    outbox_writer_handle: parking_lot::Mutex<Option<JoinHandle<()>>>,

    /// 1.2: 注入的指标实例（替代全局 metrics::get()）
    metrics: Arc<crate::engine::metrics::Metrics>,

    /// 北向 JSON 报文元数据快照：网关标识、可选字段开关、设备/测点名与单位。
    /// 启动/热重载配置或模板点位展开变化时由 `set_payload_meta` / `refresh_payload_points` 更新。
    payload_meta: parking_lot::RwLock<crate::north::payload::PayloadMeta>,

    /// 设备报文自增序号（`seq` 字段，区分实时值 / 补传）。
    payload_seq: std::sync::atomic::AtomicU64,

    /// 报警 outbox 唤醒信号：报警事件入队后立即唤醒发布循环排空报警通道
    /// （独立于数据面 urgent/periodic 唤醒，不提前发送周期数据）。
    alarm_notify: Arc<Notify>,

    /// 反向控制指令处理器（事件循环 worker 与本地调试接口共用）。
    command: Arc<CommandProcessor>,
    /// 指令 worker 接收端（start() 时取出并启动 worker）。
    command_rx: parking_lot::Mutex<Option<mpsc::Receiver<Vec<u8>>>>,
    /// 指令 worker task 句柄。
    command_handle: parking_lot::Mutex<Option<JoinHandle<()>>>,
    /// 指令主题当前是否订阅成功（健康状态展示，收到 SUBACK 后更新）。
    command_subscribed: Arc<std::sync::atomic::AtomicBool>,
    /// 指令主题订阅失败原因（Broker 拒绝 SUBACK 或订阅请求发送失败）。
    command_subscribe_error: Arc<parking_lot::RwLock<Option<String>>>,
}

use broker::{parse_broker, BrokerScheme};

// MQTT 由 publish_loop 独立从 DataQueue 出队，不属于 NorthFeed 数据面。
// 仅实现健康状态源，从类型上防止误注册后出现空 publish_batch 或二次入队。
impl crate::north::NorthStatusSource for MqttClient {
    fn name(&self) -> &str {
        "mqtt"
    }

    fn health(&self) -> crate::north::ConnectorHealth {
        crate::north::ConnectorHealth {
            connected: self.is_connected(),
            last_error: self.last_error(),
        }
    }

    fn is_enabled(&self) -> bool {
        self.config.enabled
    }
}
