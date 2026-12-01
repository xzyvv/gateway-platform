//! MQTT QoS1 持久化 Outbox（T2.2）
//!
//! 解决问题：当前 MQTT 投递在网络抖动 / broker 重启场景下，
//! 未确认消息可能在 in_flight 超时后丢失。
//!
//! 设计：
//! - 出站消息先写 outbox 表（同步持久化），再投递
//! - 收到 PUBACK → mark_acked → 定期清理
//! - 进程启动时 replay_pending → 重发未确认消息
//! - 与现有 DataQueue.in_flight 集成：outbox_id = DataPoint.id
//!
//! 表结构：
//! ```sql
//! CREATE TABLE mqtt_outbox (
//!     id INTEGER PRIMARY KEY,
//!     data_id INTEGER NOT NULL,      -- 关联 DataPoint.id
//!     topic TEXT NOT NULL,
//!     payload BLOB NOT NULL,
//!     qos INTEGER NOT NULL,           -- 1
//!     created_at INTEGER NOT NULL,    -- ms epoch
//!     last_attempt_at INTEGER,        -- 最近一次发送时间
//!     attempt_count INTEGER NOT NULL DEFAULT 0,
//!     status INTEGER NOT NULL         -- 0=pending, 1=acked
//! );
//! ```
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：类型定义、打开 / 建表、时间与 blob 编解码工具
//! - `persist`：写入、确认、删除、尝试计数
//! - `dead_letter`：死信留档、查询、重投与清理
//! - `replay`：待发分页读取、容量回收、replay 游标、待发计数

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;

use crate::engine::error::{GatewayError, GatewayResult};

/// 待发送消息
#[derive(Debug, Clone)]
pub struct OutgoingMsg {
    pub data_id: i64,
    pub data_ids: Vec<i64>,
    /// MQTT: topic; HTTP: target URL
    pub topic: String,
    pub payload: Vec<u8>,
    pub qos: u8,
    /// 协议标识："mqtt" 或 "http"
    pub protocol: String,
}

/// Outbox 存储模式
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutboxMode {
    /// 持久化到磁盘文件（正常模式）
    Sqlite,
    /// Bug-N1 (fix)：降级到 `:memory:` 仅内存模式。
    ///
    /// 由 `OutboxStore::open` 在 sqlite 文件 open / 创建表失败时自动启用，
    /// 进程崩溃时内存 outbox 消息全部丢失——但 MQTT / Webhook / Kafka 仍能
    /// 上报当前进程采集到的数据，不会"全栈坍塌"。
    Memory,
}

/// 死信记录（对外 DTO）。
///
/// 只暴露摘要与 payload 预览，不把完整 payload 带出存储层：
/// 列表接口若一次返回几十条几十 KB 的 payload，现场 4G 链路会直接卡死。
/// 需要原件时走「重投」（重新进入 outbox 发送），而不是读取。
#[derive(Debug, Clone, serde::Serialize)]
pub struct DeadLetterRecord {
    pub id: i64,
    pub protocol: String,
    pub data_id: i64,
    pub topic: String,
    /// 原始 payload 字节数
    pub payload_len: i64,
    /// payload 前 512 字节的可读预览（文本原样，二进制转 hex），仅供人工判断内容
    pub payload_preview: String,
    pub qos: i32,
    /// 消息最初进入 outbox 的时间
    pub created_at: i64,
    /// 判定为死信的时间
    pub failed_at: i64,
    /// 失败前已尝试次数
    pub attempt_count: i32,
    /// 死信原因（如 `http_404` / `http_401` / `retry_exhausted`）
    pub reason: String,
    /// 若曾重投过，记录重投时间
    pub replayed_at: Option<i64>,
}

/// D5：死信 payload 预览的渲染规则（`PREVIEW_BYTES` / `payload_preview`）。
mod preview;

mod dead_letter;
mod persist;
mod replay;

