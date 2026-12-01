//! SQLite 队列容量淘汰与批量读写模块入口。
//!
//! 从原 `queue/limit.rs` 中分离出的 SQL 侧实现：批量 INSERT/DELETE、
//! in_flight 标记维护、按时间清理旧记录与 WAL checkpoint 截断。
//! 内核策略常量（`queue.max_rows` 及其派生阈值）保留在内核层，
//! 本模块仅负责按其执行 SQL。
//!
//! 均为 `SqliteStorage` 的关联函数（以 `conn` 作为参数，加锁由调用方负责）。
//!
//! 模块划分（C24 行数预算，行为不变）：
//! - 本文件：容量淘汰策略（`trim_target` / `enforce_queue_limit`）与结果类型
//! - `batch_io`：入队 / 出队 / 快照 / ack / release 的 SQL 实现
//! - `retention`：保留期清理与 WAL checkpoint 截断

use rusqlite::{params, Connection};

use super::sqlite_storage::SqliteStorage;

mod batch_io;
mod retention;

/// #20-2026：未送达行占总队列比重的告警阈值。`enforce_queue_limit` 在
/// 已尽力删除 delivered=1 行后，若未送达行仍超过此比例 → 触发 unsent_overflow
/// 标志，DataQueue::enqueue 入口据此走 fallback 路径（不阻塞启动，给运维
/// 处置时间）。比例取 80% 是经验值：20% 已送达余量保证 ack 流水线不被
/// 立即反压到 fallback。
pub(super) const UNSENT_OVERFLOW_RATIO: f64 = 0.8;

/// 未送达比例判定所需的最小队列行数。
///
/// 浅队列下比例没有统计意义：刚入队 1 批、broker 尚未 dequeue 时
/// `total == unsent == 本批点数`，比例恒为 100%，会被误判为「broker 长期不可用」
/// 而把健康数据整体导向内存 fallback（历史入库延迟、断电丢数、error 日志抖动）。
/// 1000 行约为基线（1000 点/5 分钟）一个完整采集周期的量级，低于它时
/// fallback 也起不到缓解内存/磁盘压力的作用。
pub(super) const UNSENT_OVERFLOW_MIN_ROWS: i64 = 1000;

/// 统一判定入口：同时满足「行数达到门槛」与「未送达占比超阈值」才算超限。
///
/// `enforce_queue_limit` 的 `OverflowReport` 与 `SqliteStorage::refresh_unsent_overflow`
/// 必须共用本函数，避免两处策略漂移。
pub(super) fn unsent_overflow_exceeded(total: i64, unsent: i64) -> bool {
    if total < UNSENT_OVERFLOW_MIN_ROWS {
        return false;
    }
    let unsent = unsent.clamp(0, total);
    (unsent as f64 / total as f64) >= UNSENT_OVERFLOW_RATIO
}

/// #20-2026：overflow 检查结果。由 `enforce_queue_limit` 返回，
/// `SqliteStorage` 据此更新 `unsent_overflow` AtomicBool 及 depth 计数。
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct OverflowReport {
    /// 队列总行数（含 in_flight / delivered 任意状态；删行后为最新值）
    pub total: i64,
    /// 未送达行数（in_flight=0 AND delivered=0；删行后为最新值）
    pub unsent: i64,
    /// 未送达占比 0.0~1.0
    pub ratio: f64,
    /// 是否触发未送达超限（见 [`unsent_overflow_exceeded`]：行数达门槛且占比超阈值）
    pub unsent_overflow: bool,
    /// 此次 overflow 删除的总行数（0 表示未触发行数上限 overflow）
    pub deleted: i64,
    /// 其中**未送达**（delivered=0）的行数。这些行仍计入 depth，
    /// 删除后必须由调用方同步扣减 depth，否则 depth 会虚高。
    pub undelivered_deleted: i64,
}

