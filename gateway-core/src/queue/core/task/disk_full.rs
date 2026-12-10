//! 磁盘满保护、fallback 回退与降级态指标。
//!
//! 从 `task.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;

use crate::engine::error::GatewayError;
use crate::engine::metrics::Metrics;
use crate::engine::model::DataPoint;

/// 磁盘满保护：检测到 SQLITE_FULL/IOERR 后暂停入队的时间（秒）
pub(super) const DISK_FULL_BACKOFF_SECS: u64 = 30;

/// SQLite 主错误码：磁盘满。
const SQLITE_FULL: i32 = 13;
/// SQLite 主错误码：磁盘 I/O 错误。
const SQLITE_IOERR: i32 = 10;

/// 判断底层存储错误是否为磁盘满相关（SQLITE_FULL=13, SQLITE_IOERR=10）
///
/// r15-Q1 (fix): 旧实现只做**字符串匹配**（`contains("database or disk is full")`
/// 等）。根因是 `From<rusqlite::Error>` 把结构化错误码压扁成了自由文本——一旦
/// rusqlite / SQLite 升级或措辞变化，判定即失效 → 磁盘满时走「普通错误」路径，
/// 失去 30s 退避保护 → 持续重试写库，刷日志 + 加重 IO 劣化。
///
/// 现在优先按 `sqlite_error(code=N)` 前缀里的**主错误码**判定（稳定），
/// 文案匹配仅作兜底（兼容未经过 `From` 转换的错误）。
pub(super) fn is_disk_full_error(e: &GatewayError) -> bool {
    if let Some(code) = sqlite_code_from_message(&e.to_string()) {
        return code == SQLITE_FULL || code == SQLITE_IOERR;
    }
    // 兜底：文案匹配（未带 code 前缀的历史消息）
    let msg = e.to_string();
    msg.contains("database or disk is full")
        || msg.contains("disk I/O error")
        || msg.contains("SQLITE_FULL")
        || msg.contains("SQLITE_IOERR")
}

/// 从错误消息的 `sqlite_error(code=N)` 前缀里解析 SQLite 主错误码。
///
/// 纯函数：消息不含该前缀时返回 None。
pub(super) fn sqlite_code_from_message(msg: &str) -> Option<i32> {
    let start = msg.find("sqlite_error(code=")? + "sqlite_error(code=".len();
    let rest = &msg[start..];
    let end = rest.find(')')?;
    rest[..end].parse::<i32>().ok()
}

/// #106 (fix): fallback 冲刷发生 JoinError（任务被取消 / runtime 关闭）时，
/// 把调用方持有的 Arc 副本里的整批点重新塞回 fallback 缓冲，避免永久丢点。
///
/// 与 `Ok(Err(..))` 分支共用同一套反弹计数 / 优先级淘汰语义：达到
/// `FALLBACK_MAX_RETRIES` 后被淘汰的点计入 `persist_dropped` 与 `fallback_bounce`，
/// 因此「JoinError 回退」不会绕过丢弃上限造成无限循环 / 重复计数。
pub(super) fn reclaim_fallback_points(
    points: &[DataPoint],
    fallback: &Arc<Mutex<std::collections::VecDeque<DataPoint>>>,
    retry_count: &Arc<Mutex<u32>>,
    metrics: &Arc<Mutex<Arc<Metrics>>>,
) -> (usize, usize) {
    let mut cnt = retry_count.lock();
    let (retained, dropped) = {
        let mut buf = fallback.lock();
        crate::queue::push_into_fallback(
            &mut buf,
            crate::queue::FALLBACK_CAPACITY,
            points.to_vec(),
            &mut cnt,
        )
    };
    if dropped > 0 {
        metrics
            .lock()
            .queue_persist
            .persist_dropped
            .fetch_add(dropped as u64, Ordering::Relaxed);
        if *cnt == 0 {
            metrics
                .lock()
                .queue_persist
                .fallback_bounce
                .fetch_add(1, Ordering::Relaxed);
        }
    }
    (retained, dropped)
}

/// DD-18: 磁盘满退避窗口是否仍在生效。
///
/// 生效期内 `QueueCommand::Enqueue` 不再尝试写库，而是直接进 fallback 缓冲；
/// 到期后放行一次写库作为「探测」：成功即清标志，失败则重新退避。
pub(super) fn disk_full_backoff_active(disk_full: &AtomicBool, retry_at: &AtomicU64) -> bool {
    if !disk_full.load(Ordering::Relaxed) {
        return false;
    }
    mono_secs() < retry_at.load(Ordering::Relaxed)
}

/// 退避窗口计时用的单调时钟（秒，自进程启动起算）。
///
/// 不用 `SystemTime`（挂钟）：`retry_at` 存的是**绝对秒**，NTP 校时把系统时钟往回
/// 拨 X 秒后 `now < retry_at` 的窗口就从 30s 变成 X+30s，期间所有采集点只进
/// `FALLBACK_CAPACITY` 的内存 fallback，超出即计入 `persist_dropped` 静默丢数据。
/// 与 MQTT 断路器（ROI-04）同类问题，统一改单调钟。
pub(super) fn mono_secs() -> u64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_secs()
}

/// DD-17: 把内存缓冲深度与「当前是否降级」同步到指标。
///
/// 降级 = 磁盘满暂停写库，或缓冲里仍有未落库的数据点（此刻只在内存里）。
pub(super) fn sync_degraded(
    metrics: &Arc<Mutex<Arc<Metrics>>>,
    fallback: &Arc<Mutex<std::collections::VecDeque<DataPoint>>>,
    disk_full: bool,
) {
    let depth = fallback.lock().len();
    let m = metrics.lock();
    m.queue_persist
        .fallback_depth
        .store(depth as u64, Ordering::Relaxed);
    m.queue_persist
        .degraded
        .store(u64::from(disk_full || depth > 0), Ordering::Relaxed);
}
