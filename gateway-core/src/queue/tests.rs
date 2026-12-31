use super::helpers::backlog_alarm_edge;
use super::*;
use crate::engine::model::DataPoint;
use crate::engine::model::Quality;

fn make_point(id: &str, value: f64) -> DataPoint {
    let now = DataPoint::now();
    DataPoint {
        point_id: id.into(),
        device_id: "dev1".into(),
        value,
        raw_value: value,
        raw_type: "u16".into(),
        quality: Quality::Good,
        quality_reason: "".into(),
        timestamp: now,
        source_ts: now,
        stale_count: 0,
        value_text: None,
    }
}

#[tokio::test]
async fn test_enqueue_dequeue_ack() {
    let queue = DataQueue::new_memory().unwrap();

    assert!(queue.is_empty().await);

    queue
        .enqueue(vec![make_point("p1", 1.0), make_point("p2", 2.0)])
        .await
        .unwrap();
    assert_eq!(queue.len().await, 2);

    let items = queue.dequeue(10).await.unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].point_id, "p1");
    assert_eq!(items[1].point_id, "p2");

    // dequeue 后仍在队列中（in_flight），ack 后才删除
    assert_eq!(queue.len().await, 2);

    let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
    queue.ack(ids).await.unwrap();
    assert_eq!(queue.len().await, 0);
    assert!(queue.is_empty().await);
}

#[tokio::test]
async fn test_dequeue_respects_limit() {
    let queue = DataQueue::new_memory().unwrap();

    let points: Vec<DataPoint> = (0..5)
        .map(|i| make_point(&format!("p{}", i), i as f64))
        .collect();
    queue.enqueue(points).await.unwrap();

    let first = queue.dequeue(2).await.unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].point_id, "p0");

    // ack 第一批后再取第二批
    let ids: Vec<i64> = first.iter().map(|i| i.id).collect();
    queue.ack(ids).await.unwrap();

    let second = queue.dequeue(10).await.unwrap();
    assert_eq!(second.len(), 3);
    assert_eq!(second[0].point_id, "p2");
}

#[tokio::test]
async fn test_history_query() {
    let queue = DataQueue::new_memory().unwrap();

    queue
        .enqueue(vec![make_point("p1", 1.0), make_point("p2", 2.0)])
        .await
        .unwrap();

    // history_ex 按 point_id + 时间范围查询（N-10 起为唯一历史查询入口）
    let hist = queue
        .history_ex("p1", 0, i64::MAX, 100, None)
        .await
        .unwrap();
    assert_eq!(hist.items.len(), 1);
    assert_eq!(hist.items[0].value, 1.0);
    assert_eq!(hist.granularity, "raw");
}

/// DD-17：降级入内存时 `gateway_queue_degraded` / `gateway_queue_fallback_depth`
/// 必须反映真实状态，恢复落库后归零——否则「接口 200、数据只在内存」不可见。
#[tokio::test]
async fn dd17_degraded_gauges_track_fallback_lifecycle() {
    use crate::engine::metrics::Metrics;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let queue = DataQueue::new_memory().unwrap();
    let metrics = Arc::new(Metrics::new());
    queue.set_metrics(metrics.clone());

    let depth = || metrics.queue_persist.fallback_depth.load(Ordering::Relaxed);
    let degraded = || metrics.queue_persist.degraded.load(Ordering::Relaxed);

    queue.set_disk_ok(false);
    assert_eq!(degraded(), 1, "磁盘不可写即处于降级态");
    queue.enqueue(vec![make_point("p1", 1.0)]).await.unwrap();
    assert_eq!(depth(), 1, "内存缓冲深度必须显式暴露");
    assert_eq!(degraded(), 1);

    queue.set_disk_ok(true);
    queue.enqueue(vec![make_point("p2", 2.0)]).await.unwrap();
    assert_eq!(depth(), 0, "恢复落库后深度必须归零");
    assert_eq!(degraded(), 0, "恢复落库后降级态必须归零");
}

#[tokio::test]
async fn test_disk_full_buffers_in_fallback() {
    let queue = DataQueue::new_memory().unwrap();

    // S2: 磁盘满时入队返回 Ok，数据进 fallback 缓冲
    queue.set_disk_ok(false);
    queue.enqueue(vec![make_point("p1", 1.0)]).await.unwrap();
    assert_eq!(queue.fallback_len(), 1);
    assert_eq!(queue.len().await, 0); // SQLite 队列仍为空

    // 恢复后 flush + 正常入队
    queue.set_disk_ok(true);
    queue.enqueue(vec![make_point("p2", 2.0)]).await.unwrap();
    // flush 后 fallback 清空，2 条在 SQLite
    assert_eq!(queue.fallback_len(), 0);
    assert_eq!(queue.len().await, 2);
}

#[tokio::test]
async fn test_fallback_priority_eviction() {
    use crate::engine::model::Quality;
    let queue = DataQueue::new_memory().unwrap();

    // 构造混合质量的数据点
    let mut good = make_point("good", 1.0);
    good.quality = Quality::Good;
    let mut bad = make_point("bad", 0.0);
    bad.quality = Quality::Bad;
    bad.stale_count = 5;

    queue.set_disk_ok(false);
    // 入队 bad + good
    queue.enqueue(vec![bad, good.clone()]).await.unwrap();
    assert_eq!(queue.fallback_len(), 2);

    // 恢复后 flush，两条都应在 SQLite
    queue.set_disk_ok(true);
    queue.flush_fallback().await.unwrap();
    assert_eq!(queue.len().await, 2);
}

/// Bug 183 (N01): fallback 反弹轮次达到上限后整批点必须被强制丢弃，
/// 避免非磁盘满 DB 错误导致 fallback↔queue 无限反弹、占满 CPU/IO。
#[test]
fn test_fallback_bounce_cap_drops_batch() {
    use super::{
        push_points_into_fallback, FallbackBuffer, FALLBACK_CAPACITY, FALLBACK_MAX_RETRIES,
    };

    let mut buf = FallbackBuffer::new();
    let mut retry = 0u32;

    // 前 5 轮（达到 FALLBACK_MAX_RETRIES）每轮都应正常 push，不丢弃。
    for round in 0..FALLBACK_MAX_RETRIES {
        let pts = vec![make_point(&format!("p{}", round), round as f64)];
        let (retained, dropped) =
            push_points_into_fallback(&mut buf, FALLBACK_CAPACITY, pts, false, &mut retry);
        assert_eq!(dropped, 0, "round {} should not drop", round);
        assert_eq!(retained, 1);
    }
    // 此时 retry == FALLBACK_MAX_RETRIES = 5。

    // 第 6 轮：本批被强制丢弃（retained=0, dropped=1），retry 重置为 0。
    let pts = vec![make_point("victim", 42.0)];
    let (retained, dropped) =
        push_points_into_fallback(&mut buf, FALLBACK_CAPACITY, pts, false, &mut retry);
    assert_eq!(retained, 0);
    assert_eq!(dropped, 1);
    assert_eq!(retry, 0, "retry should reset to 0 after cap triggers");

    // 缓冲里只有前 5 轮的 5 个点。
    assert_eq!(buf.len(), 5);
    assert!(!buf.iter().any(|entry| entry.point.point_id == "victim"));
}

/// Bug 183 (N01): 容量超限时按优先级淘汰最低者，并把淘汰数计入 dropped。
#[test]
fn test_fallback_capacity_eviction_reported() {
    use super::{push_points_into_fallback, FallbackBuffer};

    let mut buf = FallbackBuffer::new();
    let mut retry = 0u32;

    // 先填入 1 个 Good 点（高优先级），再填入 1 个 Bad 点（低优先级）。
    let mut good = make_point("good", 1.0);
    good.quality = Quality::Good;
    let mut bad = make_point("bad", 0.0);
    bad.quality = Quality::Bad;
    let _ = push_points_into_fallback(&mut buf, 2, vec![good.clone()], false, &mut retry);
    let _ = push_points_into_fallback(&mut buf, 2, vec![bad.clone()], false, &mut retry);
    assert_eq!(buf.len(), 2);

    // 容量=2，再 push 第三个 Good 点，bad（Bad 质量）应被淘汰。
    // 因为新 push 的也是 Good，但淘汰策略始终选最低者（bad < good），
    // 所以 buf 变成 [good, new_good]（good 在前，new_good 在后），
    // 唯一被淘汰的就是 bad——新点最终留下来了，retained 必须是 1。
    // （曾经用 n_in - dropped 计算，会把 1-1=0 报成「本批全丢」，日志误导运维。）
    let mut new_good = make_point("new_good", 9.0);
    new_good.quality = Quality::Good;
    let (retained, dropped) =
        push_points_into_fallback(&mut buf, 2, vec![new_good], false, &mut retry);
    assert_eq!(retained, 1, "被淘汰的是旧点，本批新点仍在缓冲里");
    assert_eq!(dropped, 1);
    assert_eq!(buf.len(), 2);
    // bad 被淘汰，两个 good 都在。
    assert!(!buf.iter().any(|entry| entry.point.point_id == "bad"));
    let good_count = buf
        .iter()
        .filter(|entry| entry.point.point_id == "good" || entry.point.point_id == "new_good")
        .count();
    assert_eq!(good_count, 2);
}

#[tokio::test]
async fn test_release_returns_items_to_queue() {
    let queue = DataQueue::new_memory().unwrap();

    queue.enqueue(vec![make_point("p1", 1.0)]).await.unwrap();

    let items = queue.dequeue(10).await.unwrap();
    assert_eq!(items.len(), 1);
    // dequeue 后 len 仍为 1（in_flight）
    assert_eq!(queue.len().await, 1);

    // release 不删除数据，使数据可被重新 dequeue
    let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
    queue.release(ids).await;

    // 再次 dequeue 应能取到同一条
    let items2 = queue.dequeue(10).await.unwrap();
    assert_eq!(items2.len(), 1);
    assert_eq!(items2[0].id, items[0].id);
}

// ===== MemoryStorage 测试（无需 tempdir，纯内存） =====

#[tokio::test]
async fn test_memory_enqueue_dequeue_ack() {
    let queue = DataQueue::new_memory().unwrap();
    assert!(queue.is_empty().await);

    queue
        .enqueue(vec![make_point("p1", 1.0), make_point("p2", 2.0)])
        .await
        .unwrap();
    assert_eq!(queue.len().await, 2);

    let items = queue.dequeue(10).await.unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].point_id, "p1");
    assert_eq!(items[1].point_id, "p2");

    // dequeue 后仍在队列中（in_flight），ack 后才删除
    assert_eq!(queue.len().await, 2);

    let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
    queue.ack(ids).await.unwrap();
    assert_eq!(queue.len().await, 0);
}

#[tokio::test]
async fn test_memory_dequeue_respects_limit() {
    let queue = DataQueue::new_memory().unwrap();

    let points: Vec<DataPoint> = (0..5)
        .map(|i| make_point(&format!("p{}", i), i as f64))
        .collect();
    queue.enqueue(points).await.unwrap();

    let first = queue.dequeue(2).await.unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].point_id, "p0");

    // ack 第一批后再取第二批
    let ids: Vec<i64> = first.iter().map(|i| i.id).collect();
    queue.ack(ids).await.unwrap();

    let second = queue.dequeue(10).await.unwrap();
    assert_eq!(second.len(), 3);
    assert_eq!(second[0].point_id, "p2");
}

