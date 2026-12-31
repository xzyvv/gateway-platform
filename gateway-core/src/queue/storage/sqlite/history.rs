//! 历史查询与降采样
//!
//! 提供按点位查询时间范围内的历史样本，以及按时间桶聚合的降采样查询。
//!
//! ## P2-1 / P2-3：两条查询路径
//!
//! | 请求 | 数据源 | 粒度 |
//! |------|--------|------|
//! | `bucket_secs = None` | `data_queue` 原始行 | 原始行 |
//! | `bucket_secs = Some(n)`，窗口在 24h 内 | `data_queue` 原始行 | `n` 秒桶 |
//! | `bucket_secs = Some(n >= 60)`，窗口跨过 24h | 旧段读 `data_queue_aggregated`（24h~7d 分钟桶、>7d 小时桶），新段读原始行 | `n` 秒桶 |
//!
//! 24 小时以内保持原始精度（现场排障要看秒级抖动），24h~7d 由
//! [`aggregate_minute_windows`] 周期性压成分钟桶，超过 7d 的分钟桶由
//! [`rollup_aggregated_hour_windows`] 压成小时桶继续保留，避免长窗口查询扫原始大表。

use rusqlite::{params, Connection, OptionalExtension};

use crate::queue::core::QueuedItem;
use crate::queue::storage::{HistoryQueryResult, HistorySample};

/// 历史查询硬上限（防御性：防止调用方传入过大 limit 导致内存爆炸）
pub const HISTORY_HARD_LIMIT: i64 = 100_000;

/// 原始精度保留窗口：24 小时。
///
/// 窗口内的数据不聚合（保留逐笔抖动，用于排障）；超过该窗口的原始行
/// 由 [`aggregate_minute_windows`] 压成分钟桶写入 `data_queue_aggregated`，
/// 查询时旧段直接读聚合表。
pub const AGG_HORIZON_MS: i64 = 24 * 3600 * 1000;

/// 分钟桶宽度（聚合表的最小粒度）
pub(super) const MINUTE_MS: i64 = 60_000;

/// 小时桶宽度（聚合分层的第二级粒度）
const HOUR_MS: i64 = 3_600_000;

/// 分钟桶分层边界：超过该天数的分钟桶压成小时桶
const MINUTE_TIER_MS: i64 = crate::queue::AGGREGATED_MINUTE_TIER_DAYS as i64 * 24 * 3600 * 1000;

/// 把时间点向下对齐到小时边界。
fn aligned_hour_horizon(horizon: i64) -> i64 {
    horizon - horizon.rem_euclid(HOUR_MS)
}

/// 把 24h 聚合边界向下对齐到分钟边界。
///
/// 只有完整分钟桶（`window_start + MINUTE_MS <= horizon`）才允许写入聚合表；
/// 等价地只聚合 `timestamp < aligned_horizon` 的原始行。边界落在分钟中间时，
/// 该分钟桶是残缺桶，留给原始表分桶查询，避免同 timestamp 桶重复与漏计。
pub(super) fn aligned_horizon(horizon: i64) -> i64 {
    horizon - horizon.rem_euclid(MINUTE_MS)
}

/// 降采样桶宽的取值范围（毫秒）：最短 1 秒，最长 1 天。
///
/// 上限与前端输入框的语义一致（`downsample` 单位为秒）；超出范围按边界钳制，
/// 避免调用方传 0 或极大值把 SQL 除法算成 0 桶宽 / 死循环式扫描。
const MIN_BUCKET_MS: i64 = 1_000;
const MAX_BUCKET_MS: i64 = 86_400_000;

/// 从 SQLite 读取某点位在 [start, end] 范围内的原始行，按 timestamp ASC 排序。
///
/// 仅作为 [`query_raw_ex`] 的内部原语（N-10：不再对外暴露独立的历史查询路径），
/// 返回的项按时间升序，limit 在最末裁剪（保留最新）。
pub(crate) fn query_raw_rows(
    conn: &Connection,
    point_id: &str,
    start_ms: i64,
    end_ms: i64,
    limit: usize,
) -> rusqlite::Result<Vec<QueuedItem>> {
    let lim = (limit as i64).clamp(1, HISTORY_HARD_LIMIT);
    let mut stmt = conn.prepare_cached(
        "SELECT id, point_id, device_id, value, raw_value, raw_type, quality, quality_reason, timestamp, source_ts, stale_count, value_text \
         FROM data_queue WHERE point_id = ?1 AND timestamp BETWEEN ?2 AND ?3 \
         ORDER BY timestamp DESC LIMIT ?4",
    )?;
    let rows = stmt.query_map(params![point_id, start_ms, end_ms, lim], |row| {
        Ok(QueuedItem {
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
            // 批次 C：枚举文本标签。查询期**不做规则回查**——落库时是 NULL 就
            // 如实返回 None（表示该点无枚举标签或写入时尚未支持标签）。
            value_text: row.get(11)?,
        })
    })?;
    let mut items: Vec<QueuedItem> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    items.reverse(); // 转为 ASC
    Ok(items)
}

