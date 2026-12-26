//! SQLite 队列批量读写（入队 / 出队 / 快照 / ack / release）的 SQL 实现。
//!
//! 从 `limit.rs` 拆出（C24 行数预算），行为不变。

use std::sync::OnceLock;

use rusqlite::{params, Connection};

use crate::engine::model::DataPoint;
use crate::queue::core::{QueuedItem, UplinkClass};

use super::super::sqlite_storage::SqliteStorage;

use super::AckOutcome;

pub(super) const INSERT_CHUNK_SIZE: usize = 50;

/// `data_queue` 批量 INSERT 每行的列数。
/// 末尾四列为 `delivered`（history_only 时同步置 1，确保历史行不计入待投递深度）、
/// `history_only`（仅本地历史，不参与补传）、`uplink_class`（history_only/periodic/urgent）
/// 与 `value_text`（枚举文本标签，可空 → NULL）。
pub(super) const INSERT_COLS_PER_ROW: usize = 14;

/// 单行占位符（14 列，与 INSERT_COLS_PER_ROW 对应）。
const ROW_PLACEHOLDERS: &str = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/// 是否为「库级 / IO 级」致命错误：这类错误与具体数据行无关，不能当坏点跳过。
///
/// 典型场景是磁盘满（SQLITE_FULL）：SQLite 会自动回滚事务，若继续逐行重试，
/// 每行都会失败并只留下 warn 日志，最终 commit 报「no transaction is active」，
/// 真正的「磁盘满」被彻底掩盖。这里把这类错误直接上抛。
fn is_fatal_storage_error(e: &rusqlite::Error) -> bool {
    use rusqlite::ErrorCode;
    matches!(
        e,
        rusqlite::Error::SqliteFailure(inner, _)
            if matches!(
                inner.code,
                ErrorCode::DiskFull
                    | ErrorCode::SystemIoFailure
                    | ErrorCode::DatabaseCorrupt
                    | ErrorCode::ReadOnly
                    | ErrorCode::CannotOpen
                    | ErrorCode::NotADatabase
                    | ErrorCode::TooBig
            )
    )
}

/// 预拼接的 INSERT 语句：下标 n（1..=INSERT_CHUNK_SIZE）对应一次插入 n 行的完整语句。
///
/// 原实现每个 chunk 现场生成 `INSERT_CHUNK_SIZE` 个占位符 `String` 再 `join` +
/// `format!`，稳态下每 chunk 产生 50+ 次小分配 + 2 次大字符串拼装。这里按行数
/// 一次性预拼接好，运行时只做一次下标取值，**稳态零分配**（首次使用时构建，
/// 常驻约 50KB，相对 SQLite 自身占用可忽略）。
static INSERT_SQL_CACHE: OnceLock<Vec<Box<str>>> = OnceLock::new();

/// 取「一次插入 n 行」的预拼接 INSERT 语句。
///
/// `rows` 由 `points.chunks(INSERT_CHUNK_SIZE)` 保证落在 1..=INSERT_CHUNK_SIZE；
/// 越界时收敛到合法区间，避免 panic（防御性，正常路径不会触发）。
pub(super) fn insert_sql_for_rows(rows: usize) -> &'static str {
    let cache = INSERT_SQL_CACHE.get_or_init(|| {
        // P2-1：末尾追加冲突子句。`(point_id, timestamp)` 上有唯一索引
        // `idx_queue_dedup`，重复行（persist 重试、上游重复投递、同一批点被两条
        // 投递路径各写一次）在存储层被静默跳过，不当作错误——避免触发逐行回退
        // 的 warn 风暴。冲突目标必须与唯一索引完全一致，否则 SQLite 直接报错
        // （索引缺失会在启动初始化阶段暴露，不会运行期才发现）。
        const PREFIX: &str = "INSERT INTO data_queue (point_id, device_id, value, raw_value, raw_type, quality, quality_reason, timestamp, source_ts, stale_count, delivered, history_only, uplink_class, value_text) VALUES ";
        let mut cache: Vec<Box<str>> = Vec::with_capacity(INSERT_CHUNK_SIZE + 1);
        // 下标 0 表示 0 行，不会被使用
        cache.push(Box::from(""));
        let mut values = String::new();
        for n in 1..=INSERT_CHUNK_SIZE {
            if n > 1 {
                values.push(',');
            }
            values.push_str(ROW_PLACEHOLDERS);
            cache.push(
                format!("{PREFIX}{values} ON CONFLICT(point_id, timestamp) DO NOTHING")
                    .into_boxed_str(),
            );
        }
        cache
    });
    &cache[rows.clamp(1, INSERT_CHUNK_SIZE)]
}