#[tokio::test]
async fn test_memory_history_query() {
    let queue = DataQueue::new_memory().unwrap();

    queue
        .enqueue(vec![make_point("p1", 1.0), make_point("p2", 2.0)])
        .await
        .unwrap();

    let hist = queue
        .history_ex("p1", 0, i64::MAX, 100, None)
        .await
        .unwrap();
    assert_eq!(hist.items.len(), 1);
    assert_eq!(hist.items[0].value, 1.0);
}

#[tokio::test]
async fn test_memory_release_returns_items_to_queue() {
    let queue = DataQueue::new_memory().unwrap();

    queue.enqueue(vec![make_point("p1", 1.0)]).await.unwrap();

    let items = queue.dequeue(10).await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(queue.len().await, 1);

    let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
    queue.release(ids).await;

    let items2 = queue.dequeue(10).await.unwrap();
    assert_eq!(items2.len(), 1);
    assert_eq!(items2[0].id, items[0].id);
}

#[tokio::test]
async fn test_memory_disk_full_buffers_in_fallback() {
    // MemoryStorage 不受 disk_ok 影响，但 DataQueue 的 fallback 机制仍应工作
    let queue = DataQueue::new_memory().unwrap();

    queue.set_disk_ok(false);
    queue.enqueue(vec![make_point("p1", 1.0)]).await.unwrap();
    assert_eq!(queue.fallback_len(), 1);
    assert_eq!(queue.len().await, 0);

    queue.set_disk_ok(true);
    queue.enqueue(vec![make_point("p2", 2.0)]).await.unwrap();
    assert_eq!(queue.fallback_len(), 0);
    assert_eq!(queue.len().await, 2);
}

// ===== 保留期（固定 30 天）驱动的 FIFO 截断 =====

/// 构造指定时间戳的数据点（毫秒）
fn make_point_at(id: &str, value: f64, timestamp_ms: i64) -> DataPoint {
    DataPoint {
        timestamp: timestamp_ms,
        source_ts: timestamp_ms,
        ..make_point(id, value)
    }
}

#[test]
fn test_storage_uplink_class_urgent_and_promote_history() {
    use crate::queue::storage::QueueStorage;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue_class.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();
    let now = DataPoint::now();
    let p_hist = make_point_at("p_hist", 1.0, now);
    let p_periodic = make_point_at("p_periodic", 2.0, now);
    let p_urgent = make_point_at("p_urgent", 3.0, now);

    let inserted = storage
        .enqueue_classified_batch(&[
            ClassifiedPoint::new(p_hist.clone(), UplinkClass::HistoryOnly),
            ClassifiedPoint::new(p_periodic.clone(), UplinkClass::Periodic),
            ClassifiedPoint::new(p_urgent.clone(), UplinkClass::Urgent),
        ])
        .unwrap();
    assert_eq!(inserted, 3);

    // 紧急通道只排空 urgent 行
    let urgent = storage.dequeue_urgent_batch(10).unwrap();
    assert_eq!(urgent.len(), 1);
    assert_eq!(urgent[0].point_id, "p_urgent");
    storage
        .ack_batch(&urgent.iter().map(|x| x.id).collect::<Vec<_>>())
        .unwrap();

    // 常规出队只包含 periodic（history_only 不可上行）
    let periodic = storage.dequeue_batch(10).unwrap();
    assert_eq!(periodic.len(), 1);
    assert_eq!(periodic[0].point_id, "p_periodic");
    storage
        .ack_batch(&periodic.iter().map(|x| x.id).collect::<Vec<_>>())
        .unwrap();
    assert!(storage.dequeue_batch(10).unwrap().is_empty());

    // 周期到点：原地升级同一行，不产生重复历史行
    let promoted = storage
        .promote_history_batch(std::slice::from_ref(&p_hist), UplinkClass::Periodic)
        .unwrap();
    assert_eq!(promoted, 1);
    let after = storage.dequeue_batch(10).unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].point_id, "p_hist");
    assert_eq!(
        storage
            .promote_history_batch(&[p_hist], UplinkClass::Periodic)
            .unwrap(),
        0
    );
}

#[test]
fn test_storage_dedups_same_point_and_timestamp() {
    use crate::queue::storage::QueueStorage;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    let now = DataPoint::now();
    // 同一批内重复：(p1, now) 出现两次
    let inserted = storage
        .enqueue_batch(&[
            make_point_at("p1", 1.0, now),
            make_point_at("p1", 9.0, now),
            make_point_at("p2", 2.0, now),
        ])
        .unwrap();
    assert_eq!(inserted, 2, "P2-1：重复 (point_id, timestamp) 只能落一行");
    assert_eq!(storage.len(), 2, "depth 必须按实际插入行数累加");

    // 跨批重复：再入队同一 (p1, now)，不得新增行、不得报错
    let inserted2 = storage
        .enqueue_batch(&[make_point_at("p1", 3.0, now)])
        .unwrap();
    assert_eq!(inserted2, 0, "重复入队应被唯一约束静默跳过");
    assert_eq!(storage.len(), 2, "重复入队不得增加深度");

    // 同一点位不同时间戳是合法的新数据
    let inserted3 = storage
        .enqueue_batch(&[make_point_at("p1", 4.0, now + 1)])
        .unwrap();
    assert_eq!(inserted3, 1);
    assert_eq!(storage.len(), 3);
}

#[test]
fn test_storage_retention_quota_truncates_old_records() {
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    // old：3 天前；recent：12 小时前
    let now = DataPoint::now();
    let old = make_point_at("p-old", 1.0, now - 3 * 24 * 3600 * 1000);
    let recent = make_point_at("p-recent", 2.0, now - 12 * 3600 * 1000);
    storage.enqueue_batch(&[old, recent]).unwrap();

    // 把 p-old 标记为"已送达"（delivered=1），p-recent 保持未送达（delivered=0）
    // —— 模拟"broker 已确认收到 p-old，p-recent 仍在飞行"的真实场景。
    // P0-3：retention 只删 delivered=1 的行，未送达行即使超期也保留。
    // 通过 dequeue/ack 路径实现 delivered=1：dequeue_batch 标记 in_flight=1，
    // 再调 release_in_flight 恢复 in_flight=0，但 delivered 仍为 0。
    // 直接走 storage.ack_batch 即可：ack_batch 当前实现是 UPDATE delivered=1, in_flight=0。
    let items = storage.dequeue_batch(10).unwrap();
    let old_id = items.iter().find(|i| i.point_id == "p-old").unwrap().id;
    storage.ack_batch(&[old_id]).unwrap();

    // 配额 1 天 → maintenance 截断后 p-old（已送达）删除，p-recent（未送达）保留
    storage.set_storage_retention_days(Some(1));
    storage.maintenance().unwrap();

    assert!(
        storage
            .history_query("p-old", 0, i64::MAX, 100)
            .unwrap()
            .is_empty(),
        "已送达 + 超期的 p-old 应被 retention 删除"
    );
    let kept = storage.history_query("p-recent", 0, i64::MAX, 100).unwrap();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].point_id, "p-recent");
}

/// v2.0 配额用量口径：`oldest_data_timestamp` 返回最旧一条持久化数据的时间戳。
///
/// 空库 → None（用量按 0 计）；有数据 → 最旧那条的时间戳（与保留天数配额同源）。
#[test]
fn test_oldest_data_timestamp_reflects_oldest_row() {
    use crate::queue::storage::QueueStorage;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    // 空库 → None
    assert_eq!(storage.oldest_data_timestamp(), None);

    let now = DataPoint::now();
    let old_ts = now - 5 * 24 * 3600 * 1000;
    storage
        .enqueue_batch(&[
            make_point_at("p-old", 1.0, old_ts),
            make_point_at("p-new", 2.0, now - 3600 * 1000),
        ])
        .unwrap();

    assert_eq!(
        storage.oldest_data_timestamp(),
        Some(old_ts),
        "应返回最旧一条数据的时间戳"
    );
}

/// v2.0：内存后端无持久化历史 → 恒为 None（用量按 0 计，不报错）。
#[tokio::test]
async fn test_oldest_data_timestamp_memory_backend_is_none() {
    let queue = DataQueue::new_memory().unwrap();
    queue.enqueue(vec![make_point("p1", 1.0)]).await.unwrap();
    assert_eq!(queue.oldest_data_timestamp().await, None);
}

/// `DataQueue` 的包装层必须如实透传存储后端的时间戳。
///
/// 单测 `SqliteStorage` 只能证明后端本身正确；包装层若写成恒返回 `None`，
/// 配额用量会被永久判成 0，商业侧的保留天数约束就形同失效。
#[tokio::test]
async fn test_dataqueue_oldest_data_timestamp_forwards_storage_value() {
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue_forward.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();
    let queue = DataQueue::with_storage(Arc::new(storage)).unwrap();

    let ts = DataPoint::now() - 86_400_000;
    queue
        .enqueue(vec![make_point_at("p-old", 1.0, ts)])
        .await
        .unwrap();

    assert_eq!(
        queue.oldest_data_timestamp().await,
        Some(ts),
        "包装层应透传存储后端的最旧时间戳，不能恒为 None"
    );
}

/// 磁盘可用标志的读-写往返：两个方向都要能翻转。
///
/// 只断言默认值 `true` 无法区分「真实读取」与「恒返回 true」，
/// 降级路径（磁盘压力时停止写库）就可能在实现被改坏后静默失效。
#[tokio::test]
async fn test_disk_ok_flag_round_trip() {
    let queue = DataQueue::new_memory().unwrap();
    assert!(queue.is_disk_ok(), "默认应允许写库");

    queue.set_disk_ok(false);
    assert!(
        !queue.is_disk_ok(),
        "置为 false 后必须能读到 false，否则降级路径永不生效"
    );

    queue.set_disk_ok(true);
    assert!(queue.is_disk_ok(), "恢复后必须能读到 true");
}

/// 行数上限的读-写往返，且小于 1 的输入必须被夹到 1。
///
/// 上限为 0 会让存储层每次写入都触发全表淘汰；这里把夹取行为钉死。
#[tokio::test]
async fn test_max_rows_set_get_and_clamp() {
    let queue = DataQueue::new_memory().unwrap();

    queue.set_max_rows(4321);
    assert_eq!(queue.max_rows(), 4321, "设置后应读回同一值");

    queue.set_max_rows(0);
    assert_eq!(
        queue.max_rows(),
        1,
        "0 必须被夹到 1，避免每次写入都全表淘汰"
    );

    queue.set_max_rows(-9);
    assert_eq!(queue.max_rows(), 1, "负数同样必须夹到 1");
}