/// 方案 A：两次容量淘汰之间的最小间隔（毫秒）。
///
/// 超限后若每批入队都跑一次 `DELETE`，队列表 10^6 行时单轮可达数百毫秒，
/// 写锁几乎被 trim 占满，`dequeue → ack` 长期拿不到锁 → 队列只涨不落、CPU 飙升。
/// 冷却期把 trim 频率从「每批」压到「每秒最多 5 次」，留出写锁时间给 dequeue/ack。
///
/// 取 200ms 而不是 1s：单次删除量已被 `TRIM_MAX_ROWS_PER_RUN` 限死，若冷却期仍是
/// 1s，「每秒可淘汰行数」会低于 8000 点/s 的入队速率，队列表将无界超出 `max_rows`。
/// 5 次/s × 2000 行/s = 1 万行/s 的淘汰能力，才对 8000 点/s 留出余量。
pub(super) const TRIM_COOLDOWN_MS: i64 = 200;

/// 方案 A：单次 trim 最多删除的行数（下限，实际还会随本批入队量放大）。
///
/// 一次削几十万行会让 `DELETE` 长时间占住写锁，采集侧请求被阻塞、p99 直接爆掉
/// （CI 实测 s8000 的 p99 从 99ms 涨到 496ms）。这里把单轮成本压在「2000 行」这个
/// 量级——与历史实现单批删除的规模一致，实测 p99 稳定在 100ms 内。
const TRIM_MAX_ROWS_PER_RUN: i64 = 2000;

/// 方案 A：淘汰目标水位 = `max_rows` 的 90%。
///
/// 一次削到上限的 9 成而不是刚好削到上限，是「滞回」：削完之后还有 10% 的
/// 余量承接后续入队，不必每批都重新触顶后再 trim。单次删除量受
/// `TRIM_MAX_ROWS_PER_RUN` 限制，因此远距离超限时分多轮逐步逼近该水位。
const TRIM_TARGET_NUM: i64 = 9;
const TRIM_TARGET_DEN: i64 = 10;

/// 方案 A：判定本批入队后是否执行容量淘汰，以及淘汰的目标水位。
///
/// 返回 `None` = 本批不 trim；返回 `Some(target)` = 把表削到 `target` 行。
///
/// - `total`：当前表内总行数（O(1) 内存计数器）
/// - `max_rows`：配置的硬上限
/// - `last_trim_ms`：上次 trim 的时刻（0 表示从未 trim 过 → 立即触发）
/// - `now_ms`：当前时刻
/// - `inserted`：本批实际插入行数，用于放大单轮删除预算
///
/// 单轮删除预算 = `max(TRIM_MAX_ROWS_PER_RUN, 2 × inserted)`：固定下限保证低速
/// 场景也能把积压削下去；随入队量放大则保证「淘汰速率 ≥ 2 倍入队速率」，高速
/// 场景不会因为预算太小而让队列表无界增长。
pub(super) fn trim_target(
    total: i64,
    max_rows: i64,
    last_trim_ms: i64,
    now_ms: i64,
    inserted: i64,
) -> Option<i64> {
    // 未超限：热路径常态，零 DB 开销。
    if total <= max_rows {
        return None;
    }
    // 冷却期内：即使仍超限也先不动手，把写锁让给 dequeue/ack。
    if last_trim_ms > 0 && now_ms.saturating_sub(last_trim_ms) < TRIM_COOLDOWN_MS {
        return None;
    }
    // 滞回水位：削到上限的 90%（至少 1 行，且不超过上限本身）。
    let hysteresis = max_rows
        .saturating_mul(TRIM_TARGET_NUM)
        .saturating_div(TRIM_TARGET_DEN)
        .max(1)
        .min(max_rows);
    // 单轮预算：目标水位不得低于 `total - 预算`，否则一次会删掉几万甚至几十万行。
    let budget = TRIM_MAX_ROWS_PER_RUN.max(inserted.saturating_mul(2));
    let capped = total.saturating_sub(budget).max(0);
    Some(hysteresis.max(capped))
}