/// 历史查询（P2-1）：原始行 / 时间桶降采样，并返回分页元信息。
///
/// 参数 `now_ms` 由调用方传入（而非在 SQL 内取当前时间），便于单测构造
/// 「24 小时前的数据」而无需等待真实时钟。
pub fn query_history_ex(
    conn: &Connection,
    point_id: &str,
    start_ms: i64,
    end_ms: i64,
    limit: usize,
    bucket_secs: Option<u32>,
    now_ms: i64,
) -> rusqlite::Result<HistoryQueryResult> {
    let lim = (limit as i64).clamp(1, HISTORY_HARD_LIMIT) as usize;
    // downsample=0 与缺省同义（关闭降采样）：前端输入框允许输入 0，但语义是"不聚合"
    let bucket_ms = bucket_secs
        .filter(|s| *s > 0)
        .map(|s| (s as i64 * 1000).clamp(MIN_BUCKET_MS, MAX_BUCKET_MS));

    let Some(bucket_ms) = bucket_ms else {
        return query_raw_ex(conn, point_id, start_ms, end_ms, lim);
    };

    let granularity = format!("second:{}", bucket_ms / 1000);
    // 聚合表只包含完整分钟桶，覆盖范围止于对齐到分钟边界的 24h 边界。
    let horizon = aligned_horizon(now_ms - AGG_HORIZON_MS);
    // 旧/新段切分点：
    // - 桶宽为 1 分钟（或更细）时直接用对齐后的 horizon，旧段读聚合表、
    //   新段读原始行，`[aligned_horizon, horizon)` 的残缺分钟桶由原始行覆盖；
    // - 桶宽 > 1 分钟时再把切分点向下对齐到 bucket_ms 边界，避免同一粗桶
    //   在旧段与新段各出现一次（同 timestamp 桶重复）。
    let split_ms = if bucket_ms >= MINUTE_MS {
        horizon - horizon.rem_euclid(bucket_ms)
    } else {
        horizon
    };
    let mut items: Vec<HistorySample> = Vec::new();

    // ① 旧段：窗口延伸到 24h 之前，且桶宽不细于聚合表粒度 → 直接读分钟聚合表。
    //    桶宽细于 1 分钟（如 5 秒）时聚合表无能为力，整段退回原始行分桶。
    let older_end = end_ms.min(split_ms);
    let old_segment = bucket_ms >= MINUTE_MS && start_ms < older_end;
    if old_segment {
        items.extend(query_aggregated_buckets(
            conn,
            point_id,
            start_ms,
            older_end,
            bucket_ms,
            (lim + 1) as i64,
        )?);
    }

    // ② 新段：窗口落在 24h 之内（含跨界窗口的近期部分）→ 原始行分桶。
    let recent_start = if bucket_ms >= MINUTE_MS {
        start_ms.max(split_ms)
    } else {
        start_ms
    };
    if recent_start <= end_ms {
        items.extend(query_raw_buckets(
            conn,
            point_id,
            recent_start,
            end_ms,
            bucket_ms,
            (lim + 1) as i64,
        )?);
    }

    // 两段在时间上不重叠且顺序递增（旧段在前），直接拼接即为 ASC
    let truncated = items.len() > lim;
    if truncated {
        items.drain(0..items.len() - lim);
    }
    let total = if truncated {
        // 只有发生截断时才需要精确总数（见 query_raw_ex 的同类处理）
        let mut total = 0i64;
        if old_segment {
            total += count_aggregated_buckets(conn, point_id, start_ms, older_end, bucket_ms)?;
        }
        if recent_start <= end_ms {
            total += count_raw_buckets(conn, point_id, recent_start, end_ms, bucket_ms)?;
        }
        total
    } else {
        items.len() as i64
    };

    Ok(HistoryQueryResult::new(items, total, granularity))
}

/// 原始行查询（无降采样）：多取 1 条用于截断判定，命中时才跑 COUNT。
fn query_raw_ex(
    conn: &Connection,
    point_id: &str,
    start_ms: i64,
    end_ms: i64,
    lim: usize,
) -> rusqlite::Result<HistoryQueryResult> {
    let mut items = query_raw_rows(conn, point_id, start_ms, end_ms, lim + 1)?;
    let truncated = items.len() > lim;
    let total = if truncated {
        conn.query_row(
            "SELECT COUNT(*) FROM data_queue WHERE point_id = ?1 AND timestamp BETWEEN ?2 AND ?3",
            params![point_id, start_ms, end_ms],
            |row| row.get::<_, i64>(0),
        )?
    } else {
        items.len() as i64
    };
    if truncated {
        let drop_n = items.len() - lim;
        items.drain(0..drop_n);
    }
    let samples: Vec<HistorySample> = items.into_iter().map(HistorySample::from_raw).collect();
    Ok(HistoryQueryResult::new(samples, total, "raw"))
}

/// 原始表按 `bucket_ms` 分桶（`ORDER BY DESC LIMIT` 取最新，返回时反转为 ASC）。
fn query_raw_buckets(
    conn: &Connection,
    point_id: &str,
    start_ms: i64,
    end_ms: i64,
    bucket_ms: i64,
    lim: i64,
) -> rusqlite::Result<Vec<HistorySample>> {
    let mut stmt = conn.prepare_cached(
        "SELECT (timestamp / ?1) * ?1 AS w, AVG(value), MIN(value), MAX(value), COUNT(*) \
         FROM data_queue WHERE point_id = ?2 AND timestamp >= ?3 AND timestamp <= ?4 \
         GROUP BY w ORDER BY w DESC LIMIT ?5",
    )?;
    let rows = stmt.query_map(
        params![
            bucket_ms,
            point_id,
            start_ms,
            end_ms,
            lim.clamp(1, HISTORY_HARD_LIMIT)
        ],
        |row| {
            Ok(HistorySample {
                timestamp: row.get(0)?,
                value: row.get(1)?,
                min_value: row.get(2)?,
                max_value: row.get(3)?,
                sample_count: row.get(4)?,
                quality: "aggregated".to_string(),
                raw_value: None,
                raw_type: None,
            })
        },
    )?;
    let mut items: Vec<HistorySample> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    items.reverse();
    Ok(items)
}

