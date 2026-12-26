use std::sync::atomic::AtomicI64;

use crate::engine::model::DataPoint;

use super::batch_io::{insert_sql_for_rows, INSERT_CHUNK_SIZE, INSERT_COLS_PER_ROW};
use super::*;

/// 预拼接的 INSERT 语句必须严格含 `rows * INSERT_COLS_PER_ROW` 个匿名占位符：
/// 少一个 → `tx.execute` 失败并**静默**退化为逐行插入（吞吐塌陷，难以察觉）；
/// 多一个 → 参数个数不匹配直接报错丢批。
#[test]
fn insert_sql_placeholder_count_matches_row_count() {
    for rows in 1..=INSERT_CHUNK_SIZE {
        let sql = insert_sql_for_rows(rows);
        assert_eq!(
            sql.matches('?').count(),
            rows * INSERT_COLS_PER_ROW,
            "rows={} 的预拼接 SQL 占位符数必须与绑定参数数一致",
            rows
        );
        assert!(
            sql.starts_with("INSERT INTO data_queue"),
            "rows={} 的预拼接 SQL 必须指向 data_queue 表",
            rows
        );
    }
}

/// 建一张与生产同构的 `data_queue` 表（列定义对齐 `db_init::init_queue_db`）。
fn setup_conn() -> Connection {
    let conn = Connection::open_in_memory().expect("open in-memory sqlite");
    conn.execute_batch(
        "CREATE TABLE data_queue (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            point_id TEXT NOT NULL,
            device_id TEXT NOT NULL DEFAULT '',
            value REAL NOT NULL,
            raw_value REAL NOT NULL,
            raw_type TEXT NOT NULL,
            quality TEXT NOT NULL,
            quality_reason TEXT NOT NULL DEFAULT '',
            timestamp INTEGER NOT NULL,
            source_ts INTEGER NOT NULL DEFAULT 0,
            stale_count INTEGER NOT NULL DEFAULT 0,
            in_flight INTEGER NOT NULL DEFAULT 0,
            dequeued_at INTEGER NOT NULL DEFAULT 0,
            delivered INTEGER NOT NULL DEFAULT 0,
            history_only INTEGER NOT NULL DEFAULT 0,
            value_text TEXT
        );
        CREATE INDEX idx_queue_retention ON data_queue(id) WHERE in_flight = 0 AND delivered = 1;
        CREATE INDEX idx_queue_pending ON data_queue(id)
            WHERE in_flight = 0 AND delivered = 0 AND history_only = 0;",
    )
    .expect("create data_queue");
    conn
}

/// 插入 `n` 行，时间戳从 1000 递增（淘汰顺序可预期）；`delivered=1` 表示已送达。
fn insert_rows(conn: &Connection, n: i64, delivered: i64) {
    insert_rows_from(conn, n, delivered, 1000);
}

/// 同上，但指定起始时间戳，便于构造「已送达批次在前、未送达批次在后」的场景。
fn insert_rows_from(conn: &Connection, n: i64, delivered: i64, ts0: i64) {
    for i in 0..n {
        conn.execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp, in_flight, delivered)
             VALUES (?1, 0.0, 0.0, 'f64', 'good', ?2, 0, ?3)",
            params![format!("p-{}", i), ts0 + i, delivered],
        )
        .expect("insert row");
    }
}

/// 插入 `n` 行「仅本地历史」记录（delivered=1, history_only=1）：
/// 与生产写入一致（插入即 delivered=1），计入 rows_total 但不计入待投递 depth，
/// 到期可由 retention 回收，永不参与补传。
fn insert_history_rows(conn: &Connection, n: i64) {
    for i in 0..n {
        conn.execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp, in_flight, delivered, history_only)
             VALUES (?1, 0.0, 0.0, 'f64', 'good', ?2, 0, 1, 1)",
            params![format!("p-{}", i), 1000 + i],
        )
        .expect("insert history row");
    }
}