impl SqliteStorage {
    /// 批量入队（SQL 实现）
    ///
    /// C4: 返回**实际插入行数**而非 `points.len()`。逐行回退时会跳过坏点
    /// （只 warn 不中断事务），若调用方按入参长度累加 `depth`，计数会因被跳过
    /// 的失败点而虚高，进而使 `depth`（队列深度指标 / `len()`）与表内真实行数
    /// 不符。此处以「入参数 - 失败数」精确回报。
    pub(in crate::queue::storage::sqlite) fn enqueue_batch(
        conn: &mut Connection,
        points: &[DataPoint],
        uplink_class: UplinkClass,
    ) -> rusqlite::Result<usize> {
        let history_only = uplink_class.is_history_only();
        let class_text = uplink_class.as_str();
        // r30c-QL6 (优化)：空 batch 早返，跳过 BEGIN TRANSACTION。
        // 原实现会无意义开一个空事务再 commit，浪费 2 次 fsync（synchronous=FULL），
        // 高频空入队（采集短暂中断后第一帧到达前的周期 tick）下累计开销可见。
        if points.is_empty() {
            return Ok(0);
        }
        let tx = conn.transaction()?;
        // P2-1：改成累计「实际插入行数」而非「入参数 - 失败数」。
        // 有 `ON CONFLICT DO NOTHING` 后，被唯一约束跳过的重复行既不是成功也
        // 不是失败，必须单独计数，否则 depth / rows_total 会按入参长度虚高。
        let mut inserted: usize = 0;
        let mut skipped_dup: usize = 0;
        let mut failed: usize = 0;

        for chunk in points.chunks(INSERT_CHUNK_SIZE) {
            // Bug 162: 每行必须使用独立的匿名占位符 `?`（按位置绑定），旧实现每行都写
            // `(?1..?10)`，多行时所有行复用同一组编号，SQLite 只认 10 个参数 → 参数数
            // 不符，`tx.execute` 恒失败并回退逐行插入，队列吞吐大幅下降。
            // 列数 13（尾部追加 delivered / history_only / value_text）。
            // 占位符串按行数预拼接（见 insert_sql_for_rows），此处不再逐行生成字符串。
            let sql = insert_sql_for_rows(chunk.len());

            // 批次 C 优化：参数改为**借用**点对象（`&dyn ToSql`），不再为每行每个
            // 字段 `Box::new(clone)`。原实现每点产生 11 次 Box 分配 + 5 次 String
            // 缓冲分配，与 pipeline 的批次拷贝同一量级；借用后这部分分配全部消失，
            // 绑定值直接指向 `points`（rusqlite 在 execute 期间只做只读转换）。
            // quality 的 `as_str()` 返回 `&'static str` 值，而 `&dyn ToSql` 的
            // 参照物必须是 Sized 类型，无法直接把 `&str` 塞进去。先把整块的文本
            // 视图落到一个小 Vec（每 chunk 仅 1 次分配、每点 16B），再由它借用。
            let quality_texts: Vec<&'static str> =
                chunk.iter().map(|p| p.quality.as_str()).collect();
            let mut param_values: Vec<&dyn rusqlite::types::ToSql> =
                Vec::with_capacity(chunk.len() * INSERT_COLS_PER_ROW);
            for (i, p) in chunk.iter().enumerate() {
                param_values.push(&p.point_id);
                param_values.push(&p.device_id);
                param_values.push(&p.value);
                param_values.push(&p.raw_value);
                param_values.push(&p.raw_type);
                param_values.push(&quality_texts[i]);
                param_values.push(&p.quality_reason);
                param_values.push(&p.timestamp);
                param_values.push(&p.source_ts);
                param_values.push(&p.stale_count);
                // 仅本地历史行同时置 delivered=1：不进入待投递深度/unsent 统计，
                // 但历史查询照常可见，retention 按 delivered=1 回收。
                param_values.push(&history_only);
                // 仅本地历史标记（true = 无北向消费者时采集，后续启用 MQTT 也不补传）
                param_values.push(&history_only);
                // 上行分类（history_only / periodic / urgent）
                param_values.push(&class_text);
                // 批次 C：枚举文本标签（None → NULL，表示该点无枚举标签）
                param_values.push(&p.value_text);
            }

            match tx.execute(sql, param_values.as_slice()) {
                Ok(n) => inserted += n,
                Err(chunk_err) => {
                    // 库级/IO 级错误（磁盘满、只读、IO 故障、库损坏）不能按「坏数据行跳过」
                    // 处理：SQLITE_FULL 等错误会让 SQLite 自动回滚当前事务，此时继续逐行
                    // 重试只会得到「no transaction is active」，最后用已失效的事务 commit，
                    // 把真正的磁盘满原因掩盖成一句无法定位的 commit 失败。
                    // 直接向上返回原始错误，让调用方看到 SQLITE_FULL 并走降级/告警。
                    if is_fatal_storage_error(&chunk_err) {
                        return Err(chunk_err);
                    }
                    // r30b-QL3: 旧 fallback 每行重新 `params![...]` 宏 → 每次 10 个参数
                    // 全 ToSql 转换（marshal）。改用 prepare_cached + 复用 param_values 切片：
                    // 一次 prepare，循环里只取每行对应的 10 个 slot 喂给 rusqlite，
                    // 避免 50 行 × 10 次 ToSql 转换 = 500 次冗余 marshal。
                    // P2-1：冲突子句必须与批量语句保持一致，否则逐行回退路径会把
                    // 重复行当成错误计入 failed。
                    let mut stmt = tx.prepare_cached(
                        "INSERT INTO data_queue (point_id, device_id, value, raw_value, raw_type, quality, quality_reason, timestamp, source_ts, stale_count, delivered, history_only, uplink_class, value_text)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                         ON CONFLICT(point_id, timestamp) DO NOTHING",
                    )?;
                    for (i, p) in chunk.iter().enumerate() {
                        let row_start = i * INSERT_COLS_PER_ROW;
                        // 元素本身是 Copy 的 `&dyn ToSql`，直接切片拷贝，无需再 as_ref
                        let row_params = &param_values[row_start..row_start + INSERT_COLS_PER_ROW];
                        match stmt.execute(row_params) {
                            // 1 = 真正插入；0 = 命中 (point_id, timestamp) 唯一约束被跳过
                            Ok(1) => inserted += 1,
                            Ok(_) => skipped_dup += 1,
                            Err(e) => {
                                if is_fatal_storage_error(&e) {
                                    return Err(e);
                                }
                                failed += 1;
                                tracing::warn!(
                                    "enqueue point failed, skipped: point_id={} err={}",
                                    p.point_id,
                                    e
                                );
                            }
                        }
                    }
                }
            }
        }

        tx.commit()?;
        if failed > 0 {
            tracing::warn!(
                "enqueue batch done: total={} inserted={} failed={} dup_skipped={} (skipped bad/duplicate points, kept good ones)",
                points.len(),
                inserted,
                failed,
                skipped_dup
            );
        }
        if skipped_dup > 0 {
            tracing::debug!(
                "enqueue batch: {} duplicate (point_id, timestamp) rows ignored by unique index",
                skipped_dup
            );
        }
        Ok(inserted)
    }

