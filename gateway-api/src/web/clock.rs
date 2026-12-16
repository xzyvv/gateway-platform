//! 公共时间与会话 ID 工具（R2）
//!
//! 收敛各 handler 中重复定义的 `now_ms()` 与「毫秒时间戳 + 自增序号」会话 ID
//! 生成逻辑，保证时间口径一致（统一 `SystemTime` 相对 `UNIX_EPOCH` 的毫秒数，
//! 不再混用 chrono 与 i64/u64 两种返回类型）。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// 当前 UTC 时间戳（毫秒，i64）。
pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// 当前 UTC 时间戳（毫秒，u64）。
pub(crate) fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

/// 会话 ID 进程内自增序号：与毫秒时间戳组合，避免同毫秒并发创建撞号。
static SESSION_ID_SEQ: AtomicU64 = AtomicU64::new(1);

/// 生成 `<prefix>_<毫秒时间戳>_<自增序号>` 形式的会话 ID。
pub(crate) fn next_session_id(prefix: &str) -> String {
    format!(
        "{}_{}_{}",
        prefix,
        now_ms(),
        SESSION_ID_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}