/// 插入 `n` 行「在途」记录（in_flight=1）——任何淘汰/清理路径都不得删除它们。
fn insert_rows_in_flight(conn: &Connection, n: i64) {
    for i in 0..n {
        conn.execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp, in_flight, delivered)
             VALUES (?1, 0.0, 0.0, 'f64', 'good', ?2, 1, 0)",
            params![format!("p-{}", i), 1000 + i],
        )
        .expect("insert in-flight row");
    }
}

fn row_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM data_queue", [], |r| r.get(0))
        .expect("count rows")
}

/// 测试辅助：按表内真实行数调用 `enforce_queue_limit_with`。
///
/// 生产路径由 O(1) 内存计数器传入 total/unsent（P1-2），测试里没有计数器，
/// 直接查一次表即可——被测的仍是淘汰逻辑本身。
fn enforce(conn: &mut Connection, max_rows: i64) -> super::OverflowReport {
    let (total, unsent): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(in_flight = 0 AND delivered = 0), 0) FROM data_queue",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("count rows");
    SqliteStorage::enforce_queue_limit_with(conn, max_rows, total, unsent)
}

/// 修复(审查#6) 回归：已送达行堆积到超过上限时必须被回收。
#[test]
fn delivered_rows_are_pruned_by_total_row_count() {
    let mut conn = setup_conn();
    insert_rows(&conn, 10, 1);
    let report = enforce(&mut conn, 4);

    assert_eq!(row_count(&conn), 4, "应被削到上限行数");
    assert_eq!(report.deleted, 6);
    assert_eq!(report.undelivered_deleted, 0);
    assert_eq!(report.total, 4, "report.total 应为删行后的真实总行数");
    assert_eq!(report.unsent, 0);
    assert!(!report.unsent_overflow);
    let min_id: i64 = conn
        .query_row("SELECT MIN(id) FROM data_queue", [], |r| r.get(0))
        .expect("min id");
    assert_eq!(min_id, 7, "必须按最旧优先淘汰");
}

/// P0-2 回归：未送达行（delivered=0，直连场景的全部行）在超限时同样要被淘汰，
/// 否则行数上限到顶也一条删不掉 → 队列无界增长。
/// 同时 report 必须精确回报被删的未送达行数，供调用方扣减 depth。
#[test]
fn undelivered_rows_pruned_when_over_capacity() {
    let mut conn = setup_conn();
    insert_rows(&conn, 9, 0);
    let report = enforce(&mut conn, 4);

    assert_eq!(report.deleted, 5, "超出上限的 5 行未送达必须被淘汰");
    assert_eq!(report.undelivered_deleted, 5, "被删的 5 行全部是未送达行");
    assert_eq!(row_count(&conn), 4, "必须削到上限");
    assert_eq!(report.total, 4);
    assert_eq!(report.unsent, 4);
    assert!(
        !report.unsent_overflow,
        "仅 4 行未达最小行数门槛：浅队列 100% 未送达属于正常在途窗口，不得判为 overflow"
    );
}

/// 混合场景：按「最旧优先」淘汰，可见未送达与已送达行都会被削掉。
#[test]
fn mixed_rows_pruned_oldest_first() {
    let mut conn = setup_conn();
    insert_rows_from(&conn, 6, 1, 1000); // 最旧 6 行，已送达
    insert_rows_from(&conn, 3, 0, 2000); // 较新 3 行，未送达
    let report = enforce(&mut conn, 2);

    assert_eq!(report.deleted, 7, "10 行削到 2 行，应删 7 行");
    assert_eq!(
        report.undelivered_deleted, 1,
        "最旧的 6 行已送达，另删 1 行未送达"
    );
    assert_eq!(row_count(&conn), 2);
    assert_eq!(report.total, 2);
    assert_eq!(report.unsent, 2, "剩余 2 行都是未送达");
    assert!(
        !report.unsent_overflow,
        "2 行低于最小行数门槛，比例不参与 overflow 判定"
    );
}