/// 保留期语义：待补传的未送达行（delivered=0, history_only=0）无论多旧都不得
/// 被时间清理删除；无消费者时落库的本地历史行（history_only=1）与已送达行到期回收。
#[test]
fn test_storage_retention_keeps_pending_and_prunes_history_old_records() {
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    let now = DataPoint::now();
    let old = now - 3 * 24 * 3600 * 1000;
    // 3 天前的待补传数据（有消费者但断网期间落库）：不得被 retention 删除。
    storage
        .enqueue_batch(&[make_point_at("p-pending", 1.0, old)])
        .unwrap();
    // 3 天前的仅本地历史行（无消费者场景）：到期应回收。
    storage
        .enqueue_history_batch(&[make_point_at("p-history", 1.0, old)])
        .unwrap();
    // 新鲜待补传行：保留。
    storage
        .enqueue_batch(&[make_point_at("p-fresh", 1.0, now)])
        .unwrap();

    storage.set_storage_retention_days(Some(1));
    storage.maintenance().unwrap();

    assert!(
        !storage
            .history_query("p-pending", 0, i64::MAX, 100)
            .unwrap()
            .is_empty(),
        "待补传行即使超期也必须保留，等待 MQTT 恢复后补传"
    );
    assert!(
        storage
            .history_query("p-history", 0, i64::MAX, 100)
            .unwrap()
            .is_empty(),
        "仅本地历史行超期应由 retention 回收"
    );
    assert_eq!(storage.len(), 2, "depth 扣除被删历史行，保留 2 条待补传行");
}

/// #20-2026：未送达行比例超限 → unsent_overflow() 返回 true。
/// 模拟 broker 长期不可用场景：连续入队大量未送达行，比例超过 80% 即触发。
#[test]
fn test_unsent_overflow_triggers_when_ratio_exceeded() {
    use crate::queue::storage::QueueStorage;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    // 起始无未送达
    assert!(!storage.unsent_overflow());

    // 入队 1000 条未送达行（broker 长期不可用 → 所有都是 in_flight=0/delivered=0）。
    // total=1000 达到最小行数门槛、unsent=1000、ratio=100% > 80% → 触发
    let now = DataPoint::now();
    let batch: Vec<DataPoint> = (0..1000)
        .map(|i| make_point_at(&format!("u-{}", i), 1.0, now - 50))
        .collect();
    storage.enqueue_batch(&batch).unwrap();

    assert!(
        storage.unsent_overflow(),
        "1000 条全部未送达（ratio=100%）必须触发 unsent_overflow"
    );
}

/// #20-2026：未送达行比例阈值边界验证（同时要求达到最小行数门槛）。
/// 250 已送达 + 750 未送达 = 75% 不触发；200 已送达 + 800 未送达 = 80% 触发。
#[test]
fn test_unsent_overflow_threshold_boundary() {
    use crate::queue::storage::QueueStorage;

    let now = DataPoint::now();

    // 场景 A：total=1000、unsent=750 → ratio 75% < 80% → 不触发
    let (_dir_a, storage_a) = temp_sqlite();
    let delivered: Vec<DataPoint> = (0..250)
        .map(|i| make_point_at(&format!("d-{}", i), 1.0, now - 200))
        .collect();
    storage_a.enqueue_batch(&delivered).unwrap();
    let d_items = storage_a.dequeue_batch(1000).unwrap();
    assert_eq!(d_items.len(), 250);
    storage_a
        .ack_batch(&d_items.iter().map(|i| i.id).collect::<Vec<_>>())
        .unwrap();
    let unsent: Vec<DataPoint> = (0..750)
        .map(|i| make_point_at(&format!("u-{}", i), 1.0, now - 100))
        .collect();
    storage_a.enqueue_batch(&unsent).unwrap();
    assert!(
        !storage_a.unsent_overflow(),
        "ratio 750/1000 = 75% < 80% 不应触发"
    );

    // 场景 B：total=1000、unsent=800 → ratio 80% → 触发
    let (_dir_b, storage_b) = temp_sqlite();
    let delivered: Vec<DataPoint> = (0..200)
        .map(|i| make_point_at(&format!("d-{}", i), 1.0, now - 200))
        .collect();
    storage_b.enqueue_batch(&delivered).unwrap();
    let d_items = storage_b.dequeue_batch(1000).unwrap();
    assert_eq!(d_items.len(), 200);
    storage_b
        .ack_batch(&d_items.iter().map(|i| i.id).collect::<Vec<_>>())
        .unwrap();
    let unsent: Vec<DataPoint> = (0..800)
        .map(|i| make_point_at(&format!("u-{}", i), 1.0, now - 100))
        .collect();
    storage_b.enqueue_batch(&unsent).unwrap();
    assert!(
        storage_b.unsent_overflow(),
        "ratio 800/1000 = 80% >= 80% 阈值应触发"
    );
}

/// 浅队列不得误降级；达到门槛后，出队与 ACK 必须立即按当前计数恢复。
/// 旧实现只在下次写库时刷新，导致后续数据全部进入 fallback，永远没有下次写库。
#[test]
fn test_unsent_overflow_recovers_after_dequeue_and_ack() {
    use crate::queue::storage::QueueStorage;

    let (_dir, storage) = temp_sqlite();
    storage
        .enqueue_batch(&[make_point_at("live-0", 1.0, DataPoint::now())])
        .unwrap();
    assert!(
        !storage.unsent_overflow(),
        "单批刚入队、broker 尚未出队时比例恒为 100%，但未达最小行数门槛，不得降级"
    );

    // 灌到门槛（1000 行）后应正常触发。
    let now = DataPoint::now();
    let bulk: Vec<DataPoint> = (1..1000)
        .map(|i| make_point_at(&format!("bulk-{}", i), 1.0, now))
        .collect();
    storage.enqueue_batch(&bulk).unwrap();
    assert!(storage.unsent_overflow(), "达到最小行数门槛后必须触发");

    let items = storage.dequeue_batch(2000).unwrap();
    assert_eq!(items.len(), 1000);
    assert!(
        !storage.unsent_overflow(),
        "全部未送达行已在途时，不得继续按旧的非在途比例降级"
    );

    storage
        .ack_batch(&items.iter().map(|item| item.id).collect::<Vec<_>>())
        .unwrap();
    assert!(
        !storage.unsent_overflow(),
        "ACK 后必须立即解除降级，不能等下一次 SQLite 写入"
    );

    storage
        .enqueue_batch(&[make_point_at("live-1", 2.0, DataPoint::now())])
        .unwrap();
    assert_eq!(storage.len(), 1, "恢复后的新样本必须继续写入 SQLite");
}

/// P0-3 配套回归：ack 之后的行**不得**再被 dequeue 选回。
///
/// ack 现行实现是 `UPDATE delivered = 1, in_flight = 0`（旧版为 DELETE），
/// 因此已送达行仍满足 `in_flight = 0`。若 dequeue 只按 in_flight 过滤，这些行
/// 会被反复出队重发（重复上报/重复计费）。本用例用真实 SQLite 后端钉住该语义
/// （`new_memory()` 的用例覆盖不到：内存后端 ack 时是真删）。
#[test]
fn test_storage_acked_rows_are_not_dequeued_again() {
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    let now = DataPoint::now();
    storage
        .enqueue_batch(&[make_point_at("p1", 1.0, now), make_point_at("p2", 2.0, now)])
        .unwrap();
    assert_eq!(storage.len(), 2);

    // 第一批全部出队并 ack
    let first = storage.dequeue_batch(10).unwrap();
    assert_eq!(first.len(), 2);
    storage
        .ack_batch(&first.iter().map(|i| i.id).collect::<Vec<_>>())
        .unwrap();

    // ack 后不得再被选回
    let second = storage.dequeue_batch(10).unwrap();
    assert!(
        second.is_empty(),
        "已 ack（delivered=1）的行不得被再次出队，实际取回 {} 行",
        second.len()
    );

    // depth 也随 ack 归零：语义是「尚未送达的行数」，不含等待 retention 回收的行
    assert_eq!(storage.len(), 0, "depth 不应把已送达行算进来");
}

#[test]
fn test_storage_retention_none_keeps_old_records() {
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    // 35 天前的数据：None = 配额不限，maintenance 后仍应保留
    let ancient = make_point_at("p-ancient", 1.0, DataPoint::now() - 35 * 24 * 3600 * 1000);
    storage.enqueue_batch(&[ancient]).unwrap();

    storage.set_storage_retention_days(None);
    storage.maintenance().unwrap();

    let kept = storage
        .history_query("p-ancient", 0, i64::MAX, 100)
        .unwrap();
    assert_eq!(
        kept.len(),
        1,
        "storage_days = None（不限）时不应按时间截断历史数据"
    );
}

/// 原始 / 聚合保留期分离：原始表按 raw 天数清理，聚合表按 aggregated 天数清理。
#[test]
fn test_storage_retention_policy_separates_raw_and_aggregated() {
    let (_dir, storage) = temp_sqlite();
    let now = DataPoint::now();
    let old_ts = (now - 48 * 3600 * 1000) / 60_000 * 60_000; // 2 天前，对齐分钟
    storage
        .enqueue_history_batch(&[make_point_at("p-sep", 1.0, old_ts)])
        .unwrap();

    // 两边都保留 30 天：先完成分钟桶聚合
    storage.set_storage_retention_policy(Some(30), Some(30));
    storage.maintenance().unwrap();
    storage.maintenance().unwrap();
    assert_eq!(
        storage
            .history_query("p-sep", 0, i64::MAX, 100)
            .unwrap()
            .len(),
        1,
        "30 天保留期内原始行仍在"
    );
    assert_eq!(
        storage
            .history_query_ex("p-sep", 0, i64::MAX, 100, Some(60))
            .unwrap()
            .items
            .len(),
        1,
        "2 天前的原始行应已写入聚合表"
    );

    // 原始只保留 1 天，聚合仍保留 30 天：原始行被清理，聚合桶继续保留
    storage.set_storage_retention_policy(Some(1), Some(30));
    storage.maintenance().unwrap();
    assert!(
        storage
            .history_query("p-sep", 0, i64::MAX, 100)
            .unwrap()
            .is_empty(),
        "原始保留 1 天时，2 天前的原始行应被清理"
    );
    assert_eq!(
        storage
            .history_query_ex("p-sep", 0, i64::MAX, 100, Some(60))
            .unwrap()
            .items
            .len(),
        1,
        "聚合保留 30 天时，聚合桶不得随原始行一起删除"
    );

    // 聚合只保留 1 天：策略变更后下一次 maintenance 立即清理，无需等待 120 tick
    storage.set_storage_retention_policy(Some(30), Some(1));
    storage.maintenance().unwrap();
    assert!(
        storage
            .history_query_ex("p-sep", 0, i64::MAX, 100, Some(60))
            .unwrap()
            .items
            .is_empty(),
        "聚合保留 1 天时，2 天前的聚合桶应在策略变更后的下一次维护被清理"
    );
}

/// 重启后首次维护必须先聚合再清理原始行：原始保留 1 天时，2 天前的原始行若在首 tick
/// 被 cleanup 删掉，就再也无法生成降采样历史。
#[test]
fn test_first_maintenance_aggregates_before_raw_retention_cleanup() {
    let (_dir, storage) = temp_sqlite();
    let now = DataPoint::now();
    let old_ts = (now - 48 * 3600 * 1000) / 60_000 * 60_000;
    storage
        .enqueue_history_batch(&[make_point_at("p-first-agg", 1.0, old_ts)])
        .unwrap();
    storage.set_storage_retention_policy(Some(1), Some(30));
    storage.maintenance().unwrap();

    assert!(
        storage
            .history_query("p-first-agg", 0, i64::MAX, 100)
            .unwrap()
            .is_empty(),
        "原始保留 1 天时，2 天前原始行应在首次维护被清理"
    );
    assert_eq!(
        storage
            .history_query_ex("p-first-agg", 0, i64::MAX, 100, Some(60))
            .unwrap()
            .items
            .len(),
        1,
        "首次维护应先聚合再清理，降采样分钟桶不得丢失"
    );
}