/// A1：ack 的实际影响行数（按「状态跃迁」计数）。
///
/// 只统计真正发生状态跃迁的行，因此 ack 天然幂等：
/// - `delivered` = 本次由「未送达」变为「已送达」的行数 → 对应 `depth` 扣减
/// - `released` = 本次由「在途」变为「非在途」的行数 → 对应 `in_flight` 扣减
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct AckOutcome {
    /// 由「未送达」跃迁为「已送达」的行数（对应 depth 扣减）
    pub delivered: i64,
    /// 由「在途」跃迁为「非在途」的行数（对应 in_flight 扣减）
    pub released: i64,
}

impl SqliteStorage {
    /// 队列总行数超限时删除最旧的**不在途**记录（P0-2 修复）。
    ///
    /// 旧实现删除条件为 `delivered = 1`（只删已 ack 的行），本意是保护未上报的
    /// 计费数据。但在「笔记本网线直连调试、未配北向消费者」这种最常见场景下
    /// `delivered` 永远是 0（没有任何组件会 dequeue → ack），于是：
    /// - 行数上限到顶时一条都删不掉，队列表只增不减，最终写满磁盘；
    /// - 历史保留期的 FIFO 清理（retention）同样删不掉，时间上界形同虚设。
    ///
    /// 现改为「未在途」判据：`in_flight = 0` 的行（无论 delivered 0/1）都可按
    /// 最旧优先淘汰。真正"正在发送中、删了会重复/丢包"的只有 `in_flight = 1`，
    /// 这类行仍然受保护（若因在途行过多导致删不到上限，会打 error 日志并让
    /// enqueue 走 fallback，而不是静默无界增长）。
    ///
    /// 队列因此变为「容量上界（`queue.max_rows`）+ 时间上界（保留 30 天）」双约束。
    ///
    /// #20-2026：未送达行过多时返回 `OverflowReport`，由 `SqliteStorage::enqueue_batch`
    /// 设置 `unsent_overflow` 标志，DataQueue::enqueue 入口据此走 fallback 路径。
    ///
    /// 修复(审查#6)：超限判据由 `depth`（只统计 delivered=0 行）改为表内**真实总行数**。
    ///
    /// P1-1/P1-2 (性能修复)：`total` / `unsent` 由调用方通过 O(1) 内存计数器传入，
    /// 本函数**不再执行 `SELECT COUNT(*)`**。旧实现对每次入队都跑两条全表 COUNT，
    /// 队列表 10^6 行时单次入队要扫两遍全表（r30-QL4 记录的已知风险）。
    /// 同时补了部分索引 `idx_queue_evict(timestamp) WHERE in_flight = 0`，
    /// 淘汰子查询的 `ORDER BY timestamp, id LIMIT n` 可直接顺序读索引，
    /// 不再需要在超限时对全部非在途行排序。
    ///
    /// 计数器与表内真实行数严格一致：所有 INSERT / DELETE 都在同一 `conn` 锁内
    /// 完成，且每次增删同步更新计数器（见 `SqliteStorage::enqueue_batch` /
    /// `maintenance` / `cleanup_old_records`）。
    ///
    /// 方案 A：`target_rows` 是**本次淘汰的目标水位**，而非配置上限本身。
    /// 入队路径传入 `trim_target` 算出的滞回水位（上限的 90%），maintenance
    /// 路径仍直接传配置上限。函数只按 `total - target_rows` 计算要删的行数。
    pub(super) fn enforce_queue_limit(
        conn: &mut Connection,
        target_rows: i64,
        total: i64,
        unsent: i64,
    ) -> OverflowReport {
        Self::enforce_queue_limit_with(conn, target_rows, total, unsent)
    }