/// 聚合表按 `bucket_ms` 二次分桶。
///
/// 聚合表存的是分钟桶/小时桶，桶宽更宽时按样本数加权平均（`SUM(avg*count)/SUM(count)`），
/// 避免"平均的平均"失真；`sample_count` 为桶内原始样本数之和。
///
/// `granularity_secs <= bucket_ms / 1000`：桶宽不足 1 小时时不把小时桶混入，
/// 保证返回分辨率不超过请求桶宽；桶宽 ≥ 1 小时时分钟桶与小时桶一起加权合并。
fn query_aggregated_buckets(
    conn: &Connection,
    point_id: &str,
    start_ms: i64,
    end_ms: i64,
    bucket_ms: i64,
    lim: i64,
) -> rusqlite::Result<Vec<HistorySample>> {
    let mut stmt = conn.prepare_cached(
        "SELECT (window_start / ?1) * ?1 AS w, \
                SUM(avg_value * sample_count) / SUM(sample_count), \
                MIN(min_value), MAX(max_value), SUM(sample_count) \
         FROM data_queue_aggregated WHERE point_id = ?2 AND window_start >= ?3 AND window_start < ?4 \
           AND granularity_secs <= ?6 \
         GROUP BY w ORDER BY w DESC LIMIT ?5",
    )?;
    let rows = stmt.query_map(
        params![
            bucket_ms,
            point_id,
            start_ms,
            end_ms,
            lim.clamp(1, HISTORY_HARD_LIMIT),
            bucket_ms / 1000
        ],
        |row| {
            Ok(HistorySample {
                timestamp: row.get(0)?,
                value: row.get(1)?,
                min_value: row.get(2)?,
                max_value: row.get(3)?,
                sample_count: row.get(4)?,
                quality: "aggregated".to_string(),
                raw_value: None,
                raw_type: None,
            })
        },
    )?;
    let mut items: Vec<HistorySample> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    items.reverse();
    Ok(items)
}

fn count_raw_buckets(
    conn: &Connection,
    point_id: &str,
    start_ms: i64,
    end_ms: i64,
    bucket_ms: i64,
) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(DISTINCT (timestamp / ?1) * ?1) FROM data_queue \
         WHERE point_id = ?2 AND timestamp >= ?3 AND timestamp <= ?4",
        params![bucket_ms, point_id, start_ms, end_ms],
        |row| row.get(0),
    )
}

fn count_aggregated_buckets(
    conn: &Connection,
    point_id: &str,
    start_ms: i64,
    end_ms: i64,
    bucket_ms: i64,
) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(DISTINCT (window_start / ?1) * ?1) FROM data_queue_aggregated \
         WHERE point_id = ?2 AND window_start >= ?3 AND window_start < ?4 \
           AND granularity_secs <= ?5",
        params![bucket_ms, point_id, start_ms, end_ms, bucket_ms / 1000],
        |row| row.get(0),
    )
}

/// 采集量趋势：按 `bucket_ms` 分桶统计 `[start_ms, end_ms]` 内各质量样本数。
///
/// 桶宽钳制在 1 分钟 ~ 1 天；空桶不返回（由调用方按时间轴补零）。
pub fn query_collect_trend(
    conn: &Connection,
    start_ms: i64,
    end_ms: i64,
    bucket_ms: i64,
) -> rusqlite::Result<Vec<super::super::TrendBucket>> {
    let bucket_ms = bucket_ms.clamp(MINUTE_MS, MAX_BUCKET_MS);
    let mut stmt = conn.prepare_cached(
        "SELECT (timestamp / ?1) * ?1 AS w, COUNT(*), \
                SUM(CASE WHEN lower(quality) = 'good' THEN 1 ELSE 0 END), \
                SUM(CASE WHEN lower(quality) = 'uncertain' THEN 1 ELSE 0 END), \
                SUM(CASE WHEN lower(quality) = 'bad' THEN 1 ELSE 0 END) \
         FROM data_queue WHERE timestamp >= ?2 AND timestamp <= ?3 \
         GROUP BY w ORDER BY w ASC",
    )?;
    let rows = stmt.query_map(params![bucket_ms, start_ms, end_ms], |row| {
        Ok(super::super::TrendBucket {
            timestamp: row.get(0)?,
            total: row.get(1)?,
            good: row.get::<_, Option<i64>>(2)?.unwrap_or(0),
            uncertain: row.get::<_, Option<i64>>(3)?.unwrap_or(0),
            bad: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
        })
    })?;
    rows.collect()
}