/// r58-SD1 回归：`DataQueue::drain_and_wait` 是 graceful_shutdown 等待队列排空的
/// 唯一正确入口——内部循环监听 `QueueCommand::Drain` reply，storage 真空时
/// 才返回。本测试锁定这一语义，防未来"优化"（如改回手动 `len()` 轮询）。
#[tokio::test]
async fn r58_drain_and_wait_returns_when_queue_empty() {
    // 1) 空队列：drain_and_wait 必须立即返回，不得挂起。
    let queue = DataQueue::new_memory().unwrap();
    let r = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        queue.drain_and_wait(),
    )
    .await;
    assert!(
        r.is_ok(),
        "空队列 drain_and_wait 必须在 500ms 内返回（防挂起）"
    );
    assert!(queue.is_empty().await);

    // 2) 非空队列：drain_and_wait 阻塞等待，直到另一任务 dequeue + ack 排空。
    //    DataQueue 未实现 Clone，但其方法均取 &self，可用 Arc 跨 task 共享同一实例。
    let shared = std::sync::Arc::new(DataQueue::new_memory().unwrap());
    shared.enqueue(vec![make_point("p1", 1.0)]).await.unwrap();
    assert!(!shared.is_empty().await);

    let drainer = shared.clone();
    let drain_handle = tokio::spawn(async move {
        // 延迟 50ms 再排空，模拟"慢消费者"——用于证明 drain_and_wait 确实在等待。
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let items = drainer.dequeue(10).await.unwrap();
        assert_eq!(items.len(), 1);
        drainer
            .ack(items.iter().map(|i| i.id).collect())
            .await
            .unwrap();
    });

    let started = std::time::Instant::now();
    let r = tokio::time::timeout(std::time::Duration::from_secs(5), shared.drain_and_wait()).await;
    assert!(r.is_ok(), "队列被排空后 drain_and_wait 必须在 5s 内返回");
    // 关键断言：非空队列下必须真正阻塞等待（>= 消费任务的 50ms 延迟），
    // 而非在旧实现"立即返回"或"未排空即退出"的语义下提前返回。
    assert!(
        started.elapsed() >= std::time::Duration::from_millis(50),
        "drain_and_wait 在队列非空时必须阻塞等待排空，而非立即返回"
    );
    drain_handle.await.unwrap();
    assert!(shared.is_empty().await);
}

// ===== 批次 C：value_text（枚举文本标签）落库与往返 =====

/// 批次 C 往返测试：写入带 `value_text` 的点 → history 查询读回，标签一致。
///
/// 覆盖真实 SQLite 后端（`SqliteStorage`），锁定「标签随数据落库」这一契约。
#[test]
fn test_value_text_roundtrip_through_sqlite() {
    use crate::engine::metrics::Metrics;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    let mut dp = make_point("p-enum", 1.0);
    dp.value_text = Some("运行".to_string());
    storage.enqueue_batch(&[dp]).unwrap();

    let items = storage.history_query("p-enum", 0, i64::MAX, 100).unwrap();
    assert_eq!(items.len(), 1, "应读到刚写入的行");
    assert_eq!(
        items[0].value_text.as_deref(),
        Some("运行"),
        "枚举标签应随数据落库并原样读回"
    );
}

/// 批次 C NULL 往返：写入不带标签的点 → 读出 `None`（NULL），
/// 不做规则回查、不填空串。
#[test]
fn test_value_text_null_roundtrip_through_sqlite() {
    use crate::engine::metrics::Metrics;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    let dp = make_point("p-plain", 42.0);
    assert!(dp.value_text.is_none(), "测试前提：入队点本身无标签");
    storage.enqueue_batch(&[dp]).unwrap();

    let items = storage.history_query("p-plain", 0, i64::MAX, 100).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0].value_text, None,
        "无标签的行应读出 None（NULL），不得现算规则回查"
    );
}

/// 批次 C：出队路径也必须带回标签（dequeue SELECT 与 history SELECT 保持一致），
/// 否则北向 MQTT 上报会丢标签。
#[test]
fn test_value_text_survives_dequeue() {
    use crate::engine::metrics::Metrics;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    let mut dp = make_point("p-deq", 2.0);
    dp.value_text = Some("停机".to_string());
    storage.enqueue_batch(&[dp]).unwrap();

    let items = storage.dequeue_batch(10).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].value_text.as_deref(), Some("停机"));
}

/// 批次 C：内存后端透传标签（与 SQLite 后端语义一致）。
#[tokio::test]
async fn test_value_text_passthrough_in_memory_storage() {
    // value_text 只在原始行（QueuedItem）上存在，HistorySample 不携带；
    // 因此直接查内存存储的历史原语，验证落库/查询全程透传。
    let storage = MemoryStorage::new();
    let mut dp = make_point("p-mem", 1.0);
    dp.value_text = Some("运行".to_string());
    storage.enqueue_batch(&[dp]).unwrap();

    let items = storage.history_query("p-mem", 0, i64::MAX, 100).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].value_text.as_deref(), Some("运行"));
}

/// P0-1 / P0-3 回归：队列健康判定与告警沿语义。
///
/// 旧实现积压 14.9 万条时首页「今日告警」仍是 0：告警采样只在 MQTT 配置存在时
/// 启动，且只有单一 100_000 阈值。这里钉住两件事：
/// 1. `queue_health` 在有/无消费者时对同一长度给出正确等级；
/// 2. 告警只在等级变化沿触发一次，持续同一等级不重复计数。
#[test]
fn test_queue_health_levels_and_alarm_edge() {
    // 无消费者：存量增长属于预期（本地历史库），不得判为背压
    assert_eq!(
        queue_health(12, DEFAULT_MAX_QUEUE_ROWS, false),
        QueueHealth::Ok
    );
    assert_eq!(
        queue_health(BACKLOG_WARN_ROWS, DEFAULT_MAX_QUEUE_ROWS, false),
        QueueHealth::Backlog
    );
    assert_eq!(
        queue_health(BACKPRESSURE_ROWS * 2, DEFAULT_MAX_QUEUE_ROWS, false),
        QueueHealth::Backlog,
        "无北向消费者时 20 万行不应判为背压"
    );
    // 有消费者：超过背压阈值即故障
    assert_eq!(
        queue_health(BACKPRESSURE_ROWS, DEFAULT_MAX_QUEUE_ROWS, true),
        QueueHealth::Backpressure
    );
    // 逼近硬上限：与消费者无关，均为容量压力
    assert_eq!(
        queue_health(
            capacity_pressure_rows(DEFAULT_MAX_QUEUE_ROWS),
            DEFAULT_MAX_QUEUE_ROWS,
            false
        ),
        QueueHealth::CapacityPressure
    );
    // 就绪判定：预警态不降级（避免直连场景每个轮询都 503），严重态才降级
    assert!(QueueHealth::Backlog.is_ready());
    assert!(!QueueHealth::Backpressure.is_ready());

    // 告警沿：只在等级变化时触发一次
    assert_eq!(
        backlog_alarm_edge(QueueHealth::Ok, QueueHealth::Backlog),
        Some(QueueHealth::Backlog)
    );
    assert_eq!(
        backlog_alarm_edge(QueueHealth::Backlog, QueueHealth::Backpressure),
        Some(QueueHealth::Backpressure)
    );
    assert_eq!(
        backlog_alarm_edge(QueueHealth::Backpressure, QueueHealth::Backpressure),
        None,
        "同一等级持续期间不得重复计数"
    );
    assert_eq!(
        backlog_alarm_edge(QueueHealth::Backlog, QueueHealth::Ok),
        Some(QueueHealth::Ok)
    );
}

/// P0 回归：仅本地历史行（delivered=1, history_only=1）只占容量、不算待投递积压。
/// 启用 MQTT 后旧历史不得让健康判定误报 Backpressure；但总行数逼近 max_rows
/// 仍必须触发 CapacityPressure；无消费者时本地历史存量仍需 Backlog 预警。
#[test]
fn queue_health_separates_pending_depth_from_total_rows() {
    // 10 万历史行 + 0 待投递 + 有消费者：不能判背压，也不能误报容量压力
    assert_eq!(
        queue_health_with_total(0, BACKPRESSURE_ROWS, DEFAULT_MAX_QUEUE_ROWS, true),
        QueueHealth::Ok,
        "旧本地历史行不得算作待投递积压"
    );
    // 有消费者 + 待投递积压达到阈值：才是真正背压
    assert_eq!(
        queue_health_with_total(
            BACKPRESSURE_ROWS,
            BACKPRESSURE_ROWS,
            DEFAULT_MAX_QUEUE_ROWS,
            true
        ),
        QueueHealth::Backpressure
    );
    // 无消费者：本地历史存量达到预警线 → Backlog（不降级但可观测）
    assert_eq!(
        queue_health_with_total(0, BACKLOG_WARN_ROWS, DEFAULT_MAX_QUEUE_ROWS, false),
        QueueHealth::Backlog
    );
    // 有消费者 + 0 待投递 + 历史行不多：Ok
    assert_eq!(
        queue_health_with_total(0, BACKLOG_WARN_ROWS, DEFAULT_MAX_QUEUE_ROWS, true),
        QueueHealth::Ok,
        "已送达/历史行不参与有消费者场景的积压等级"
    );
    // 无消费者：总行数逼近硬上限（本地历史存量）仍是容量压力
    assert_eq!(
        queue_health_with_total(
            0,
            capacity_pressure_rows(DEFAULT_MAX_QUEUE_ROWS),
            DEFAULT_MAX_QUEUE_ROWS,
            false
        ),
        QueueHealth::CapacityPressure
    );
    // 有消费者且 MQTT 正常：已送达行虽占满 total_rows（保留期内/待回收），
    // 但待投递为 0，不得因大历史存量让 /health/ready 永久 503。
    assert_eq!(
        queue_health_with_total(
            0,
            capacity_pressure_rows(DEFAULT_MAX_QUEUE_ROWS),
            DEFAULT_MAX_QUEUE_ROWS,
            true
        ),
        QueueHealth::Ok,
        "有消费者时已送达行逼近上限不得判容量压力"
    );
    assert_eq!(
        queue_health_with_total(100, DEFAULT_MAX_QUEUE_ROWS, DEFAULT_MAX_QUEUE_ROWS, true),
        QueueHealth::Ok,
        "有消费者时 total_rows 触顶但待投递很小仍应健康"
    );
    // 有消费者且待投递积压逼近硬上限：真正的容量压力
    assert_eq!(
        queue_health_with_total(
            capacity_pressure_rows(DEFAULT_MAX_QUEUE_ROWS),
            capacity_pressure_rows(DEFAULT_MAX_QUEUE_ROWS),
            DEFAULT_MAX_QUEUE_ROWS,
            true
        ),
        QueueHealth::CapacityPressure
    );
}