    /// 可注入目标水位的 `enforce_queue_limit`（生产路径传 `queue.max_rows` 或其
    /// 90% 水位，单测也会用极小阈值验证淘汰逻辑）。
    fn enforce_queue_limit_with(
        conn: &mut Connection,
        target_rows: i64,
        total: i64,
        unsent: i64,
    ) -> OverflowReport {
        // P1-2 快速路径：未超限时**不开事务、不写库**，仅用计数器算比例。
        // 这是入队热路径的常态（队列未满），代价是几次原子读。
        if total <= target_rows {
            let ratio = if total > 0 {
                unsent as f64 / total as f64
            } else {
                0.0
            };
            return OverflowReport {
                total,
                unsent,
                ratio,
                unsent_overflow: unsent_overflow_exceeded(total, unsent),
                deleted: 0,
                undelivered_deleted: 0,
            };
        }

        // r30-QL1 (修复)：把 DELETE 与其统计包入单个事务。
        // 旧实现 COUNT 与 DELETE 分开执行，期间另一线程可能 INSERT 新行
        // → `total`/`unsent` 与实际 `deleted` 出现短暂不一致。
        let tx = match conn.transaction() {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!("enforce_queue_limit: begin tx failed: {}", e);
                return OverflowReport::default();
            }
        };

        let undelivered_deleted: i64;
        let deleted: i64;
        let overflow = total - target_rows;
        {
            // A1：探针与 DELETE 的排序键必须**完全一致**，否则两者选中的行集
            // 可能不同（同一毫秒的多行在 `ORDER BY timestamp` 下顺序不确定），
            // 于是「统计到的未送达行数」与「真正删掉的未送达行数」对不上 →
            // depth 漂移。追加 `id ASC` 作为确定性 tie-break：
            // `id` 是 rowid 别名，`idx_queue_evict` 隐含携带 rowid，
            // 因此 (timestamp, id) 排序仍可走索引，无需额外 sort。
            undelivered_deleted = match tx.query_row(
                "SELECT COUNT(*) FROM (
                    SELECT delivered FROM data_queue WHERE in_flight = 0 ORDER BY timestamp ASC, id ASC LIMIT ?1
                ) WHERE delivered = 0",
                params![overflow],
                |r| r.get(0),
            ) {
                Ok(n) => n,
                Err(e) => {
                    tracing::warn!("enforce_queue_limit: undelivered probe failed: {}", e);
                    0
                }
            };
            deleted = match tx.execute(
                "DELETE FROM data_queue WHERE id IN (
                    SELECT id FROM data_queue WHERE in_flight = 0 ORDER BY timestamp ASC, id ASC LIMIT ?1
                )",
                params![overflow],
            ) {
                Ok(n) => n as i64,
                Err(e) => {
                    tracing::warn!("enforce_queue_limit delete failed: {}", e);
                    0
                }
            };

            if deleted < overflow {
                // 剩下的删不掉：只可能是 in_flight=1（正在发送/长时间未 ack）的行。
                // 这是关键告警场景（磁盘即将写满、链路断开），升到 error 级确保
                // 触发告警通道（Prometheus 采集 + 上行系统级告警）。
                tracing::error!(
                    "queue overflow: total={} > target={}, deleted {} rows ({} rows protected: in_flight; enqueue stays rejected until backlog drains)",
                    total,
                    target_rows,
                    deleted,
                    overflow - deleted
                );
            } else {
                tracing::warn!(
                    "queue overflow: total={} > target={}, deleted {} oldest non-in-flight records ({} undelivered)",
                    total,
                    target_rows,
                    deleted,
                    undelivered_deleted
                );
            }
        }

        if let Err(e) = tx.commit() {
            tracing::warn!("enforce_queue_limit: commit failed: {}", e);
            return OverflowReport::default();
        }

        // 删除的行都满足 in_flight=0；其中 delivered=1 的行 ack 时已各自扣过
        // depth，只有 delivered=0 的行（undelivered_deleted）需要调用方扣减。
        let total = total - deleted;
        let unsent = (unsent - undelivered_deleted).max(0);
        let ratio = if total > 0 {
            unsent as f64 / total as f64
        } else {
            0.0
        };
        OverflowReport {
            total,
            unsent,
            ratio,
            unsent_overflow: unsent_overflow_exceeded(total, unsent),
            deleted,
            undelivered_deleted,
        }
    }
}

#[cfg(test)]
mod trim_target_tests;

#[cfg(test)]
mod limit_tests;