/// 按分钟窗口聚合历史数据（P2-3）。
///
/// 把 `timestamp < now - 24h` 的原始行压成分钟桶（avg/min/max/count）写入
/// `data_queue_aggregated`，供长窗口查询直接读取。
///
/// 增量策略：从聚合表已有的最大桶（水位）**前一个桶**开始重算——
/// 边界桶可能刚跨过 24h 边界而尚未填满，重算一遍即可补齐；更早的桶不再触碰，
/// 避免每次维护都全表重扫。写入用 UPSERT 且**只允许样本数不减**：
/// 若原始行已被 retention 删掉一部分，重算出的残缺桶不会覆盖已有的完整桶。
///
/// ROI-17：水位必须**按点位**取。原实现只有一条以全表 `MAX(window_start)` 为下界的
/// 语句，全局水位单调前进，导致两类数据**永远不会被聚合**：
/// 1. 迟到数据（采集缓冲补写 / `flush_fallback` 回灌 / 时钟前跳）——timestamp 早于
///    全局水位；
/// 2. 聚合水位落后的点位——它自己的水位低于全局水位（点位中途新增、数据回填等）。
///
/// 现拆成两条语句：① 快路径保持原下界（`idx_queue_ts` 范围扫描，成本不变）；
/// ② 追赶路径以聚合表为驱动表（每点位一行，`idx_agg_point_ts` 支撑 MAX），
/// `CROSS JOIN` 强制它做外层循环，原始表按 `idx_queue_point_ts(point_id, timestamp)`
/// 做**每点位范围扫描**，只读「该点位水位前一个桶起、早于快路径下界」的行，
/// 不会退化成全表扫描。
///
/// 仍未覆盖（保留原语义，不做无界扫描）：聚合表里**完全没有**该点位、且其原始行
/// 早于全局水位（历史数据回填 / 聚合历史被磁盘压力清空后）——这类行由 ① 在其跨过
/// 24h 边界时自然纳入，不额外为它付一次全表扫描。
///
/// 返回本次写入（含更新）的桶数，供维护日志按需打印。
pub fn aggregate_minute_windows(conn: &Connection, now_ms: i64) -> rusqlite::Result<usize> {
    // 只聚合完整分钟桶：边界向下对齐到分钟，残缺桶留给原始表分桶查询。
    let horizon = aligned_horizon(now_ms - AGG_HORIZON_MS);
    // 水位：聚合表里最大的桶起点；从「水位 - 1 分钟」重算（见函数文档）。
    // 注意 MAX() 在空表上返回 NULL，必须按 Option 取值，否则会得到
    // InvalidColumnType 而不是"没有水位"。
    // 水位必须带桶粒度：小时桶覆盖 [w, w+1h)，下界取桶尾而不是桶头，
    // 否则会反复把已压入小时桶的旧原始行重新聚合成分钟桶；
    // 分钟桶回看 1 分钟以吸收同一分钟的迟到数据。
    let watermark: Option<(i64, i64)> = conn
        .query_row(
            "SELECT window_start, granularity_secs FROM data_queue_aggregated \
             ORDER BY window_start DESC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let from_ms = match watermark {
        Some((w, g)) if g >= 3600 => w.saturating_add(g.saturating_mul(1000)),
        Some((w, _)) => w.saturating_sub(MINUTE_MS),
        None => i64::MIN,
    };

    // UPSERT 尾部：只允许样本数不减（重算出的残缺桶不覆盖已有的完整桶）。
    const UPSERT_TAIL: &str = "ON CONFLICT(point_id, window_start) DO UPDATE SET \
             avg_value = excluded.avg_value, \
             min_value = excluded.min_value, \
             max_value = excluded.max_value, \
             sample_count = excluded.sample_count \
         WHERE excluded.sample_count >= data_queue_aggregated.sample_count";

    // ① 快路径：全局水位之后的新桶（口径与修复前完全一致）。
    let frontier_sql = format!(
        "INSERT INTO data_queue_aggregated \
             (point_id, window_start, avg_value, min_value, max_value, sample_count) \
         SELECT point_id, (timestamp / ?1) * ?1 AS w, AVG(value), MIN(value), MAX(value), COUNT(*) \
         FROM data_queue WHERE timestamp < ?2 AND timestamp >= ?3 \
         GROUP BY point_id, w \
         {UPSERT_TAIL}"
    );
    let mut written = conn.execute(&frontier_sql, params![MINUTE_MS, horizon, from_ms])?;

    // ② 追赶路径：按点位各自的水位补齐早于快路径下界的桶。
    // 空表（from_ms = i64::MIN）时区间为空，直接跳过。
    if from_ms > i64::MIN {
        // 追赶路径同样受完整分钟桶边界约束（时钟回拨时 from_ms 可能越过 horizon）。
        let catchup_end = from_ms.min(horizon);
        let catchup_sql = format!(
            "INSERT INTO data_queue_aggregated \
                 (point_id, window_start, avg_value, min_value, max_value, sample_count) \
             SELECT q.point_id, (q.timestamp / ?1) * ?1 AS w, \
                    AVG(q.value), MIN(q.value), MAX(q.value), COUNT(*) \
             FROM (SELECT a.point_id, \
                          CASE WHEN a.granularity_secs >= 3600 \
                               THEN a.window_start + a.granularity_secs * 1000 \
                               ELSE a.window_start - ?1 END AS start_ms \
                    FROM data_queue_aggregated a \
                    JOIN (SELECT point_id, MAX(window_start) AS wm \
                          FROM data_queue_aggregated GROUP BY point_id) m \
                      ON m.point_id = a.point_id AND m.wm = a.window_start \
                    WHERE (CASE WHEN a.granularity_secs >= 3600 \
                                THEN a.window_start + a.granularity_secs * 1000 \
                                ELSE a.window_start - ?1 END) < ?2) a \
             CROSS JOIN data_queue q \
                   ON q.point_id = a.point_id \
                  AND q.timestamp >= a.start_ms \
                  AND q.timestamp < ?2 \
             GROUP BY q.point_id, w \
             {UPSERT_TAIL}"
        );
        written += conn.execute(&catchup_sql, params![MINUTE_MS, catchup_end])?;
    }
    Ok(written)
}