/// 配置化回归（P1）：把行数上限改成配置项后，四级水位顺序必须在**任意合法
/// 上限**下都成立；越界/失序的上限必须被配置校验拒绝，而不是运行期静默错判。
#[test]
fn configurable_max_rows_keeps_threshold_order() {
    for max_rows in [
        MIN_QUEUE_ROWS,
        500_000,
        DEFAULT_MAX_QUEUE_ROWS,
        MAX_QUEUE_ROWS,
    ] {
        assert!(
            max_rows_errors(max_rows).is_empty(),
            "合法上限 {max_rows} 不应被拒: {:?}",
            max_rows_errors(max_rows)
        );
        let pressure = capacity_pressure_rows(max_rows);
        assert!(
            pressure > BACKPRESSURE_ROWS,
            "上限 {max_rows} 的容量压力线 {pressure} 必须高于背压线 {BACKPRESSURE_ROWS}"
        );
        // 压力线上一点：必须是容量压力（与消费者无关）
        assert_eq!(
            queue_health(pressure, max_rows, true),
            QueueHealth::CapacityPressure
        );
        // 压力线下一行：有消费者时回落为背压，说明水位不会越级
        assert_eq!(
            queue_health(pressure - 1, max_rows, true),
            QueueHealth::Backpressure
        );
    }
    // 区间外：低于下界（会把压力线压到背压线以下）/ 高于上界，都必须拒绝
    assert!(!max_rows_errors(MIN_QUEUE_ROWS - 1).is_empty());
    assert!(!max_rows_errors(0).is_empty());
    assert!(!max_rows_errors(MAX_QUEUE_ROWS + 1).is_empty());
}

// ===== P2-1 / P2-3: 历史查询降采样 + 截断元信息 + 分钟聚合 writer =====

/// 构造一个临时库的 SqliteStorage（与 retention 测试同一套脚手架）
fn temp_sqlite() -> (tempfile::TempDir, SqliteStorage) {
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();
    (dir, storage)
}

/// P2-1③：limit 小于窗口内行数时，返回最新 limit 条并报告 `truncated/total`。
#[test]
fn test_history_ex_reports_truncation() {
    let (_dir, storage) = temp_sqlite();
    let now = DataPoint::now();
    let points: Vec<DataPoint> = (0..5)
        .map(|i| make_point_at("p-trunc", i as f64, now - (5 - i as i64) * 1000))
        .collect();
    storage.enqueue_batch(&points).unwrap();

    let result = storage
        .history_query_ex("p-trunc", now - 60_000, now, 3, None)
        .unwrap();
    assert_eq!(result.returned, 3, "limit 应只返回最新 3 条");
    assert_eq!(result.total, 5, "total 必须是窗口内匹配总数而不是返回数");
    assert!(result.truncated && result.has_more, "截断标记必须置位");
    assert_eq!(result.granularity, "raw");
    // 保留最新 3 条（值 2/3/4），且按时间升序
    let values: Vec<f64> = result.items.iter().map(|s| s.value).collect();
    assert_eq!(values, vec![2.0, 3.0, 4.0]);
    assert!(result.items.iter().all(|s| s.sample_count == 1));

    // 未截断时 total = returned，truncated = false
    let full = storage
        .history_query_ex("p-trunc", now - 60_000, now, 10, None)
        .unwrap();
    assert_eq!(full.returned, 5);
    assert_eq!(full.total, 5);
    assert!(!full.truncated && !full.has_more);
}

/// P2-1①：`downsample` 按时间桶聚合（avg/min/max/count），桶起点对齐。
#[test]
fn test_history_ex_downsample_buckets() {
    let (_dir, storage) = temp_sqlite();
    // 锚定到整分钟，避免桶边界抖动
    let base = (DataPoint::now() / 60_000) * 60_000;
    let points = vec![
        make_point_at("p-agg", 1.0, base + 1_000),
        make_point_at("p-agg", 3.0, base + 30_000),
        make_point_at("p-agg", 5.0, base + 59_000),
        make_point_at("p-agg", 10.0, base + 60_001),
    ];
    storage.enqueue_batch(&points).unwrap();

    let result = storage
        .history_query_ex("p-agg", base, base + 120_000, 100, Some(60))
        .unwrap();
    assert_eq!(result.granularity, "second:60");
    assert_eq!(result.items.len(), 2, "两分钟数据应压成 2 个桶");
    assert_eq!(result.total, 2);
    assert!(!result.truncated);

    let first = &result.items[0];
    assert_eq!(first.timestamp, base, "桶起点必须对齐到分钟");
    assert_eq!(first.value, 3.0, "avg = (1+3+5)/3");
    assert_eq!(first.min_value, Some(1.0));
    assert_eq!(first.max_value, Some(5.0));
    assert_eq!(first.sample_count, 3);
    assert_eq!(first.quality, "aggregated");
    assert!(first.raw_value.is_none());

    let second = &result.items[1];
    assert_eq!(second.timestamp, base + 60_000);
    assert_eq!(second.sample_count, 1);
}

/// P2-3：`>24h` 的原始行写入聚合表，24h 内的数据保持原始精度。
#[test]
fn test_aggregate_minute_windows_compresses_old_rows() {
    let (_dir, storage) = temp_sqlite();
    let now = DataPoint::now();
    // 对齐到分钟起点：+1s/+2s 必须落在同一分钟桶内，否则测试会随墙钟秒数偶发失败
    let old_ts = (now - 48 * 3600 * 1000) / 60_000 * 60_000; // 2 天前
    let recent_ts = now - 3600 * 1000; // 1 小时前
    storage
        .enqueue_batch(&[
            make_point_at("p-w", 1.0, old_ts),
            make_point_at("p-w", 2.0, old_ts + 1_000),
            make_point_at("p-w", 3.0, old_ts + 2_000),
            make_point_at("p-w", 9.0, recent_ts),
        ])
        .unwrap();

    // maintenance 每 2 ticks 才聚合一次（第 1 次只递增计数），故调用两次
    storage.maintenance().unwrap();
    storage.maintenance().unwrap();

    // 跨 24h 的宽窗口 + 分钟桶：旧段读聚合表、新段读原始行。
    // 若 writer 未写入聚合表，旧段将查不到任何桶（只有 1 条 item）。
    let result = storage
        .history_query_ex("p-w", now - 72 * 3600 * 1000, now, 100, Some(60))
        .unwrap();
    assert_eq!(result.items.len(), 2, "旧段 1 桶 + 新段 1 桶");
    assert_eq!(
        result.items[0].sample_count, 3,
        "旧段来自聚合表，3 条旧行同一分钟"
    );
    assert_eq!(result.items[0].value, 2.0, "聚合表 avg = (1+2+3)/3");
    assert_eq!(result.items[0].min_value, Some(1.0));
    assert_eq!(result.items[0].max_value, Some(3.0));
    assert_eq!(
        result.items[1].sample_count, 1,
        "新段来自原始行（24h 内不聚合）"
    );
    assert_eq!(result.items[1].value, 9.0);
}

/// P2-3 边界：聚合表写入具备幂等性——重复维护不会重复计数。
#[test]
fn test_aggregate_minute_windows_is_idempotent() {
    let (_dir, storage) = temp_sqlite();
    let now = DataPoint::now();
    // 对齐到分钟起点：+5s 必须落在同一分钟桶内，否则断言「只有一行」会随墙钟秒数偶发失败
    let old_ts = (now - 30 * 3600 * 1000) / 60_000 * 60_000;
    storage
        .enqueue_batch(&[
            make_point_at("p-idem", 1.0, old_ts),
            make_point_at("p-idem", 2.0, old_ts + 5_000),
        ])
        .unwrap();

    storage.maintenance().unwrap();
    storage.maintenance().unwrap();
    // 再跑两轮：边界桶会被重算，但样本数不得被重复累加
    storage.maintenance().unwrap();
    storage.maintenance().unwrap();

    let result = storage
        .history_query_ex("p-idem", now - 48 * 3600 * 1000, now, 100, Some(60))
        .unwrap();
    assert_eq!(result.items.len(), 1, "同一分钟桶必须只有一行");
    assert_eq!(
        result.items[0].sample_count, 2,
        "重复聚合不得改变桶内样本数"
    );
    assert_eq!(result.items[0].value, 1.5);
}

// ===== P2-9：磁盘满 → 恢复的端到端契约 =====

/// 磁盘满期间的点全部进内存缓冲（一行不写库），恢复后全部落盘：
/// 不丢、不重、顺序保持。
///
/// 反证闭环：把 `flush_fallback` 里的 `drain` 改成 `clone`（不清空缓冲）→
/// 缓冲长度断言失败，且出队会出现重复 id。
#[tokio::test]
async fn p2_disk_full_recover_flushes_all_points_without_duplication() {
    let queue = DataQueue::new_memory().unwrap();
    queue.set_disk_ok(false);

    // 3 批 × 2 点：磁盘满期间只能进 fallback
    for batch in 0..3 {
        queue
            .enqueue(vec![
                make_point(&format!("p{batch}a"), batch as f64),
                make_point(&format!("p{batch}b"), batch as f64),
            ])
            .await
            .unwrap();
    }
    assert_eq!(queue.fallback_len(), 6, "磁盘满期间的点必须全部进内存缓冲");
    assert_eq!(queue.len().await, 0, "磁盘满期间不得写入存储");

    // 恢复后的第一次 enqueue 会先 flush_fallback，再写本批
    queue.set_disk_ok(true);
    queue.enqueue(vec![make_point("p3", 3.0)]).await.unwrap();
    assert_eq!(queue.fallback_len(), 0, "恢复后缓冲必须清空");
    assert_eq!(queue.len().await, 7, "缓冲 6 个 + 新 1 个，一个都不能少");

    let items = queue.dequeue(20).await.unwrap();
    assert_eq!(items.len(), 7);
    let order: Vec<&str> = items.iter().map(|i| i.point_id.as_str()).collect();
    assert_eq!(
        order,
        vec!["p0a", "p0b", "p1a", "p1b", "p2a", "p2b", "p3"],
        "恢复后必须按缓冲顺序先落盘，再做新数据"
    );

    let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
    let unique: std::collections::HashSet<i64> = ids.iter().copied().collect();
    assert_eq!(unique.len(), 7, "不得重复出队（flush 不能把同一批发两遍）");

    queue.ack(ids).await.unwrap();
    assert_eq!(queue.len().await, 0, "ack 后不得留下幽灵行");
}