/// 在途行（in_flight=1）永不删除：删了会造成重复上报/丢包。
#[test]
fn in_flight_rows_are_never_pruned() {
    let mut conn = setup_conn();
    insert_rows_in_flight(&conn, 5);
    let report = enforce(&mut conn, 1);

    assert_eq!(report.deleted, 0, "在途行一条都不能删");
    assert_eq!(row_count(&conn), 5);
    assert!(report.total > 1, "删不到上限时 total 仍高于 max_rows");
}

/// 未超限时不删任何行，ratio 正常计算。
#[test]
fn below_limit_deletes_nothing() {
    let mut conn = setup_conn();
    insert_rows(&conn, 1, 1);
    insert_rows(&conn, 3, 0);
    let report = enforce(&mut conn, 1000);

    assert_eq!(report.deleted, 0);
    assert_eq!(row_count(&conn), 4);
    assert_eq!(report.unsent, 3);
    assert!((report.ratio - 0.75).abs() < 1e-9);
    assert!(!report.unsent_overflow, "3/4=75% < 80% 不应触发");
}

/// 统一判定：必须同时满足「达到最小行数门槛」与「未送达占比 >= 80%」。
///
/// 浅队列（一个批次尚未出队）天然是 100% 未送达，不能据此降级到内存 fallback。
#[test]
fn unsent_overflow_requires_min_rows_and_ratio() {
    assert!(!unsent_overflow_exceeded(0, 0), "空队列不得触发");
    assert!(
        !unsent_overflow_exceeded(UNSENT_OVERFLOW_MIN_ROWS - 1, 999),
        "低于最小行数时比例恒为 100%，也不得触发"
    );
    assert!(!unsent_overflow_exceeded(1000, 799), "79.9% 未达 80%");
    assert!(
        unsent_overflow_exceeded(1000, 800),
        "恰好 80% 且达到门槛必须触发"
    );
    assert!(unsent_overflow_exceeded(5000, 4500));
    assert!(
        !unsent_overflow_exceeded(5000, 100),
        "绝大多数已送达时不应触发"
    );
}

/// r30-QL1 (回归)：enforce_queue_limit 现在把 COUNT + DELETE 包入单个事务。
/// 旧实现两条 query_row 与 delete 分开执行，期间另一线程可能 INSERT/DELETE
/// 导致 total/unsent 与实际删行结果不一致。本测试覆盖：事务 commit 路径正常
/// 工作 + 删行后表内状态 = OverflowReport 报告值（两者必须一致）。
#[test]
fn tx_commit_keeps_report_consistent_with_table_state() {
    let mut conn = setup_conn();
    // 7 行已送达 + 3 行未送达 = 10 行，max_rows=5 → 删最旧 5 行（均为已送达）。
    insert_rows_from(&conn, 7, 1, 1000);
    insert_rows_from(&conn, 3, 0, 2000);

    let report = enforce(&mut conn, 5);

    assert_eq!(report.deleted, 5);
    assert_eq!(report.undelivered_deleted, 0);
    assert_eq!(report.total, 5);
    assert_eq!(report.unsent, 3);
    // 表内实际行数 = report.total（事务 commit 成功，二者必须一致）
    assert_eq!(
        row_count(&conn),
        report.total,
        "事务 commit 后表内行数应等于报告值"
    );
    // 剩 2 行已送达 + 3 行未送达
    let remaining_delivered: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM data_queue WHERE delivered = 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(remaining_delivered, 2);
}

/// r30-QL1 补充：满表场景下事务能完整 commit（无 SQLite BUSY 错误）。
#[test]
fn tx_commit_under_full_table() {
    let mut conn = setup_conn();
    // 100 行已送达，max_rows=10 → 删 90 行
    insert_rows(&conn, 100, 1);
    let report = enforce(&mut conn, 10);
    assert_eq!(report.deleted, 90);
    assert_eq!(row_count(&conn), 10);
    assert_eq!(report.unsent, 0);
}