/// 聚合分层：把超过 7 天的分钟桶压成小时桶（`granularity_secs = 3600`）。
///
/// 聚合表只写入 24h 之前的完整分钟桶；24h~7d 保留分钟桶，>7d 压成小时桶，
/// 行数最多降为 1/60，从而在 2% 磁盘预算内覆盖更长的保留期。
/// 重复执行幂等：小时桶按样本数加权合并，已有小时桶不会被更小样本覆盖。
pub fn rollup_aggregated_hour_windows(conn: &Connection, now_ms: i64) -> rusqlite::Result<usize> {
    let horizon = aligned_hour_horizon(now_ms - MINUTE_TIER_MS);
    // upsert 与删除旧分钟桶必须原子：中途崩溃不能留下「小时桶已写、分钟桶还在」
    // 的半状态，否则下一次 WHERE excluded.sample_count >= existing 不成立，旧分钟桶会残留。
    let tx = conn.unchecked_transaction()?;
    let pending: i64 = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM data_queue_aggregated \
                       WHERE granularity_secs = 60 AND window_start < ?1)",
        params![horizon],
        |row| row.get(0),
    )?;
    if pending == 0 {
        return Ok(0);
    }
    let written = tx.execute(
        "INSERT INTO data_queue_aggregated \
             (point_id, window_start, avg_value, min_value, max_value, sample_count, granularity_secs) \
         SELECT point_id, (window_start / ?1) * ?1 AS w, \
                SUM(avg_value * sample_count) / SUM(sample_count), \
                MIN(min_value), MAX(max_value), SUM(sample_count), 3600 \
         FROM data_queue_aggregated \
         WHERE granularity_secs = 60 AND window_start < ?2 \
         GROUP BY point_id, w \
         ON CONFLICT(point_id, window_start) DO UPDATE SET \
             avg_value = excluded.avg_value, \
             min_value = excluded.min_value, \
             max_value = excluded.max_value, \
             sample_count = excluded.sample_count, \
             granularity_secs = excluded.granularity_secs \
         WHERE excluded.sample_count >= data_queue_aggregated.sample_count",
        params![HOUR_MS, horizon],
    )?;
    tx.execute(
        "DELETE FROM data_queue_aggregated WHERE granularity_secs = 60 AND window_start < ?1",
        params![horizon],
    )?;
    tx.commit()?;
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 建最小 schema 的内存库（只含查询/聚合涉及的两张表）
    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE data_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                point_id TEXT NOT NULL, device_id TEXT NOT NULL DEFAULT '',
                value REAL NOT NULL, raw_value REAL NOT NULL, raw_type TEXT NOT NULL,
                quality TEXT NOT NULL, quality_reason TEXT NOT NULL DEFAULT '',
                timestamp INTEGER NOT NULL, source_ts INTEGER NOT NULL DEFAULT 0,
                stale_count INTEGER NOT NULL DEFAULT 0, in_flight INTEGER NOT NULL DEFAULT 0,
                dequeued_at INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0,
                value_text TEXT);
            CREATE TABLE data_queue_aggregated (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                point_id TEXT NOT NULL, window_start INTEGER NOT NULL,
                avg_value REAL NOT NULL, min_value REAL NOT NULL, max_value REAL NOT NULL,
                sample_count INTEGER NOT NULL,
                granularity_secs INTEGER NOT NULL DEFAULT 60,
                UNIQUE(point_id, window_start));",
        )
        .unwrap();
        conn
    }

    fn insert_raw(conn: &Connection, ts: i64, value: f64) {
        conn.execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp) \
             VALUES ('p', ?1, ?1, 'f64', 'good', ?2)",
            params![value, ts],
        )
        .unwrap();
    }

    #[test]
    fn aggregate_minute_windows_upserts() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        insert_raw(&conn, now - 30 * 3600 * 1000, 1.0);
        insert_raw(&conn, now - 30 * 3600 * 1000 + 5_000, 3.0);
        insert_raw(&conn, now - 60 * 60 * 1000, 9.0);

        let written = aggregate_minute_windows(&conn, now).unwrap();
        assert_eq!(written, 1, "只有 24h 之前的行参与聚合");

        // 重复执行：幂等（桶数仍为 1，样本数不被重复累加）
        assert_eq!(aggregate_minute_windows(&conn, now).unwrap(), 1);
        let (avg, min, max, count): (f64, f64, f64, i64) = conn
            .query_row(
                "SELECT avg_value, min_value, max_value, sample_count FROM data_queue_aggregated",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((avg, min, max, count), (2.0, 1.0, 3.0, 2));
    }

    #[test]
    fn aggregate_backfills_old_raw_rows_after_long_downtime() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let old_hour = ((now - 10 * 24 * 3600 * 1000) / HOUR_MS) * HOUR_MS;
        let old_ts = old_hour + 5 * MINUTE_MS;
        insert_raw(&conn, old_ts, 1.0);
        insert_raw(&conn, old_ts + 5_000, 3.0);

        // 停机超过 7 天后重启：旧原始行仍应聚合并压成小时桶，而不是被下界直接跳过
        assert_eq!(aggregate_minute_windows(&conn, now).unwrap(), 1);
        assert_eq!(rollup_aggregated_hour_windows(&conn, now).unwrap(), 1);
        let (w, avg, count, granularity): (i64, f64, i64, i64) = conn
            .query_row(
                "SELECT window_start, avg_value, sample_count, granularity_secs \
                 FROM data_queue_aggregated",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((w, avg, count, granularity), (old_hour, 2.0, 2, 3600));

        // 再次聚合：小时桶水位取桶尾，不会把旧原始行反复重算成分钟桶
        assert_eq!(aggregate_minute_windows(&conn, now).unwrap(), 0);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM data_queue_aggregated", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let res = query_history_ex(
            &conn,
            "p",
            old_hour,
            old_hour + HOUR_MS,
            100,
            Some(3600),
            now,
        )
        .unwrap();
        assert_eq!(res.items.len(), 1);
        assert_eq!(res.items[0].value, 2.0);
        assert_eq!(res.items[0].sample_count, 2);
    }

    #[test]
    fn rollup_aggregated_hour_windows_rolls_old_minute_buckets() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let old_hour = ((now - 8 * 24 * 3600 * 1000) / HOUR_MS) * HOUR_MS;
        // 同一个小时内两个分钟桶：1.0 与 3.0
        for (i, val) in [(0i64, 1.0f64), (1, 3.0)] {
            conn.execute(
                "INSERT INTO data_queue_aggregated \
                 (point_id, window_start, avg_value, min_value, max_value, sample_count) \
                 VALUES ('p', ?1, ?2, ?2, ?2, 1)",
                params![old_hour + i * MINUTE_MS, val],
            )
            .unwrap();
        }
        let written = rollup_aggregated_hour_windows(&conn, now).unwrap();
        assert_eq!(written, 1);
        let rows: Vec<(i64, f64, f64, f64, i64, i64)> = conn
            .prepare(
                "SELECT window_start, avg_value, min_value, max_value, sample_count, granularity_secs \
                 FROM data_queue_aggregated",
            )
            .unwrap()
            .query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(rows, vec![(old_hour, 2.0, 1.0, 3.0, 2, 3600)]);

        // 幂等：没有新的旧分钟桶时不重复写入
        assert_eq!(rollup_aggregated_hour_windows(&conn, now).unwrap(), 0);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM data_queue_aggregated", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );

        // 旧段查询：桶宽 1 分钟读不到已压成小时桶的旧数据；桶宽 1 小时可读到
        let res60 =
            query_history_ex(&conn, "p", old_hour, old_hour + HOUR_MS, 100, Some(60), now).unwrap();
        assert!(res60.items.is_empty(), "分钟桶查询不应混入小时桶");
        let res3600 = query_history_ex(
            &conn,
            "p",
            old_hour,
            old_hour + HOUR_MS,
            100,
            Some(3600),
            now,
        )
        .unwrap();
        assert_eq!(res3600.items.len(), 1);
        assert_eq!(res3600.items[0].timestamp, old_hour);
        assert_eq!(res3600.items[0].value, 2.0);
        assert_eq!(res3600.items[0].sample_count, 2);

        // 7 天内的分钟桶不参与小时压桶
        let recent = ((now - 3 * 24 * 3600 * 1000) / MINUTE_MS) * MINUTE_MS;
        conn.execute(
            "INSERT INTO data_queue_aggregated \
             (point_id, window_start, avg_value, min_value, max_value, sample_count) \
             VALUES ('p', ?1, 5.0, 5.0, 5.0, 1)",
            params![recent],
        )
        .unwrap();
        assert_eq!(rollup_aggregated_hour_windows(&conn, now).unwrap(), 0);
        let kept: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM data_queue_aggregated WHERE window_start = ?1 AND granularity_secs = 60",
                params![recent],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept, 1);
    }

    #[test]
    fn query_ex_merges_agg_and_raw_segments() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let old_ts = now - 30 * 3600 * 1000;
        insert_raw(&conn, old_ts, 1.0);
        insert_raw(&conn, old_ts + 5_000, 3.0);
        insert_raw(&conn, now - 60 * 60 * 1000, 9.0);
        aggregate_minute_windows(&conn, now).unwrap();

        let result =
            query_history_ex(&conn, "p", now - 48 * 3600 * 1000, now, 100, Some(60), now).unwrap();
        assert_eq!(result.items.len(), 2);
        assert_eq!(result.items[0].sample_count, 2);
        assert_eq!(result.items[0].value, 2.0);
        assert_eq!(result.items[1].value, 9.0);
        assert_eq!(result.total, 2);
        assert!(!result.truncated);

        // 聚合表读到的桶，其 timestamp 必须对齐到分钟
        assert_eq!(result.items[0].timestamp % MINUTE_MS, 0);
    }

    /// 双段（旧段读聚合表 + 新段原始分桶）同时命中且总量超过 limit 时，
    /// `total` 必须是两段计数的**精确和**，不能靠 items.len() 凑。
    ///
    /// 这条用例专门覆盖「只有截断时才跑 COUNT」的路径：不截断时 total 直接取
    /// items.len()，两个 count_* 函数根本不会被调用，它们的返回值改成常量
    /// （Ok(0)/Ok(1)/Ok(-1)）也就测不出来。
    #[test]
    fn query_ex_two_segments_truncated_total_is_exact() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let horizon = now - AGG_HORIZON_MS;
        // 旧段：3 个不同的分钟桶，且相隔 15 分钟以保证在 10 分钟桶下仍各占一格
        let old = now - 30 * 3600 * 1000;
        insert_raw(&conn, old, 1.0);
        insert_raw(&conn, old + 15 * 60_000, 2.0);
        insert_raw(&conn, old + 30 * 60_000, 3.0);
        // 新段：2 个不同的 10 分钟桶（都落在 24h 之内，只能原始行分桶）
        insert_raw(&conn, now - 60 * 60 * 1000, 7.0);
        insert_raw(&conn, now - 80 * 60 * 1000, 8.0);
        assert_eq!(aggregate_minute_windows(&conn, now).unwrap(), 3);

        // 桶宽 10 分钟（≥ 1 分钟，旧段走聚合表）；limit=3 < 总桶数 5 → 截断
        let r =
            query_history_ex(&conn, "p", now - 48 * 3600 * 1000, now, 3, Some(600), now).unwrap();
        assert!(r.truncated, "5 个桶超过 limit=3，必须判为截断");
        assert_eq!(r.returned, 3);
        assert_eq!(r.total, 5, "total 应为聚合段 3 桶 + 原始段 2 桶");
        assert_eq!(r.granularity, "second:600");
        // 截断保留的是**最新**的 3 个桶：新段 2 个 + 旧段里最晚的 1 个
        let horizon_bucket = (horizon / MINUTE_MS) * MINUTE_MS;
        assert!(
            r.items.iter().any(|s| s.timestamp >= horizon_bucket),
            "截断后应保留新段（24h 内）的桶"
        );
    }

    /// 桶宽细于 1 分钟时不读聚合表，整段退回原始行分桶——即使窗口跨过 24h。
    ///
    /// 这条用例把 `旧段条件` 里的 `bucket_ms >= MINUTE_MS` 与 `start_ms < older_end`
    /// 两半分别钉住：桶宽 5 秒时两个条件都应为「不读聚合表」。
    #[test]
    fn query_ex_sub_minute_bucket_skips_aggregated_table() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let old = now - 30 * 3600 * 1000;
        insert_raw(&conn, old, 1.0);
        insert_raw(&conn, old + 5_000, 3.0);
        insert_raw(&conn, now - 60 * 60 * 1000, 9.0);
        aggregate_minute_windows(&conn, now).unwrap();

        // 5 秒桶：三行原始数据分别在 3 个不同的 5 秒桶里
        let r =
            query_history_ex(&conn, "p", now - 48 * 3600 * 1000, now, 100, Some(5), now).unwrap();
        assert_eq!(r.items.len(), 3, "细桶必须扫原始表，不能走聚合表");
        assert_eq!(r.granularity, "second:5");
        assert_eq!(r.total, 3);
        assert!(!r.truncated);
    }

    /// 原始行查询：条数正好等于 limit 时不算截断（`>` 不能写成 `>=`）。
    #[test]
    fn query_raw_ex_exact_limit_is_not_truncated() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        for i in 0..6 {
            insert_raw(&conn, now - (6 - i) * 1_000, i as f64);
        }
        let r = query_history_ex(&conn, "p", now - 60_000, now, 6, None, now).unwrap();
        assert_eq!(r.returned, 6);
        assert_eq!(r.total, 6);
        assert!(!r.truncated, "正好 limit 条不算截断");
    }

    /// 原始行查询：limit=1 且只有溢出 1 条时，只丢弃溢出那一行（`-` 不能写成 `/`）。
    #[test]
    fn query_raw_ex_drops_only_overflow_row() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        insert_raw(&conn, now - 2_000, 1.0);
        insert_raw(&conn, now - 1_000, 2.0);
        let r = query_history_ex(&conn, "p", now - 60_000, now, 1, None, now).unwrap();
        assert_eq!(r.returned, 1, "只应丢掉溢出的 1 行，保留 1 行");
        assert_eq!(r.total, 2);
        assert!(r.truncated);
        assert_eq!(r.items[0].value, 2.0, "保留的应是最新那行");
    }

    /// 增量聚合：已有水位时只重算「水位所在的桶」，不回头重扫更早的桶。
    ///
    /// 水位减的是 `MINUTE_MS`（毫秒偏移），若误写成除法会退化成从
    /// 「时间戳/60000」这么小的位置重扫，把所有历史桶都重算一遍。
    #[test]
    fn aggregate_minute_windows_recomputes_only_watermark_bucket() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let old = now - 30 * 3600 * 1000;
        insert_raw(&conn, old, 1.0);
        insert_raw(&conn, old + 180_000, 3.0); // 相隔 3 分钟 → 2 个桶
        assert_eq!(
            aggregate_minute_windows(&conn, now).unwrap(),
            2,
            "首次聚合两个桶"
        );

        // 第二次：水位 = 较晚那个桶，只重算它自己 → 写入 1 行
        assert_eq!(
            aggregate_minute_windows(&conn, now).unwrap(),
            1,
            "只重算水位桶"
        );
    }

    #[test]
    fn query_ex_raw_and_bucket_limits() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        for i in 0..6 {
            insert_raw(&conn, now - (6 - i) * 1_000, i as f64);
        }
        // 原始行 + limit 截断
        let raw = query_history_ex(&conn, "p", now - 60_000, now, 3, None, now).unwrap();
        assert_eq!((raw.returned, raw.total, raw.truncated), (3, 6, true));
        // 10 秒桶 → 6 条压成 1 个桶
        let bucketed = query_history_ex(&conn, "p", now - 60_000, now, 10, Some(10), now).unwrap();
        assert_eq!(bucketed.items.len(), 1);
        assert_eq!(bucketed.granularity, "second:10");
        assert_eq!(bucketed.items[0].sample_count, 6);
    }

    /// 回归：24h 边界未对齐到分钟时，聚合表只能写入完整分钟桶。
    ///
    /// 残缺边界分钟桶必须留给原始行分桶，否则旧段（聚合表）与新段（原始行）
    /// 会产出同 timestamp 桶重复，且 `[aligned_horizon, horizon)` 的样本丢失。
    #[test]
    fn query_ex_unaligned_horizon_keeps_partial_bucket_in_raw_segment() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let horizon = now - AGG_HORIZON_MS;
        let aligned = aligned_horizon(horizon);
        assert_ne!(aligned, horizon, "用例前提：horizon 必须未整分钟对齐");
        assert_eq!(aligned % MINUTE_MS, 0);

        // 完整分钟桶（aligned 前一分钟）
        insert_raw(&conn, aligned - 30_000, 1.0);
        // 残缺边界分钟桶 [aligned, aligned+60s)：一条在 horizon 前、一条在 horizon 后
        insert_raw(&conn, aligned + 5_000, 2.0);
        assert!(aligned + 5_000 < horizon);
        insert_raw(&conn, aligned + 30_000, 4.0);
        assert!(aligned + 30_000 >= horizon);
        // 近期原始行
        insert_raw(&conn, now - 3_600_000, 9.0);

        assert_eq!(
            aggregate_minute_windows(&conn, now).unwrap(),
            1,
            "只允许完整分钟桶写入聚合表"
        );
        let mut stmt = conn
            .prepare("SELECT window_start FROM data_queue_aggregated ORDER BY window_start")
            .unwrap();
        let agg_ws: Vec<i64> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(agg_ws, vec![aligned - MINUTE_MS]);
        assert!(!agg_ws.contains(&aligned), "残缺边界桶不得写入聚合表");

        let r =
            query_history_ex(&conn, "p", now - 48 * 3600 * 1000, now, 100, Some(60), now).unwrap();
        let ts: Vec<i64> = r.items.iter().map(|s| s.timestamp).collect();
        let recent_bucket = ((now - 3_600_000) / MINUTE_MS) * MINUTE_MS;
        assert_eq!(
            ts,
            vec![aligned - MINUTE_MS, aligned, recent_bucket],
            "不得出现同 timestamp 桶重复，边界分钟桶由原始行覆盖"
        );
        assert_eq!(r.items[0].sample_count, 1);
        assert_eq!(
            r.items[1].sample_count, 2,
            "边界分钟桶内 horizon 前后的两条原始行都必须计入"
        );
        assert_eq!(r.items[1].value, 3.0);
        assert_eq!(r.total, 3);
    }

    /// 回归：桶宽大于 1 分钟时，旧/新段切分点也要对齐到 bucket_ms，
    /// 否则跨切分点的粗桶会在两段各出现一次（同 timestamp 桶重复）。
    #[test]
    fn query_ex_coarse_bucket_boundary_not_duplicated() {
        let conn = mem_db();
        let now = 1_700_000_000_000i64;
        let aligned = aligned_horizon(now - AGG_HORIZON_MS);
        let split = aligned - aligned.rem_euclid(600_000);
        assert!(split < aligned, "用例前提：分钟边界不是 10 分钟桶边界");

        // 更早的完整桶：走聚合表
        insert_raw(&conn, split - 120_000, 5.0);
        // 位于 [split, aligned) 的完整分钟桶：交给原始行覆盖
        insert_raw(&conn, aligned - 30_000, 1.0);
        // 边界残缺桶：aligned + 5s
        insert_raw(&conn, aligned + 5_000, 2.0);
        aggregate_minute_windows(&conn, now).unwrap();

        let r =
            query_history_ex(&conn, "p", now - 48 * 3600 * 1000, now, 100, Some(600), now).unwrap();
        let ts: Vec<i64> = r.items.iter().map(|s| s.timestamp).collect();
        let uniq: std::collections::HashSet<i64> = ts.iter().copied().collect();
        assert_eq!(uniq.len(), ts.len(), "旧/新段不得产生重复 timestamp 桶");
        let boundary = r
            .items
            .iter()
            .find(|s| s.timestamp == split)
            .expect("边界粗桶必须存在");
        assert_eq!(
            boundary.sample_count, 2,
            "边界粗桶应包含 aligned-30s 与 aligned+5s 两条样本"
        );
        assert_eq!(r.total, 2);
    }
}