/// enqueue 在 flush_fallback 失败时不得丢掉当前新批次：
/// 旧缓冲被恢复，当前点也必须进入 fallback，供后续同步冲刷落盘。
#[tokio::test]
async fn enqueue_retains_new_points_when_flush_fallback_fails() {
    let queue = DataQueue::new_memory().unwrap();
    queue.set_disk_ok(false);
    queue.enqueue(vec![make_point("old", 1.0)]).await.unwrap();
    assert_eq!(queue.fallback_len(), 1);
    queue.set_disk_ok(true);

    // 中止 queue actor，使 tx 关闭、flush_fallback 的 send 失败
    queue._handle.abort();
    for _ in 0..100 {
        if queue.tx.is_closed() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(queue.tx.is_closed(), "queue actor 应已中止");

    let res = queue.enqueue(vec![make_point("new", 2.0)]).await;
    assert!(res.is_err(), "actor 已退出，enqueue 应返回错误");
    assert_eq!(
        queue.fallback_len(),
        2,
        "flush 失败时旧缓冲 + 当前新批次都必须保留"
    );

    // 同步冲刷可把两批都落盘，且顺序为旧批次在前
    let inserted = queue.flush_fallback_sync().unwrap();
    assert_eq!(inserted, 2);
    assert_eq!(queue.fallback_len(), 0);
    let rows = queue.storage.history_query("old", 0, i64::MAX, 10).unwrap();
    assert_eq!(rows.len(), 1, "旧批次应保留");
    let rows = queue.storage.history_query("new", 0, i64::MAX, 10).unwrap();
    assert_eq!(rows.len(), 1, "flush 失败时当前批次不得丢失");
}

/// fallback 超容量时按优先级淘汰：低优先级（Bad / stale_count 高）先被踢，
/// 高优先级保留。这里用小容量直接驱动 `push_into_fallback`，
/// 避免为测 5000 上限而灌 5001 个点。
///
/// 反证闭环：把 `find_lowest_priority_idx` 换成 `pop_front` → 保留集合里会出现 Bad 点。
#[test]
fn p2_fallback_pressure_evicts_lowest_priority_first() {
    use super::{push_points_into_fallback, FallbackBuffer};

    let mut buf = FallbackBuffer::new();
    let mut retry = 0u32;

    let bad: Vec<DataPoint> = (0..5)
        .map(|i| {
            let mut p = make_point(&format!("bad{i}"), 0.0);
            p.quality = Quality::Bad;
            p
        })
        .collect();
    let good: Vec<DataPoint> = (0..5)
        .map(|i| make_point(&format!("good{i}"), 1.0))
        .collect();

    let (retained1, dropped1) = push_points_into_fallback(&mut buf, 10, bad, false, &mut retry);
    assert_eq!((retained1, dropped1), (5, 0), "容量 10 装 5 个不该淘汰");

    // 容量收紧到 5：新增 5 个 Good 后总长 10，必须淘汰 5 个
    let (_retained2, dropped2) = push_points_into_fallback(&mut buf, 5, good, false, &mut retry);
    assert_eq!(dropped2, 5, "超容量必须淘汰 5 个");
    assert_eq!(buf.len(), 5, "淘汰后长度必须回到容量上限");
    assert!(
        buf.iter().all(|entry| entry.point.quality == Quality::Good),
        "留下的必须全是高优先级，实际: {:?}",
        buf.iter()
            .map(|entry| (&entry.point.point_id, entry.point.quality))
            .collect::<Vec<_>>()
    );
}

/// enqueue 走 fallback 且超容量时，被踢出的点数必须计入
/// `gateway_queue_persist_dropped_total`——否则真丢数据在监控上完全不可见。
#[tokio::test]
async fn p2_disk_full_overflow_counts_dropped_metric() {
    use super::FALLBACK_CAPACITY;
    use crate::engine::metrics::Metrics;
    use std::sync::Arc;

    let queue = DataQueue::new_memory().unwrap();
    let metrics = Arc::new(Metrics::new());
    queue.set_metrics(metrics.clone());
    queue.set_disk_ok(false);

    // 1 个 Bad + 恰好满容量的 Good → 溢出的 1 个必须是最低优先级的 Bad
    let mut points = vec![{
        let mut p = make_point("must-drop", 0.0);
        p.quality = Quality::Bad;
        p
    }];
    points.extend((0..FALLBACK_CAPACITY).map(|i| make_point(&format!("g{i}"), 1.0)));

    queue.enqueue(points).await.unwrap();
    assert_eq!(
        queue.fallback_len(),
        FALLBACK_CAPACITY,
        "缓冲不得超过容量上限"
    );
    assert_eq!(
        metrics
            .queue_persist
            .persist_dropped
            .load(std::sync::atomic::Ordering::Relaxed),
        1,
        "被容量淘汰的 1 个点必须计入 dropped_total"
    );
}

// ===== P2-9：fallback 反弹上限（FALLBACK_MAX_RETRIES）的端到端时序 =====
//
// 既有 `test_fallback_bounce_cap_drops_batch` 只覆盖纯函数的计数语义，
// 没有覆盖真实 `queue_task` 的写失败分支。本组用例用「可切换失败的存储替身」
// 真实驱动该分支，钉住三个现场可观测的行为：
//   1. 预算耗尽前不丢任何数据；
//   2. 耗尽那一次的写尝试把**积压整批**丢弃，并计入 dropped / bounce 指标；
//   3. 成功写入会复位预算，瞬时故障不会长期污染后续的重试机会。

/// 可切换写失败的存储替身。
///
/// 只拦截 `enqueue_batch`，其余方法全部委托给 `MemoryStorage`，
/// 保证 len / dequeue 等观测路径与生产后端行为一致。
struct FlakyEnqueueStorage {
    inner: MemoryStorage,
    fail: std::sync::atomic::AtomicBool,
    enqueue_calls: std::sync::atomic::AtomicUsize,
    maintenance_calls: std::sync::atomic::AtomicUsize,
}

impl FlakyEnqueueStorage {
    fn new() -> Self {
        Self {
            inner: MemoryStorage::new(),
            fail: std::sync::atomic::AtomicBool::new(true),
            enqueue_calls: std::sync::atomic::AtomicUsize::new(0),
            maintenance_calls: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    fn recover(&self) {
        self.fail.store(false, std::sync::atomic::Ordering::SeqCst);
    }

    fn break_again(&self) {
        self.fail.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// 等到 `queue_task` 的首次维护 tick 真正执行完。
    ///
    /// `tokio::time::interval` 的首个 tick 立即就绪，而该分支也会 drain fallback
    /// 去写库。若让它在第一轮 enqueue 之后才抢到运行权，就会替我们多消耗一次
    /// 反弹预算，使次数断言不可复现。`needs_maintenance()` 返回 true 后维护调用
    /// 可被计数，因此无需 sleep 猜时序。
    async fn wait_first_maintenance_tick(&self) {
        for _ in 0..400 {
            if self
                .maintenance_calls
                .load(std::sync::atomic::Ordering::SeqCst)
                >= 1
            {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("queue_task 的首次维护 tick 未在 2s 内执行");
    }
}

impl QueueStorage for FlakyEnqueueStorage {
    fn enqueue_batch(&self, points: &[DataPoint]) -> crate::engine::error::GatewayResult<usize> {
        self.enqueue_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            // 文案刻意避开 disk full / I/O error：走 fallback 反弹计数路径，
            // 而不是「磁盘满 30s 退避」路径。
            return Err(crate::engine::error::GatewayError::Queue(
                "test: simulated persist failure".into(),
            ));
        }
        self.inner.enqueue_batch(points)
    }

    fn dequeue_batch(&self, limit: usize) -> crate::engine::error::GatewayResult<Vec<QueuedItem>> {
        self.inner.dequeue_batch(limit)
    }

    fn ack_batch(&self, ids: &[i64]) -> crate::engine::error::GatewayResult<()> {
        self.inner.ack_batch(ids)
    }

    fn release_in_flight(&self, ids: &[i64]) -> crate::engine::error::GatewayResult<()> {
        self.inner.release_in_flight(ids)
    }

    fn cleanup_stale_in_flight(
        &self,
        cutoff_ts: i64,
    ) -> crate::engine::error::GatewayResult<usize> {
        self.inner.cleanup_stale_in_flight(cutoff_ts)
    }

    fn enqueue_history_batch(
        &self,
        points: &[DataPoint],
    ) -> crate::engine::error::GatewayResult<usize> {
        self.enqueue_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(crate::engine::error::GatewayError::Queue(
                "test: simulated persist failure".into(),
            ));
        }
        self.inner.enqueue_history_batch(points)
    }

    fn enqueue_urgent_batch(
        &self,
        points: &[DataPoint],
    ) -> crate::engine::error::GatewayResult<usize> {
        self.enqueue_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(crate::engine::error::GatewayError::Queue(
                "test: simulated persist failure".into(),
            ));
        }
        self.inner.enqueue_urgent_batch(points)
    }

    fn len(&self) -> usize {
        self.inner.len()
    }

    fn total_len(&self) -> usize {
        self.inner.total_len()
    }

    fn in_flight_count(&self) -> i64 {
        self.inner.in_flight_count()
    }

    fn history_query(
        &self,
        point_id: &str,
        start: i64,
        end: i64,
        limit: usize,
    ) -> crate::engine::error::GatewayResult<Vec<QueuedItem>> {
        self.inner.history_query(point_id, start, end, limit)
    }

    fn maintenance(&self) -> crate::engine::error::GatewayResult<()> {
        self.maintenance_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.inner.maintenance()
    }

    fn needs_maintenance(&self) -> bool {
        // 置为 true 才能让维护 tick 有可观测的副作用（供测试握手）
        true
    }

    fn name(&self) -> &str {
        "flaky-enqueue"
    }
}

/// P2-9：预算耗尽时序。前 3 轮（共 5 次写尝试）一条不丢；第 4 轮 flush
/// 把积压整批重写时预算已耗尽 → 整批丢弃并计数，随后新点重新获得预算。
#[tokio::test]
async fn p2_fallback_retry_budget_exhausts_and_drops_accumulated_batch() {
    use crate::engine::metrics::Metrics;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let storage = Arc::new(FlakyEnqueueStorage::new());
    let queue = DataQueue::with_storage(storage.clone()).unwrap();
    let metrics = Arc::new(Metrics::new());
    queue.set_metrics(metrics.clone());
    // 磁盘标志默认为 true：数据全部经 queue_task 写库，命中写失败分支
    assert!(queue.is_disk_ok(), "默认应走正常写库路径");
    // queue_task 的 30s 维护定时器用 `tokio::time::interval`，首次 tick 立即就绪，
    // 且该分支也会 drain fallback 去写库——必须先确认它已执行完，否则它会替我们
    // 额外消耗一次反弹预算，使下面的次数断言不可复现。
    storage.wait_first_maintenance_tick().await;
    assert_eq!(
        storage.enqueue_calls.load(Ordering::SeqCst),
        0,
        "首次维护 tick 时缓冲为空，不应产生写尝试"
    );

    // 第 1~3 轮共 5 次写尝试（1 + 2 + 2），恰好耗尽 FALLBACK_MAX_RETRIES；
    // 此期间一条都不能丢。
    for (round, id) in ["a", "b", "c"].iter().enumerate() {
        queue
            .enqueue(vec![make_point(id, round as f64)])
            .await
            .unwrap();
        // Len 与 Enqueue 走同一条 mpsc 且 FIFO：拿到 reply 即代表此前命令
        // （含 spawn_blocking 写库）全部处理完毕，无需 sleep 等时序。
        let _ = queue.len().await;
        assert_eq!(
            metrics
                .queue_persist
                .persist_dropped
                .load(Ordering::Relaxed),
            0,
            "第 {} 轮：预算未耗尽前不得丢弃任何数据",
            round + 1
        );
        assert_eq!(
            queue.fallback_len(),
            round + 1,
            "第 {} 轮：新点应进入 fallback 缓冲",
            round + 1
        );
    }
    assert_eq!(
        storage.enqueue_calls.load(Ordering::SeqCst),
        5,
        "前 3 轮应产生 5 次写尝试（每轮都先 flush 积压）"
    );

    // 第 4 轮：预算已耗尽 → 本轮的 flush（积压 3 条）被整批丢弃；
    // 随后本批新点再失败，从 0 重新计数，因此仍能进缓冲。
    queue.enqueue(vec![make_point("d", 3.0)]).await.unwrap();
    let _ = queue.len().await;

    assert_eq!(
        metrics
            .queue_persist
            .persist_dropped
            .load(Ordering::Relaxed),
        3,
        "积压的 3 条必须在预算耗尽时整批计入 dropped_total"
    );
    assert_eq!(
        metrics
            .queue_persist
            .fallback_bounce
            .load(Ordering::Relaxed),
        1,
        "反弹事件每次耗尽只记一次"
    );
    assert_eq!(
        metrics.queue_persist.persist_failed.load(Ordering::Relaxed),
        7,
        "写失败计数必须包含被丢弃的那一批（1+2+2+2）"
    );
    assert_eq!(queue.fallback_len(), 1, "只剩本轮新点，积压已被丢弃");

    // 恢复存储：缓冲里的新点落盘，且能查回 → 证明丢的是积压批，不是全部
    storage.recover();
    queue.flush_fallback().await.unwrap();
    assert_eq!(queue.fallback_len(), 0, "恢复后缓冲应清空");
    let items = queue.dequeue(10).await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].point_id, "d", "被丢弃的是积压批，新点必须保留");
}

/// P2-9：成功写入必须复位反弹计数。否则一次瞬时故障烧掉的预算会让之后
/// （相隔很久的）单次失败立刻丢数据，把「病态反弹保护」变成长期丢数开关。
#[tokio::test]
async fn p2_fallback_retry_budget_resets_after_successful_write() {
    use crate::engine::metrics::Metrics;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let storage = Arc::new(FlakyEnqueueStorage::new());
    let queue = DataQueue::with_storage(storage.clone()).unwrap();
    let metrics = Arc::new(Metrics::new());
    queue.set_metrics(metrics.clone());
    // 同上前置：先确认 30s 维护定时器的首次立即 tick 已执行完，避免它替我们
    // 消耗反弹预算
    storage.wait_first_maintenance_tick().await;
    assert_eq!(storage.enqueue_calls.load(Ordering::SeqCst), 0);

    // 前 3 轮把预算烧到上限（retry == FALLBACK_MAX_RETRIES）
    for (round, id) in ["a", "b", "c"].iter().enumerate() {
        queue
            .enqueue(vec![make_point(id, round as f64)])
            .await
            .unwrap();
        let _ = queue.len().await;
    }
    assert_eq!(queue.fallback_len(), 3);

    // 恢复后成功写一次：积压 3 条 + 新点 1 条全部落盘，计数复位
    storage.recover();
    queue.enqueue(vec![make_point("d", 3.0)]).await.unwrap();
    assert_eq!(queue.len().await, 4, "积压与新点都应成功落盘");
    assert_eq!(queue.fallback_len(), 0);

    // 再次故障：若计数未复位，这次失败会立即被丢弃；复位后必须照常进缓冲
    storage.break_again();
    queue.enqueue(vec![make_point("e", 4.0)]).await.unwrap();
    let _ = queue.len().await;
    assert_eq!(
        metrics
            .queue_persist
            .persist_dropped
            .load(Ordering::Relaxed),
        0,
        "瞬时故障恢复后，新的失败必须重新获得完整重试预算"
    );
    assert_eq!(queue.fallback_len(), 1, "新失败的点应进入缓冲而非被丢弃");
}

/// 回归：批量 INSERT 的占位符串按行数预拼接（`insert_sql_for_rows`），
/// 必须覆盖跨 chunk 边界的各种行数组合——满块 50 行、余块、以及 50/50/23
/// 这种多块混合。若某行数的预拼接串与实际绑定参数个数不一致，
/// `tx.execute` 会失败并静默回退逐行插入（吞吐塌陷）或直接丢行。
#[test]
fn test_bulk_insert_covers_chunk_boundary_row_counts() {
    use crate::engine::metrics::Metrics;
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("queue.db");
    let storage = SqliteStorage::new(db_path.to_str().unwrap(), Arc::new(Metrics::new())).unwrap();

    // 行数覆盖：1 / 满块 50 / 满块+1 / 跨三块 123
    for rows in [1usize, 50, 51, 123] {
        let points: Vec<DataPoint> = (0..rows)
            .map(|i| make_point(&format!("p-{}-{}", rows, i), i as f64))
            .collect();

        let inserted = storage.enqueue_batch(&points).unwrap();
        assert_eq!(
            inserted, rows,
            "rows={} 时全部行都应插入成功（预拼接占位符数必须与绑定参数数一致）",
            rows
        );
    }

    // 总行数校验：1 + 50 + 51 + 123
    assert_eq!(storage.len(), 225, "四批合计应落库 225 行");

    // 值回读校验（抽查首尾，确认列序未错位）
    let items = storage.history_query("p-123-0", 0, i64::MAX, 10).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].value, 0.0);
    let items = storage.history_query("p-123-122", 0, i64::MAX, 10).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].value, 122.0);
}