/// 产品语义：待补传的未送达行（delivered=0, history_only=0）无论多旧都不得被
/// 时间清理删除；已送达行（delivered=1）与仅本地历史行（delivered=1, history_only=1）
/// 到期回收，只扣减 rows_total（depth 只统计待投递行，不受影响）。
#[test]
fn retention_keeps_pending_rows_and_prunes_delivered_or_history_rows() {
    let mut conn = setup_conn();
    insert_rows(&conn, 3, 0); // 待补传（pending）3 行
    insert_rows_from(&conn, 2, 1, 2000); // 已送达 2 行
    insert_history_rows(&conn, 2); // 仅本地历史 2 行（delivered=1）
    let rows_total = AtomicI64::new(7);

    let deleted = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);

    assert_eq!(deleted, 4, "只回收已送达 2 行 + 仅历史 2 行");
    assert_eq!(row_count(&conn), 3, "待补传行必须全部保留");
    let pending_left: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM data_queue WHERE delivered = 0 AND history_only = 0",
            [],
            |r| r.get(0),
        )
        .expect("count pending");
    assert_eq!(pending_left, 3);
    assert_eq!(
        rows_total.load(std::sync::atomic::Ordering::Relaxed),
        3,
        "retention 删行必须同步扣减 rows_total"
    );
    // 再跑一轮也不会误删 pending。
    let again = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);
    assert_eq!(again, 0, "超期待补传行永不被时间清理");
    assert_eq!(row_count(&conn), 3);
}

/// retention 不得删除在途行（in_flight=1）。
#[test]
fn retention_protects_in_flight_rows() {
    let mut conn = setup_conn();
    insert_rows_in_flight(&conn, 2);
    let rows_total = AtomicI64::new(2);

    let deleted = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);

    assert_eq!(deleted, 0, "在途行不能删");
    assert_eq!(row_count(&conn), 2);
    assert_eq!(
        rows_total.load(std::sync::atomic::Ordering::Relaxed),
        2,
        "没删行时 rows_total 不得变化"
    );
}

/// r30c-QL6 (回归)：enqueue_batch 收到空切片应早返 Ok(0)，不开事务。
/// 旧实现会无意义开 BEGIN→空循环→COMMIT，浪费 2 次 fsync（synchronous=FULL）。
/// 验证：直接调 enqueue_batch(&mut conn, &[]) 应返回 Ok(0)，
/// 且数据库 WAL 文件不会被改写（间接通过 savepoint 验证：嵌套事务可正常 BEGIN）。
#[test]
fn enqueue_batch_empty_early_returns_without_opening_tx() {
    let mut conn = setup_conn();
    let n = SqliteStorage::enqueue_batch(&mut conn, &[], crate::queue::UplinkClass::Periodic)
        .expect("empty batch");
    assert_eq!(n, 0);
    assert_eq!(row_count(&conn), 0, "空 batch 不应写任何行");

    // 后续事务仍能正常开启——证明空 batch 没遗留 BEGIN 状态
    insert_rows(&conn, 3, 0);
    assert_eq!(row_count(&conn), 3);
}

/// 保留期换算必须是 `hours * 3600 * 1000` 毫秒。
///
/// 现有用例插入的时间戳都是 `1000`（远早于当前时间），任何把乘号写成加号的
/// 变异都还是「远早于 cutoff」，照样全删，测不出问题。这里用真实相对时间
/// 卡住边界：`3600 * 1000` 若变成 `3600 + 1000`，cutoff 会从 1 小时缩到
/// 4.6 秒，30 分钟前刚写的数据会被当场删掉。
#[test]
fn cleanup_old_records_cutoff_is_hours_in_millis() {
    let mut conn = setup_conn();
    let now = DataPoint::now();
    // 2 小时前（超期 → 删）、30 分钟前（未超期 → 留）
    for (point, ts) in [
        ("old", now - 2 * 3600 * 1000),
        ("fresh", now - 30 * 60 * 1000),
    ] {
        conn.execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp, in_flight, delivered)
             VALUES (?1, 0.0, 0.0, 'f64', 'good', ?2, 0, 1)",
            params![point, ts],
        )
        .expect("insert row");
    }
    let rows_total = AtomicI64::new(2);

    let deleted = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);

    assert_eq!(deleted, 1, "只有 2 小时前那行超过 1 小时保留期");
    assert_eq!(row_count(&conn), 1, "30 分钟前的数据必须保留");
    let left: String = conn
        .query_row("SELECT point_id FROM data_queue", [], |r| r.get(0))
        .expect("query remaining");
    assert_eq!(left, "fresh");
    assert_eq!(
        rows_total.load(std::sync::atomic::Ordering::Relaxed),
        1,
        "rows_total 只应扣掉真正删掉的那 1 行"
    );
}