    /// 批量出队（标记 in_flight），按 id 升序返回（SQL 实现）
    ///
    /// `urgent_only = false`：周期发布 tick 调用，排空全部待投递上行行
    /// （`uplink_class IN ('periodic','urgent')`）；
    /// `urgent_only = true`：变化立即上报唤醒调用，只排空紧急行，不触碰周期行。
    pub(in crate::queue::storage::sqlite) fn dequeue_batch_filtered(
        conn: &mut Connection,
        limit: usize,
        urgent_only: bool,
    ) -> rusqlite::Result<Vec<QueuedItem>> {
        let tx = conn.transaction()?;
        let sql = if urgent_only {
            "SELECT id, point_id, device_id, value, raw_value, raw_type, quality, quality_reason, timestamp, source_ts, stale_count, value_text
             FROM data_queue INDEXED BY idx_queue_urgent
             WHERE in_flight = 0 AND delivered = 0 AND uplink_class = 'urgent'
             ORDER BY id ASC LIMIT ?1"
        } else {
            // P0-3 配套修复：必须同时排除 `delivered = 1`。ack 现在的实现是
            // `UPDATE delivered = 1, in_flight = 0`（而非旧版 DELETE），因此已送达
            // 行仍然满足 `in_flight = 0`，只按 in_flight 过滤会把它们反复选回来重发
            // → 重复上报/重复计费，直到 retention 才删。delivered=1 的行只等回收。
            "SELECT id, point_id, device_id, value, raw_value, raw_type, quality, quality_reason, timestamp, source_ts, stale_count, value_text
             FROM data_queue INDEXED BY idx_queue_pending
             WHERE in_flight = 0 AND delivered = 0 AND history_only = 0
               AND uplink_class IN ('periodic', 'urgent')
             ORDER BY id ASC LIMIT ?1"
        };

        let (items, ids): (Vec<QueuedItem>, Vec<i64>) = {
            let mut stmt = tx.prepare_cached(sql)?;
            let rows = stmt.query_map(params![limit as i64], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    QueuedItem {
                        id: row.get(0)?,
                        point_id: row.get(1)?,
                        device_id: row.get(2)?,
                        value: row.get(3)?,
                        raw_value: row.get(4)?,
                        raw_type: row.get(5)?,
                        quality: row.get(6)?,
                        quality_reason: row.get(7)?,
                        timestamp: row.get(8)?,
                        source_ts: row.get(9)?,
                        stale_count: row.get(10)?,
                        // 批次 C：枚举文本标签（NULL → None）
                        value_text: row.get(11)?,
                    },
                ))
            })?;

            let mut items = Vec::new();
            let mut ids: Vec<i64> = Vec::new();
            for row in rows {
                let (id, item) = row?;
                ids.push(id);
                items.push(item);
            }
            (items, ids)
        };

        if !ids.is_empty() {
            let placeholders: Vec<String> = ids.iter().map(|_| "?".to_string()).collect();
            // Bug 163: 出队时记录 dequeued_at（当前毫秒时间），供 stale in_flight 以
            // "出队时间"而非采集时间戳判定超时。now_ms 为内部整数，直接内联无注入风险。
            let now_ms = DataPoint::now();
            let sql = format!(
                "UPDATE data_queue SET in_flight = 1, dequeued_at = {now_ms} WHERE id IN ({})",
                placeholders.join(",")
            );
            tx.execute(&sql, rusqlite::params_from_iter(ids.iter()))?;
        }

        tx.commit()?;
        Ok(items)
    }

    /// 批量出队（周期 + 紧急）。
    pub(in crate::queue::storage::sqlite) fn dequeue_batch(
        conn: &mut Connection,
        limit: usize,
    ) -> rusqlite::Result<Vec<QueuedItem>> {
        Self::dequeue_batch_filtered(conn, limit, false)
    }

    /// 仅出队紧急上行行。
    pub(in crate::queue::storage::sqlite) fn dequeue_urgent_batch(
        conn: &mut Connection,
        limit: usize,
    ) -> rusqlite::Result<Vec<QueuedItem>> {
        Self::dequeue_batch_filtered(conn, limit, true)
    }

    /// 快照出队：每个 `(device_id, point_id)` 只返回**最新一行**（`MAX(id)`），
    /// 且只取 `id <= cutoff` 的行。
    ///
    /// 折叠（把更旧的行标记 delivered）由调用方在每个上报周期开头通过
    /// `supersede_snapshot` 执行一次，不随批次重复执行——选择语句本身按点位
    /// 取 `MAX(id)` 已保证「同一批次内每点位仅一行」，即使尚有旧行未折叠也不会重复上行。
    ///
    /// `cutoff` 固定本周期数据边界：排空期间新入队的样本（id 更大）留到下个周期，
    /// 避免同一点位在一个周期内被上行两次。
    ///
    /// 步骤：选出每个点位的最新行 → 给选中行置 `in_flight`（同一事务）。
    pub(in crate::queue::storage::sqlite) fn dequeue_snapshot_batch(
        conn: &mut Connection,
        limit: usize,
        cutoff: i64,
    ) -> rusqlite::Result<Vec<QueuedItem>> {
        let tx = conn.transaction()?;

        let (items, ids): (Vec<QueuedItem>, Vec<i64>) = {
            let mut stmt = tx.prepare_cached(
                // 「最新」按入队序 `MAX(id)` 判定（对应「网关缓存里的当前值」），
                // 不按 `source_ts`——迟到的旧样本不应覆盖后写入的新值。
                "WITH latest AS (
                     SELECT MAX(id) AS id FROM data_queue
                     WHERE in_flight = 0 AND delivered = 0 AND history_only = 0 AND id <= ?2
                     GROUP BY device_id, point_id
                 )
                 SELECT id, point_id, device_id, value, raw_value, raw_type, quality, quality_reason, timestamp, source_ts, stale_count, value_text
                 FROM data_queue
                 WHERE id IN (SELECT id FROM latest)
                 ORDER BY id ASC LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit as i64, cutoff], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    QueuedItem {
                        id: row.get(0)?,
                        point_id: row.get(1)?,
                        device_id: row.get(2)?,
                        value: row.get(3)?,
                        raw_value: row.get(4)?,
                        raw_type: row.get(5)?,
                        quality: row.get(6)?,
                        quality_reason: row.get(7)?,
                        timestamp: row.get(8)?,
                        source_ts: row.get(9)?,
                        stale_count: row.get(10)?,
                        value_text: row.get(11)?,
                    },
                ))
            })?;

            let mut items = Vec::new();
            let mut ids: Vec<i64> = Vec::new();
            for row in rows {
                let (id, item) = row?;
                ids.push(id);
                items.push(item);
            }
            (items, ids)
        };

        if !ids.is_empty() {
            let placeholders: Vec<String> = ids.iter().map(|_| "?".to_string()).collect();
            // 与普通出队一致：记录 dequeued_at，供 stale in_flight 按「出队时间」判定。
            let now_ms = DataPoint::now();
            let sql = format!(
                "UPDATE data_queue SET in_flight = 1, dequeued_at = {now_ms} WHERE id IN ({})",
                placeholders.join(",")
            );
            tx.execute(&sql, rusqlite::params_from_iter(ids.iter()))?;
        }

        tx.commit()?;
        Ok(items)
    }

    /// 快照折叠：把所有「非本点位最新」的未送达行标记 `delivered = 1`（不上行）。
    ///
    /// 由 `publish_loop` 在每个上报周期开头调用一次，而非每批一次：同一周期内的
    /// 重复样本只需折叠一遍，避免「批次数 × 全量 GROUP BY」的冗余扫描。
    /// 反压（in_flight 达上限）时也应调用——即使不发数据，也要把旧样本收敛掉，
    /// 否则积压行会持续占磁盘并抬高队列水位。
    ///
    /// 注意：外层 UPDATE 仍只折叠 `in_flight = 0` 的行（在途待 ACK 的行不动）；但
    /// 「每点位最新行」的判定**不再排除在途行**——否则某点位最新行正在途时，更旧的
    /// 样本会被当作「最新」保留，随后与新行同批上行，造成旧值晚于新值到达（乱序 +
    /// 重复），按到达序覆盖的接收端会停在旧值。在途最新行仍能压住更旧样本。
    ///
    /// 返回 `(折叠行数, cutoff)`：`cutoff` 是折叠时刻表内 `MAX(id)`，作为本周期
    /// 出队上界。与折叠同事务读取，保证「折叠边界 = 出队边界」，不会漏掉折叠前
    /// 已入队的样本，也不会把排空期间新到的样本算进本周期。
    pub(in crate::queue::storage::sqlite) fn supersede_snapshot(
        conn: &mut Connection,
    ) -> rusqlite::Result<(usize, i64)> {
        let tx = conn.transaction()?;
        let superseded = tx.execute(
            "UPDATE data_queue SET delivered = 1
             WHERE delivered = 0 AND in_flight = 0 AND history_only = 0
               AND id NOT IN (
                   SELECT MAX(id) FROM data_queue
                   WHERE delivered = 0 AND history_only = 0
                   GROUP BY device_id, point_id
               )",
            [],
        )?;
        // MAX(id) 走主键索引，O(1)；空表返回 0，出队自然不会选中任何行。
        let cutoff: i64 = tx.query_row("SELECT COALESCE(MAX(id), 0) FROM data_queue", [], |r| {
            r.get(0)
        })?;
        tx.commit()?;
        Ok((superseded, cutoff))
    }

    /// 确认已发送（标记 delivered，由 retention/overflow 后续删除）（SQL 实现）
    ///
    /// P0-3：原实现 ack 时直接 DELETE；改为 `UPDATE delivered=1, in_flight=0`。
    /// 物理删除统一交给 retention 路径，由 `delivered=1` 守卫避免误删未送达行。
    /// 这里同步扣减 `depth`：与 `enqueue_batch` 的 `+= inserted` 配对，使 depth
    /// 恒等于「delivered = 0 的行数」。
    ///
    /// 注意：ack 后行仍满足 `in_flight = 0`，所以 `dequeue_batch` 的 SELECT
    /// **必须**一并过滤 `delivered = 0`，否则已送达行会被反复出队重发
    /// （重复上报/重复计费）。
    ///
    /// A1：拆成两条**带状态守卫**的 UPDATE，并返回各自的实际影响行数。
    /// 旧实现是单条 `SET delivered=1, in_flight=0 WHERE id IN (...)` + 调用方按
    /// `ids.len()` 扣减，而 SQLite 的 UPDATE 只要命中 WHERE 就计入变化行数
    /// （哪怕新值与旧值相同），于是：
    /// - 对**已送达**的行二次 ack（生产里存在 publish 通道与 outbox replay 通道
    ///   两条独立 ack 路径，可能对同一批 row id 各 ack 一次）→ 库里无可更新行，
    ///   内存 `depth` 却被再减一次 → **depth 漂移**（队列深度虚低，健康判据失真）；
    /// - ack 的 ids 里含已被 retention/容量淘汰删除的行 → 同样按 ids.len() 扣减
    ///   → depth 漂移。
    ///
    /// 现在按「状态跃迁」计数（`delivered = 0` → `delivered = 1` 才算送达，
    /// `in_flight = 1` → `0` 才算释放在途），ack 天然幂等，且计数与库内真值一致。
    pub(in crate::queue::storage::sqlite) fn ack_batch(
        conn: &mut Connection,
        ids: &[i64],
    ) -> rusqlite::Result<AckOutcome> {
        if ids.is_empty() {
            return Ok(AckOutcome::default());
        }
        let tx = conn.transaction()?;
        let mut outcome = AckOutcome::default();
        for chunk in ids.chunks(INSERT_CHUNK_SIZE) {
            let placeholders: Vec<String> = chunk.iter().map(|_| "?".to_string()).collect();
            // ① 标记送达：只影响「尚未送达」的行（已送达行不再计数）。
            let sql = format!(
                "UPDATE data_queue SET delivered = 1 WHERE id IN ({}) AND delivered = 0",
                placeholders.join(",")
            );
            outcome.delivered += tx.execute(&sql, rusqlite::params_from_iter(chunk.iter()))? as i64;
            // ② 释放在途：只影响「仍在途」的行（已释放在途行不再计数）。
            let sql = format!(
                "UPDATE data_queue SET in_flight = 0 WHERE id IN ({}) AND in_flight = 1",
                placeholders.join(",")
            );
            outcome.released += tx.execute(&sql, rusqlite::params_from_iter(chunk.iter()))? as i64;
        }
        tx.commit()?;
        Ok(outcome)
    }

    /// 释放 in_flight 标志（不删除数据）（SQL 实现）
    ///
    /// r15-Q4 (fix): 返回**实际被复位的行数**，并把 SQL 错误上抛。
    /// 旧实现吞掉错误只打 warn，调用方无从得知 DB 是否真的释放成功，
    /// 却照样执行 `saturating_dec(&self.in_flight, ids_len)` → 内存计数被减，
    /// 而 DB 里那些行仍是 `in_flight = 1`。后果有二：
    /// 1. `in_flight` 计数**低估** → `MAX_IN_FLIGHT` 反压阈值被提前放宽；
    /// 2. 那批 `in_flight = 1` 的行在 dequeue 的 `WHERE in_flight = 0` 里**永不入选**
    ///    → 数据滞留不投递（现场表现为"采集正常但北向数据越来越旧"）。
    ///
    /// A1：补 `AND in_flight = 1` 状态守卫。只影响「仍在途」的行 →
    /// 重复 release 不会二次扣减（否则 `in_flight` 计数被多减，反压阈值失真）。
    pub(in crate::queue::storage::sqlite) fn release_in_flight(
        conn: &mut Connection,
        ids: &[i64],
    ) -> rusqlite::Result<usize> {
        if ids.is_empty() {
            return Ok(0);
        }
        let placeholders: Vec<String> = ids.iter().map(|_| "?".to_string()).collect();
        let sql = format!(
            "UPDATE data_queue SET in_flight = 0 WHERE id IN ({}) AND in_flight = 1",
            placeholders.join(",")
        );
        conn.execute(&sql, rusqlite::params_from_iter(ids.iter()))
    }
}