// ===== snapshot 上报：折叠命令 + 周期 cutoff（actor 级） =====

/// `CollapseSnapshot` 命令必须走通 actor 并回传折叠行数 / 周期上界；
/// 同一 cutoff 下重复出队不得再取到任何行，排空期间新到的样本留到下个周期。
#[tokio::test]
async fn snapshot_collapse_command_bounds_one_cycle() {
    use crate::queue::storage::QueueStorage;
    use std::sync::Arc;

    let (_dir, storage) = temp_sqlite();
    let storage: Arc<dyn QueueStorage> = Arc::new(storage);
    let queue = DataQueue::with_storage(storage.clone()).unwrap();

    // 必须用「当下」附近的时间戳：actor 会定期跑 retention（30 天），
    // 1970 年量级的固定时间戳会被当成过期行直接回收。
    let base = DataPoint::now() - 60_000;
    // 2 个点位 × 3 拍（时间戳错开，避开同毫秒去重索引）
    for shot in 0..3i64 {
        let points: Vec<DataPoint> = (0..2)
            .map(|i| make_point_at(&format!("p{}", i), (shot * 10 + i) as f64, base + shot))
            .collect();
        storage.enqueue_batch(&points).expect("enqueue");
    }

    let collapse = queue.collapse_snapshot().await.expect("collapse command");
    assert_eq!(collapse.superseded, 4, "6 行按点位只留最新 2 行");

    let items = queue
        .dequeue_snapshot(10, collapse.cutoff)
        .await
        .expect("dequeue snapshot");
    let mut values: Vec<f64> = items.iter().map(|i| i.value).collect();
    values.sort_by(|a, b| a.partial_cmp(b).expect("finite"));
    assert_eq!(values, vec![20.0, 21.0], "只应发送最新一拍");

    // 同一周期再排一批：cutoff 内已无未送达行（在途行也会被排除）
    assert!(
        queue
            .dequeue_snapshot(10, collapse.cutoff)
            .await
            .expect("second drain")
            .is_empty(),
        "同一周期不得重复上行同一点位"
    );

    // 排空期间新到的样本（id > cutoff）本周期不发
    storage
        .enqueue_batch(&[make_point_at("p0", 99.0, base + 10)])
        .expect("enqueue late sample");
    assert!(
        queue
            .dequeue_snapshot(10, collapse.cutoff)
            .await
            .expect("drain after late sample")
            .is_empty(),
        "cutoff 之后的样本必须留到下个周期"
    );

    // 下个周期重新折叠 + 新 cutoff 才能取到
    let next = queue.collapse_snapshot().await.expect("next collapse");
    let items = queue
        .dequeue_snapshot(10, next.cutoff)
        .await
        .expect("next cycle drain");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].value, 99.0);
}

// ===== I-37：出队顺序由 id（写入顺序）决定 =====

/// I-37：出队顺序必须由自增 id 决定，而不是 timestamp / source_ts 排序。
///
/// 反证闭环：把 `dequeue_batch` 的 `ORDER BY id ASC` 换成
/// `ORDER BY timestamp ASC` → 本用例取回的顺序会变成 p-early/p-mid/p-late。
#[test]
fn dequeue_uses_id_order_not_timestamp_order() {
    let (_dir, storage) = temp_sqlite();
    let now = DataPoint::now();
    // 插入顺序（id 1/2/3）与时间戳顺序完全相反：越晚写入的数据时间戳越旧。
    let points = vec![
        make_point_at("p-late", 1.0, now),
        make_point_at("p-mid", 2.0, now - 5_000),
        make_point_at("p-early", 3.0, now - 10_000),
    ];
    storage.enqueue_batch(&points).unwrap();

    let items = storage.dequeue_batch(10).unwrap();
    let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
    assert!(
        ids.windows(2).all(|w| w[0] < w[1]),
        "出队必须按 id 升序，实际 id 顺序: {ids:?}"
    );
    let order: Vec<&str> = items.iter().map(|i| i.point_id.as_str()).collect();
    assert_eq!(
        order,
        vec!["p-late", "p-mid", "p-early"],
        "出队顺序必须按写入顺序（id），而非时间戳"
    );
    // 测试前提：时间戳是严格降序的，与 id 顺序正好相反，否则本用例测不出差异。
    let timestamps: Vec<i64> = items.iter().map(|i| i.timestamp).collect();
    assert!(
        timestamps[0] > timestamps[1] && timestamps[1] > timestamps[2],
        "测试前提：时间戳应为降序，实际: {timestamps:?}"
    );
}

// ===== I-42：磁盘满降级路径不消耗 fallback 反弹预算 =====

/// I-42：磁盘满降级走哨兵计数（`&mut 0u32`），不消耗 5 轮 fallback 重试预算。
///
/// 若这条路径真的消耗预算，从第 `FALLBACK_MAX_RETRIES + 1` 轮起整批数据会被
/// 丢弃（`persist_dropped` 增长、`fallback_len` 不再增加）。
#[tokio::test]
async fn disk_full_path_does_not_consume_retry_budget() {
    use crate::engine::metrics::Metrics;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    let rounds = (FALLBACK_MAX_RETRIES * 2) as usize;
    assert!(rounds > FALLBACK_MAX_RETRIES as usize);

    let queue = DataQueue::new_memory().unwrap();
    let metrics = Arc::new(Metrics::new());
    queue.set_metrics(metrics.clone());
    queue.set_disk_ok(false);
    for i in 0..rounds {
        queue
            .enqueue(vec![make_point(&format!("d{i}"), i as f64)])
            .await
            .unwrap();
    }
    assert_eq!(
        queue.fallback_len(),
        rounds,
        "磁盘满路径不得消耗反弹预算，全部数据必须留在缓冲"
    );
    assert_eq!(
        metrics
            .queue_persist
            .persist_dropped
            .load(Ordering::Relaxed),
        0,
        "磁盘满路径不得丢点"
    );

    // 恢复后缓冲全部落盘，证明数据确实只是暂存而非被丢弃。
    queue.set_disk_ok(true);
    queue
        .enqueue(vec![make_point("d-last", 99.0)])
        .await
        .unwrap();
    assert_eq!(queue.fallback_len(), 0, "恢复后缓冲应清空");
    assert_eq!(
        queue.len().await,
        rounds + 1,
        "缓冲中的 rounds 个点与恢复后的新点都必须落盘"
    );
}