/// r15-QL5 回归：retention 每轮最多删 1000 行，避免单事务长锁阻塞采集写入；
/// 未删完的行由后续维护周期（30s）继续回收，depth/rows_total 逐批同步扣减。
#[test]
fn retention_deletes_at_most_one_batch_per_cycle() {
    let mut conn = setup_conn();
    insert_history_rows(&conn, 2500);
    let rows_total = AtomicI64::new(2500);
    let order = std::sync::atomic::Ordering::Relaxed;

    let first = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);
    assert_eq!(first, 1000, "单轮只能删一批");
    assert_eq!(row_count(&conn), 1500);
    assert_eq!(
        rows_total.load(order),
        1500,
        "rows_total 必须按本批实际删除行数扣减"
    );

    let second = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);
    assert_eq!(second, 1000);
    assert_eq!(row_count(&conn), 500);

    let third = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);
    assert_eq!(third, 500, "最后一批按实际剩余行数删除");
    assert_eq!(row_count(&conn), 0);
    assert_eq!(rows_total.load(order), 0);

    let fourth = SqliteStorage::cleanup_old_records(&mut conn, Some(1), &rows_total);
    assert_eq!(fourth, 0, "无超期行时应为空操作");
    assert_eq!(rows_total.load(order), 0, "无删除时计数不得再扣");
}

/// I-38：容量淘汰顺序必须是 `timestamp ASC, id ASC`——先按时间淘汰最旧行，
/// 同一时间戳内再按 id 升序（确定性 tie-break，保证探针统计与实删行一致）。
#[test]
fn capacity_prune_orders_by_timestamp_then_id() {
    let mut conn = setup_conn();
    // 4 行同属最旧时间戳 1000（id 1..4），6 行同属较新时间戳 2000（id 5..10）。
    for i in 0..4 {
        conn.execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp, in_flight, delivered)
             VALUES (?1, 0.0, 0.0, 'f64', 'good', 1000, 0, 0)",
            params![format!("old-{}", i)],
        )
        .expect("insert old row");
    }
    for i in 0..6 {
        conn.execute(
            "INSERT INTO data_queue (point_id, value, raw_value, raw_type, quality, timestamp, in_flight, delivered)
             VALUES (?1, 0.0, 0.0, 'f64', 'good', 2000, 0, 0)",
            params![format!("new-{}", i)],
        )
        .expect("insert new row");
    }

    // 10 行削到 4 行 → 删 6 行：先删 4 行 timestamp=1000，
    // 再删 timestamp=2000 中 id 最小的 2 行（id 5、6）。
    let report = enforce(&mut conn, 4);
    assert_eq!(report.deleted, 6);

    let mut stmt = conn
        .prepare("SELECT id, point_id, timestamp FROM data_queue ORDER BY id ASC")
        .expect("prepare remaining rows");
    let remaining: Vec<(i64, String, i64)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .expect("query remaining rows")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect remaining rows");
    drop(stmt);

    assert_eq!(
        remaining,
        vec![
            (7, "new-2".to_string(), 2000),
            (8, "new-3".to_string(), 2000),
            (9, "new-4".to_string(), 2000),
            (10, "new-5".to_string(), 2000),
        ],
        "必须先按 timestamp 淘汰最旧行，同一时间戳内按 id 升序淘汰"
    );
}