#[cfg(test)]
use preview::payload_preview;

/// Outbox 存储
pub struct OutboxStore {
    conn: Connection,
    mode: OutboxMode,
}

impl OutboxStore {
    /// 打开（自动建表）。
    ///
    /// Bug-N1 (fix)：
    ///
    /// 旧实现 open 失败时直接返回 `Err`——上层 bootstrap 收到错误后**禁用整个北向通道**
    /// （warn + NorthConnector::register 不调用），所有数据上报停止。工业现场若
    /// outbox 文件被运维误删 / 目录权限异常 / 磁盘临时满，会导致**整个北向永久瘫痪**
    /// 直到运维介入修复文件系统问题。
    ///
    /// 修复策略：open 失败 → 降级到 SQLite **内存模式** (`:memory:`)，让北向通道继续工作。
    /// 代价：进程崩溃时内存 outbox 消息全部丢失——但网关自身已经在崩溃，丢失的消息
    /// 本来也无法投递；正常运行时（不崩溃）持久化能力由下层 sqlite 保留。
    ///
    /// 降级告警由**调用方**负责（本函数不持有 metrics 句柄）：
    /// 调用方在拿到 `Ok(store)` 后必须检查 [`Self::is_degraded`]，为真则递增
    /// `queue_persist.outbox_degraded`，使 Grafana 能用
    /// `rate(gateway_outbox_degraded_total[5m]) > 0` 报「outbox 异常降级到内存」。
    /// 目前已覆盖 MQTT（`connection.rs`）与 Webhook（`bootstrap/helpers/north.rs`）。
    pub fn open(db_path: &Path) -> GatewayResult<Self> {
        match Self::open_sqlite(db_path) {
            Ok(store) => Ok(store),
            Err(e) => {
                let reason = e.to_string();
                tracing::error!(
                    "outbox: 持久化模式 open 失败，降级到内存模式 — db_path={:?} reason={}",
                    db_path,
                    reason
                );
                let conn = Connection::open_in_memory().map_err(|e2| {
                    GatewayError::Io(format!(
                        "outbox open_in_memory failed after sqlite open failed: {} (original: {})",
                        e2, reason
                    ))
                })?;
                let mut store = Self {
                    conn,
                    mode: OutboxMode::Memory,
                };
                // 初始化内存库的 schema（与文件模式相同）
                store
                    .init_schema()
                    .map_err(|e3| GatewayError::Io(format!("outbox memory init schema: {}", e3)))?;
                Ok(store)
            }
        }
    }

    /// 当前模式（用于诊断 / metrics / 上层告警）
    pub fn mode(&self) -> OutboxMode {
        self.mode
    }

    /// 是否处于降级模式（启动时文件 open 失败）
    pub fn is_degraded(&self) -> bool {
        matches!(self.mode, OutboxMode::Memory)
    }

    /// 实际打开 sqlite 文件 + 初始化 schema（失败返回 Err 触发降级）
    fn open_sqlite(db_path: &Path) -> GatewayResult<Self> {
        let conn = Connection::open(db_path)
            .map_err(|e| GatewayError::Io(format!("open outbox db: {}", e)))?;
        let mut store = Self {
            conn,
            mode: OutboxMode::Sqlite,
        };
        store.init_schema()?;
        Ok(store)
    }