// ===== MQTT 断网：全部落库，恢复后按序全量补传 =====

/// 存在消费者但 broker 断网（unsent_overflow 拉满）时，采集数据必须全部进入
/// SQLite 队列（不得转入有损内存缓冲）；恢复连接后按写入顺序全量 dequeue 补传。
#[tokio::test]
async fn consumer_disconnected_persists_all_and_backfills_in_order() {
    use std::sync::Arc;

    let (_dir, storage) = temp_sqlite();
    let storage = Arc::new(storage);
    let queue = DataQueue::with_storage(storage.clone()).unwrap();
    // 探针 = true：MQTT 已配置（此刻无连接，publish 循环跳过 dequeue），
    // 模拟断网期间持续采集。
    queue.set_north_consumer_probe(Arc::new(|| true));

    // 超过 unsent_overflow 最小行数门槛（1000），确保确实触发诊断标志。
    let total = 1005usize;
    for i in 0..total {
        queue
            .enqueue(vec![make_point(&format!("o{i}"), i as f64)])
            .await
            .unwrap();
    }
    assert_eq!(
        queue.fallback_len(),
        0,
        "断网期间不得进入内存降级，所有点必须落库"
    );
    assert_eq!(queue.len().await, total, "断网期间全部采集点必须在队列中");
    assert!(
        storage.unsent_overflow(),
        "测试前提：未送达行占比达门槛应触发 unsent_overflow 诊断"
    );

    // 模拟重连后发布循环逐批 dequeue → 校验顺序与完整性 → ack。
    let mut received = Vec::with_capacity(total);
    loop {
        let items = storage.dequeue_batch(200).unwrap();
        if items.is_empty() {
            break;
        }
        let ids: Vec<i64> = items.iter().map(|i| i.id).collect();
        received.extend(items.iter().map(|i| i.point_id.clone()));
        storage.ack_batch(&ids).unwrap();
    }
    let expected: Vec<String> = (0..total).map(|i| format!("o{i}")).collect();
    assert_eq!(
        received, expected,
        "重连后必须按写入顺序全量补传，无丢失无乱序"
    );
    assert_eq!(queue.len().await, 0, "全部 ack 后队列深度归零");
}

// ===== 无北向消费者：落库为仅本地历史，后续启用 MQTT 也不得补传 =====

/// 默认配置（MQTT 关闭、无 webhook）下队列没有任何 dequeue/ack 方，
/// `unsent_overflow` 不是「上行堵塞」，不得把采集转入内存缓冲；
/// 且这些行只作本地历史（`history_only`），后续启用 MQTT 时只补传启用后新数据。
#[tokio::test]
async fn no_consumer_rows_are_history_only_and_never_backfilled() {
    use crate::engine::metrics::Metrics;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let (_dir, storage) = temp_sqlite();
    let storage = Arc::new(storage);
    let queue = DataQueue::with_storage(storage.clone()).unwrap();
    let metrics = Arc::new(Metrics::new());
    queue.set_metrics(metrics.clone());

    // 先经队列灌入 1000 条历史行（消费者探针为 false → history_only），
    // 同时达到 unsent_overflow 诊断最小行数门槛（仅诊断，不降级）。
    let consumer_present = Arc::new(AtomicBool::new(false));
    let probe_flag = consumer_present.clone();
    queue.set_north_consumer_probe(Arc::new(move || probe_flag.load(Ordering::Relaxed)));

    let now = DataPoint::now();
    let unsent: Vec<DataPoint> = (0..1000)
        .map(|i| make_point_at(&format!("u{i}"), 1.0, now - i as i64))
        .collect();
    queue.enqueue(unsent).await.unwrap();
    queue.enqueue(vec![make_point("hist", 1.0)]).await.unwrap();
    assert_eq!(
        queue.fallback_len(),
        0,
        "无消费者时不得进入内存降级，数据必须照常落库"
    );
    assert_eq!(
        queue.len().await,
        0,
        "仅本地历史行插入即 delivered=1，不计入待投递深度"
    );
    assert_eq!(
        queue.total_len().await,
        1001,
        "历史行必须写入队列表（总行数可见，用于容量水位）"
    );
    assert!(
        !storage.unsent_overflow(),
        "历史行不是待投递积压，不得触发 unsent_overflow 告警"
    );
    assert_eq!(
        metrics
            .queue_persist
            .persist_dropped
            .load(Ordering::Relaxed),
        0
    );

    // 后续热启用 MQTT（消费者出现）：启用前落库的 1001 条历史行不得被补传，
    // 只有启用后新采的 2 个点可以被 dequeue，且只按 2 条待投递计算积压。
    consumer_present.store(true, Ordering::Relaxed);
    queue.enqueue(vec![make_point("new1", 1.0)]).await.unwrap();
    queue.enqueue(vec![make_point("new2", 2.0)]).await.unwrap();
    // 等队列任务处理完两条新数据（len 是同步命令往返）。
    assert_eq!(queue.len().await, 2, "只有启用后新数据计入待投递深度");
    assert_eq!(queue.total_len().await, 1003);

    let items = storage.dequeue_batch(5000).unwrap();
    let ids: Vec<&str> = items.iter().map(|i| i.point_id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["new1", "new2"],
        "启用 MQTT 前写入的历史行不得被补传，只允许新数据出队"
    );
    let ack_ids: Vec<i64> = items.iter().map(|i| i.id).collect();
    storage.ack_batch(&ack_ids).unwrap();
    // 1001 条历史行仍在（delivered=1 / history_only=1），由 retention/容量清理。
    assert_eq!(queue.len().await, 0, "ack 后待投递深度归零，不被历史行污染");
    assert_eq!(queue.total_len().await, 1003, "历史与已送达行仍占总行数");
    assert_eq!(
        queue_health_with_total(
            queue.len().await as i64,
            queue.total_len().await as i64,
            DEFAULT_MAX_QUEUE_ROWS,
            true
        ),
        QueueHealth::Ok,
        "启用 MQTT 后旧本地历史不得让健康判定误报背压"
    );
    assert!(
        storage.dequeue_batch(10).unwrap().is_empty(),
        "历史行永不出队"
    );
    let hist = storage.history_query("hist", 0, i64::MAX, 10).unwrap();
    assert!(!hist.is_empty(), "本地历史查询仍可检索到仅历史行");
}

/// 有消费者（断网未恢复）时 unsent_overflow 只是诊断：仍落库、不进内存缓冲。
#[tokio::test]
async fn consumer_present_unsent_overflow_keeps_persisting() {
    let (_dir, storage) = temp_sqlite();
    let now = DataPoint::now();
    let unsent: Vec<DataPoint> = (0..1000)
        .map(|i| make_point_at(&format!("u{i}"), 1.0, now - i as i64))
        .collect();
    storage.enqueue_batch(&unsent).unwrap();
    assert!(storage.unsent_overflow(), "测试前提：同上");

    let queue = DataQueue::with_storage(Arc::new(storage)).unwrap();
    queue.set_north_consumer_probe(Arc::new(|| true));

    queue
        .enqueue(vec![make_point("blocked", 1.0)])
        .await
        .unwrap();
    assert_eq!(queue.fallback_len(), 0, "unsent overflow 不得导致降级");
    assert_eq!(
        queue.len().await,
        1001,
        "有消费者但断网时新点必须落库等待补传"
    );
}

/// 队列控制面公开方法的端到端行为：唤醒通知 / 保留天数 / 历史升级 /
/// 紧急出队 / 释放重投 / 快照折叠 / 总行数 / 淘汰统计 / 磁盘健康端口。
///
/// 这些接口是上报循环与健康监控的契约入口，只做「可调用」覆盖不够，
/// 这里同时断言状态流转，避免接口存在但语义失效。
#[tokio::test]
async fn queue_control_api_round_trip() {
    use crate::engine::ports::DiskHealthSink;
    use crate::queue::storage::SnapshotCollapse;

    let queue = DataQueue::new_memory().unwrap();
    let probe = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let probe_for_queue = probe.clone();
    queue.set_north_consumer_probe(Arc::new(move || {
        probe_for_queue.load(std::sync::atomic::Ordering::Relaxed)
    }));

    // 周期发布唤醒信号必须真的送达等待方
    let publish_notify = queue.publish_notifier();
    queue.notify_publish_tick();
    tokio::time::timeout(std::time::Duration::from_secs(1), publish_notify.notified())
        .await
        .expect("notify_publish_tick 应唤醒 publish_notifier 等待方");

    // 保留天数设置是控制命令：发送后队列仍可正常处理后续命令
    queue.set_storage_retention_days(Some(7)).await;

    // 仅本地历史行先落库，再由 promote_history 原地升级为待上行行
    let hist = make_point("hist", 1.0);
    queue
        .enqueue_classified(vec![ClassifiedPoint::new(
            hist.clone(),
            UplinkClass::HistoryOnly,
        )])
        .await
        .unwrap();
    assert_eq!(queue.len().await, 0, "历史行不计入待投递深度");
    assert_eq!(queue.total_len().await, 1);

    queue
        .promote_history(vec![hist], UplinkClass::Periodic)
        .await;
    let promoted = queue.dequeue(10).await.unwrap();
    assert_eq!(promoted.len(), 1);
    assert_eq!(promoted[0].point_id, "hist");
    queue.ack(vec![promoted[0].id]).await.unwrap();

    // 紧急行只由 dequeue_urgent 取出；release 后可被重新出队
    queue
        .enqueue_classified(vec![ClassifiedPoint::new(
            make_point("urgent", 2.0),
            UplinkClass::Urgent,
        )])
        .await
        .unwrap();
    let urgent = queue.dequeue_urgent(10).await.unwrap();
    assert_eq!(urgent.len(), 1);
    assert_eq!(urgent[0].point_id, "urgent");
    queue.release(vec![urgent[0].id]).await;
    let urgent_again = queue.dequeue_urgent(10).await.unwrap();
    assert_eq!(urgent_again.len(), 1, "release 后应可重新出队");
    queue.ack(vec![urgent_again[0].id]).await.unwrap();

    // 内存后端不支持折叠：退化为不折叠、不限制上界，并可按 cutoff 出队
    queue.enqueue(vec![make_point("snap", 3.0)]).await.unwrap();
    let collapse = queue.collapse_snapshot().await.unwrap();
    assert_eq!(collapse, SnapshotCollapse::unrestricted());
    let snapshot = queue.dequeue_snapshot(10, collapse.cutoff).await.unwrap();
    assert_eq!(snapshot.len(), 1);
    assert_eq!(snapshot[0].point_id, "snap");
    queue.ack(vec![snapshot[0].id]).await.unwrap();

    assert_eq!(queue.evicted_stats(), (0, 0), "内存后端不淘汰数据");
    assert_eq!(queue.total_len().await, 0, "ack 后内存后端不保留行");
    assert!(queue.is_empty().await);

    // DiskHealthSink 端口与固有方法共享同一状态字段
    DiskHealthSink::set_disk_ok(&queue, false);
    assert!(!queue.is_disk_ok());
    DiskHealthSink::flush_fallback(&queue).await.unwrap();
    DiskHealthSink::set_disk_ok(&queue, true);
    assert!(queue.is_disk_ok());

    queue.drain_and_wait().await;
}