    /// 执行 schema DDL（PRAGMA + CREATE TABLE/INDEX）。文件模式与内存模式共用。
    fn init_schema(&mut self) -> GatewayResult<()> {
        self.conn
            .execute_batch(
                // Bug C18: MQTT 与 Webhook 共享同一 outbox 库文件，bootstrap 会各自
                // `open()` 一个独立连接并发写。WAL 模式下写者互斥，未设置 busy_timeout
                // 时遇到 SQLITE_BUSY 会立即返回错误（默认 0ms），导致 outbox persist
                // 偶发失败、消息被丢弃。设置 5s 退避重试，让并发写自动排队。
                "PRAGMA journal_mode=WAL;
             -- outbox 持久化等级与主队列（data_queue.db，已用 FULL）对齐。
             --
             -- 历史原因这里曾是 NORMAL：WAL + NORMAL 下 SQLite 只在 checkpoint
             -- 时 fsync，进程崩溃安全但**掉电**可能丢失最近若干已提交事务。而
             -- outbox 恰恰是「北向接收端长期不可达 / 断网」场景下待发数据的最后
             -- 一道保险——网关多为无 UPS 的现场设备，掉电是常态而非异常。此时
             -- 丢失 outbox 尾部记录 = 数据永久丢失，且队列侧已 ack 无法补救。
             --
             -- 代价：每次事务多一次 fsync。outbox 写入量远小于主队列（仅北向
             -- 待发批次），且每次批量 persist 共用一次事务，fsync 次数随之摊薄。
             PRAGMA synchronous=FULL;
             PRAGMA busy_timeout=5000;
             CREATE TABLE IF NOT EXISTS mqtt_outbox (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 data_id INTEGER NOT NULL,
                 data_ids BLOB NOT NULL,
                 topic TEXT NOT NULL,
                 payload BLOB NOT NULL,
                 qos INTEGER NOT NULL,
                 created_at INTEGER NOT NULL,
                 last_attempt_at INTEGER,
                 attempt_count INTEGER NOT NULL DEFAULT 0,
                 status INTEGER NOT NULL DEFAULT 0,
                 protocol TEXT NOT NULL DEFAULT 'mqtt'
             );
             CREATE INDEX IF NOT EXISTS idx_outbox_status ON mqtt_outbox(status, id);
             -- 幂等约束：同一协议下同一 data_id 的待发消息不允许重复写入（防止重复上报）。
             --
             -- 旧实现只有 `(data_id) WHERE status=0`：MQTT 与 Webhook 共享本表时，
             -- 「字段隔离」完全依赖两段 id 生成器恰好不相交（MQTT 用队列自增 id，
             -- Webhook 用 时间戳<<20|序号）。一旦将来共享 id 空间或重构 id 生成，
             -- 后写入的一方会被 INSERT OR IGNORE 静默丢弃——那一批既不进 outbox，
             -- 也不会重试，等同丢数。唯一键由数据库保证隔离，不能再靠巧合。
             --
             -- 迁移：先建新索引再删旧索引。旧索引保证了 data_id 全局唯一，
             -- 因此 (protocol, data_id) 必然也唯一，建新索引不会因存量数据失败；
             -- 先建后删不会出现「两个协议都不受约束」的窗口。
             CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_pending_protocol_data_id
                 ON mqtt_outbox(protocol, data_id) WHERE status = 0;
             DROP INDEX IF EXISTS idx_outbox_pending_data_id;
             -- r67-OBX1：replay 游标持久化。
             --
             -- replay_pending_outbox 的 after_id 此前是函数内的局部 i64，
             -- 每次调用从 0 开始重扫整张表。play 走完一页被 break 后再次调用
             -- 时，已经成功 mark_acked 的行被 status=0 过滤掉、未处理的行被
             -- 全表重扫定位——浪费 SQL 且对 in-flight 行存在『已 publish 但未
             -- 收到 PubAck』再次 republish 到 broker 的隐患。改为把已经安全
             -- 推进到的 after_id 持久化到本表，下次调用从该值起扫。
             --
             -- 表设计：单行 (protocol, after_id)——同一 outbox 库被 MQTT /
             -- Webhook / Kafka 共享（用 protocol 列隔离），每条协议独立维护
             -- 各自的游标，互不干扰。
             CREATE TABLE IF NOT EXISTS outbox_replay_cursor (
                 protocol TEXT PRIMARY KEY,
                 after_id INTEGER NOT NULL DEFAULT 0
             );
             -- 死信表：**不可投递**的待发批次在这里留档，而不是直接物理删除。
             --
             -- 原实现（Bug P0-B2 的后果）：4xx 永久失败 / 重试用尽时直接把
             -- mqtt_outbox 行 remove 掉，只留一行 error 日志与一个指标计数器。
             -- 现场后果：客户接收端若因路径写错、鉴权过期、网关白名单变更而
             -- 返回 404/401/403，这批数据就静默消失，且**没有任何入口可以捞回来**；
             -- 指标要配到 Grafana 才看得见，而单机现场通常没有 Grafana。
             --
             -- 现在改为：移入本表（保留完整 payload）→ 可查询 → 可手工重投。
             -- 重投成功后行被删除；未重投的行按 retention 周期清理。
             CREATE TABLE IF NOT EXISTS outbox_dead_letter (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 protocol TEXT NOT NULL,
                 data_id INTEGER NOT NULL,
                 data_ids BLOB,
                 topic TEXT NOT NULL,
                 payload BLOB NOT NULL,
                 qos INTEGER NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL,
                 failed_at INTEGER NOT NULL,
                 attempt_count INTEGER NOT NULL DEFAULT 0,
                 reason TEXT NOT NULL,
                 replayed_at INTEGER
             );
             CREATE INDEX IF NOT EXISTS idx_dead_letter_protocol_failed
                 ON outbox_dead_letter(protocol, failed_at DESC);
             CREATE INDEX IF NOT EXISTS idx_dead_letter_failed_at
                 ON outbox_dead_letter(failed_at);",
            )
            .map_err(|e| GatewayError::Io(format!("init outbox schema: {}", e)))?;
        // S13: 兼容旧库——添加 protocol 列。SQLite 在列已存在时返回 "duplicate column name" 错误，
        // 这是预期场景；其他错误需告警，不应静默吞掉掩盖真实故障。
        if let Err(e) = self.conn.execute(
            "ALTER TABLE mqtt_outbox ADD COLUMN protocol TEXT NOT NULL DEFAULT 'mqtt'",
            [],
        ) {
            let msg = e.to_string();
            if !msg.contains("duplicate column") {
                tracing::warn!("outbox ALTER TABLE protocol column failed: {}", msg);
            }
        }
        Ok(())
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 将 i64 列表编码为 BLOB（8 字节 per i64, little-endian）
fn encode_i64_list(ids: &[i64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(ids.len() * 8);
    for &id in ids {
        out.extend_from_slice(&id.to_le_bytes());
    }
    out
}

/// 从 BLOB 解码 i64 列表
fn decode_i64_list(blob: &[u8]) -> Vec<i64> {
    if !blob.len().is_multiple_of(8) {
        tracing::warn!(
            "outbox data_ids BLOB length {} not multiple of 8",
            blob.len()
        );
        return Vec::new();
    }
    blob.as_chunks::<8>()
        .0
        .iter()
        .map(|chunk| {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(chunk);
            i64::from_le_bytes(arr)
        })
        .collect()
}

#[cfg(test)]
impl OutboxStore {
    /// 测试专用：让本连接上的所有写入返回 SQLITE_READONLY。
    ///
    /// 用于制造「outbox 写失败」这一确定性故障：不需要磁盘满，也不影响
    /// 其他连接；恢复只需 [`Self::clear_write_failure`]。
    pub(crate) fn simulate_write_failure(&self) -> GatewayResult<()> {
        self.conn
            .pragma_update(None, "query_only", true)
            .map_err(|e| GatewayError::Queue(format!("simulate_write_failure: {e}")))
    }

    /// 测试专用：解除 [`Self::simulate_write_failure`]。
    pub(crate) fn clear_write_failure(&self) -> GatewayResult<()> {
        self.conn
            .pragma_update(None, "query_only", false)
            .map_err(|e| GatewayError::Queue(format!("clear_write_failure: {e}")))
    }
}

#[cfg(test)]
mod tests;
