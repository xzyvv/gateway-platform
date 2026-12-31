//! Modbus 采集器固有方法：构造 / 异常分级 / 带重试读 / 批量读
//!
//! `Collector` trait 的实现（单点读写、多点写）见 `trait_impl.rs`；
//! 合并参数自适应状态与写分组辅助见 `merge.rs`。

use std::collections::HashMap;
use std::sync::Arc;

use futures::stream::{FuturesUnordered, StreamExt};

use crate::config::PointConfig;
use crate::engine::model::{DataPoint, Quality};

use super::{
    build_read_request, convert_value, merge_batches, parse_coils_response, parse_point_value,
    parse_read_response, read_function_code, CollectorError, CollectorResult, ModbusCollector,
    ModbusExceptionCode,
};
use crate::south::protocol::ResultSlots;

/// ROI-11：合并批次的分组键。
///
/// 点位级超时参与分组，保证不同超时的点位不会合进同一帧——否则只能取最大值，
/// 让快点位为慢点位买单。`None` 表示沿用总线超时，全部落在同一组。
pub(super) fn read_group_key(p: &PointConfig) -> (u8, u8, Option<u64>) {
    (p.slave_id.unwrap_or(1), read_function_code(p), p.timeout_ms)
}

/// 把单个点位结果写入共享进度槽（槽下标按入参 `points` 顺序对齐）。
fn write_point_slot(
    point_index: &HashMap<String, usize>,
    slots: &ResultSlots,
    id: &str,
    dp: &DataPoint,
) {
    if let Some(&i) = point_index.get(id) {
        slots.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(Ok(dp.clone()));
    }
}

/// 按并发上限执行各批次，**每个批次完成时立即回调 `on_done`**（写共享槽），
/// 而不是等所有批次全部返回后再统一处理。
///
/// 这样外层 `tokio::time::timeout` 到期 drop 本 future 时，已完成批次的结果
/// 已落在共享槽里；挂起/未完成的批次仍保持 `None`，由调用方按超时处理。
/// 信号量语义与原先 `join_all` + `sem.acquire()` 一致。
async fn run_batches<B, R, Fut, F, C>(
    batches: &[B],
    concurrency: usize,
    read: F,
    mut on_done: C,
) -> Vec<(usize, R)>
where
    F: Fn(&B) -> Fut,
    Fut: std::future::Future<Output = R>,
    C: FnMut(&B, &R),
{
    let sem = Arc::new(tokio::sync::Semaphore::new(concurrency.max(1)));
    let mut pending = FuturesUnordered::new();
    for (i, batch) in batches.iter().enumerate() {
        let sem = Arc::clone(&sem);
        let fut = read(batch);
        pending.push(async move {
            let _permit = sem.acquire().await;
            let res = fut.await;
            (i, res)
        });
    }
    let mut outcomes = Vec::new();
    while let Some((i, res)) = pending.next().await {
        on_done(&batches[i], &res);
        outcomes.push((i, res));
    }
    outcomes
}

impl ModbusCollector {
    // Bug 186 (N16): single-point read uses _with_retry variant.
    /// 在 bootstrap 阶段调用；调用后所有 read/write 路径上的 ModbusException
    /// 都会按 is_recoverable / is_config_error 分类上报。
    pub fn with_metrics(mut self, metrics: Arc<crate::engine::metrics::Metrics>) -> Self {
        self.metrics = Some(metrics);
        self
    }

    // Bug 186 (N16): single-point read uses _with_retry variant.
    ///   - 配置类（非法 FC/地址/值）：只 warn + 递增 modbus_exception_config_error_total，不重试
    ///   - 可恢复类（从站忙/故障/确认/存储错）：warn + 递增 modbus_exception_recoverable_total。
    ///     上层调用方应决定是否重试（见 read_registers_with_retry 等）
    ///   - 未知：保守按可恢复处理（不轻易放弃）
    ///
    /// 返回 (建议重试?, 异常枚举, 分类标签 for log)。
    fn classify_exception(&self, code: u8) -> (bool, ModbusExceptionCode, &'static str) {
        let exc = ModbusExceptionCode::from_code(code);
        let label = if exc.is_config_error() {
            "config_error"
        } else if exc.is_recoverable() {
            "recoverable"
        } else {
            "unknown"
        };
        if let Some(m) = &self.metrics {
            if exc.is_config_error() {
                m.protocol_exception
                    .modbus_config_error
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            } else {
                m.protocol_exception
                    .modbus_recoverable
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        }
        (exc.is_recoverable(), exc, label)
    }

    // Bug 186 (N16): single-point read uses _with_retry variant.
    /// - 配置类异常：直接返回原错误，不重试
    /// - 可恢复异常：sleep backoff 50ms 后重试一次；仍失败则累计 retry_exhausted
    /// - 其它错误（InvalidFrame/ChecksumError 等）：原样透传
    pub(super) async fn read_registers_with_retry(
        &self,
        slave: u8,
        fc: u8,
        start_addr: u16,
        count: u16,
        timeout_ms: Option<u64>,
    ) -> CollectorResult<Vec<u16>> {
        let request = build_read_request(slave, fc, start_addr, count);
        // 关键：异常响应是「从站正常应答的一帧」，由 parse_read_response 识别，
        // 而不是 bus.transaction 的 Err。原实现只匹配 `Err(ModbusException)`，
        // 于是异常码永远进不了重试/计数分支（Bug 186 的「可恢复异常重试一次」
        // 实际是死代码）。这里把「事务结果 + 解帧结果」先合并，再统一分类。
        // ROI-11：点位级超时随事务下发（None = 沿用总线配置）。
        let first = match self
            .bus
            .transaction_with_timeout(request.clone(), Some(count), timeout_ms)
            .await
        {
            Ok(resp) => parse_read_response(slave, fc, count, &resp),
            Err(e) => Err(e),
        };
        let code = match first {
            Ok(regs) => return Ok(regs),
            Err(CollectorError::ModbusException(code)) => code,
            // 超时 / 校验错 / 非法帧不是「从站回了异常码」，原样透传，不重试
            Err(e) => return Err(e),
        };
        {
            let (retryable, exc, label) = self.classify_exception(code);
            if !retryable {
                tracing::warn!(
                    target: "south.modbus",
                    "modbus exception ({}): fc={:#04x} slave={} addr={} count={} -> {}",
                    label, fc, slave, start_addr, count, exc.description()
                );
                return Err(CollectorError::ModbusException(code));
            }
            if crate::engine::priority::in_debug_read() {
                tracing::warn!(
                    target: "south.modbus",
                    "modbus exception ({}) during debug read: fc={:#04x} slave={} addr={} -> {} (no retry)",
                    label, fc, slave, start_addr, exc.description()
                );
                return Err(CollectorError::ModbusException(code));
            }
            tracing::warn!(
                target: "south.modbus",
                "modbus exception ({}): fc={:#04x} slave={} addr={} count={} -> {} (will retry once after 50ms backoff)",
                label, fc, slave, start_addr, count, exc.description()
            );
            // Bug 186: 单次重试——现网 90%+ 的 recoverable 都是偶发。
            // 一次重试足够；第二次重试会让通信周期翻倍，无明显收益。
            // 注（R-6 复核结论）：这一层与 bus 层的 retry_count 不是重复——
            // bus 层只重试传输类错误（NoReply/Checksum/Io），本层只重试
            // 「从站回了可恢复异常码」这一协议类错误，两者覆盖不同错误类别，
            // 删任意一层都会丢失对应场景的重试能力。最坏耗时为
            // 「首次往返 + 一次完整 bus 重试预算(3T+400ms)」，可接受，故保持现状。
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let second = match self
                .bus
                .transaction_with_timeout(request, Some(count), timeout_ms)
                .await
            {
                Ok(resp) => parse_read_response(slave, fc, count, &resp),
                Err(e) => Err(e),
            };
            match second {
                Ok(regs) => {
                    tracing::info!(
                        target: "south.modbus",
                        "modbus exception ({}): retry succeeded for fc={:#04x} slave={} addr={}",
                        label, fc, slave, start_addr
                    );
                    Ok(regs)
                }
                Err(e) => {
                    if let Some(m) = &self.metrics {
                        m.protocol_exception
                            .modbus_retry_exhausted
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                    tracing::error!(
                        target: "south.modbus",
                        "modbus exception ({}): retry exhausted for fc={:#04x} slave={} addr={}: {}",
                        label, fc, slave, start_addr, e
                    );
                    Err(e)
                }
            }
        }
    }

    // Bug 186 (N16): single-point read uses _with_retry variant.
    pub(super) async fn read_coils_with_retry(
        &self,
        slave: u8,
        fc: u8,
        start_addr: u16,
        count: u16,
        timeout_ms: Option<u64>,
    ) -> CollectorResult<Vec<bool>> {
        let request = build_read_request(slave, fc, start_addr, count);
        // 同 read_registers_with_retry：异常帧由 parse_coils_response 识别，
        // 必须合并「事务结果 + 解帧结果」后再分类，否则异常码走不到重试。
        // 修复(R-3)：线圈读同样传 expected_count —— FC01/02 的期望字节数是
        // ceil(count/8)（frames.rs 的 C-3 修复已区分位/寄存器两种公式），
        // 传 None 会让定帧失去字节数校验，脏数据下可能把本帧与后续噪声粘连。
        let first = match self
            .bus
            .transaction_with_timeout(request.clone(), Some(count), timeout_ms)
            .await
        {
            Ok(resp) => parse_coils_response(slave, fc, count, &resp),
            Err(e) => Err(e),
        };
        let code = match first {
            Ok(bits) => return Ok(bits),
            Err(CollectorError::ModbusException(code)) => code,
            Err(e) => return Err(e),
        };
        {
            let (retryable, exc, label) = self.classify_exception(code);
            if !retryable {
                tracing::warn!(
                    target: "south.modbus",
                    "modbus exception ({}): fc={:#04x} slave={} addr={} count={} -> {}",
                    label, fc, slave, start_addr, count, exc.description()
                );
                return Err(CollectorError::ModbusException(code));
            }
            if crate::engine::priority::in_debug_read() {
                tracing::warn!(
                    target: "south.modbus",
                    "modbus exception ({}) during debug read: fc={:#04x} slave={} addr={} -> {} (no retry)",
                    label, fc, slave, start_addr, exc.description()
                );
                return Err(CollectorError::ModbusException(code));
            }
            tracing::warn!(
                target: "south.modbus",
                "modbus exception ({}): fc={:#04x} slave={} addr={} count={} -> {} (will retry once after 50ms backoff)",
                label, fc, slave, start_addr, count, exc.description()
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let second = match self
                .bus
                .transaction_with_timeout(request, Some(count), timeout_ms)
                .await
            {
                Ok(resp) => parse_coils_response(slave, fc, count, &resp),
                Err(e) => Err(e),
            };
            match second {
                Ok(bits) => {
                    tracing::info!(
                        target: "south.modbus",
                        "modbus exception ({}): retry succeeded for fc={:#04x} slave={} addr={}",
                        label, fc, slave, start_addr
                    );
                    Ok(bits)
                }
                Err(e) => {
                    if let Some(m) = &self.metrics {
                        m.protocol_exception
                            .modbus_retry_exhausted
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                    tracing::error!(
                        target: "south.modbus",
                        "modbus exception ({}): retry exhausted for fc={:#04x} slave={} addr={}: {}",
                        label, fc, slave, start_addr, e
                    );
                    Err(e)
                }
            }
        }
    }

    /// 批量读取（§9.1 分组合并算法）
    ///
    /// 直接调用路径（测试等）保留原返回类型；内部经共享进度槽收集结果，
    /// 槽在此路径上仅作中转，返回值仍为入参顺序的 `Vec<DataPoint>`。
    pub async fn read_batch_points(&self, points: &[PointConfig]) -> Vec<DataPoint> {
        let slots: ResultSlots = Arc::new(std::sync::Mutex::new(
            (0..points.len()).map(|_| None).collect(),
        ));
        self.read_batch_points_with_slots(points, slots).await
    }

    /// 缺陷 #7：与 [`Self::read_batch_points`] 相同的分组合并算法，但每产生一个
    /// 点位结果就立即写入共享槽 `slots`（await 在锁外、锁内立即写）。
    ///
    /// 调度层在 `tokio::time::timeout` 下使用：超时 drop future 时，已完成合并的
    /// 点位结果仍在槽中，不会被整批判 Timeout。merge / 分批语义完全不变。
    pub(crate) async fn read_batch_points_with_slots(
        &self,
        points: &[PointConfig],
        slots: ResultSlots,
    ) -> Vec<DataPoint> {
        // 点位 id → 槽下标：results 按 id 汇总，槽按入参下标对齐。
        let point_index: HashMap<String, usize> = points
            .iter()
            .enumerate()
            .map(|(i, p)| (p.id.clone(), i))
            .collect();
        // 决策表 #3：按观测自适应 gap
        // （保守：仅调 gap，不调 max_count；max_count 为 Modbus 协议上限）
        let adaptive_gap = self.merge_stats.lock().next_gap();
        // 按 (slave_id, function_code, 点位级超时) 分组
        //
        // ROI-11：超时也作为分组键——不同超时的点位不再合进同一帧，
        // 否则只能被迫取最大值，让快点位为慢点位买单。未配置超时的点位
        // 全部落在 None 组，行为与改动前完全一致。
        let mut groups: HashMap<(u8, u8, Option<u64>), Vec<&PointConfig>> = HashMap::new();
        for p in points {
            groups.entry(read_group_key(p)).or_default().push(p);
        }

        let mut results: HashMap<String, DataPoint> = HashMap::new();

        for ((slave, fc, timeout_ms), mut group) in groups {
            group.sort_by_key(|p| p.address_num.unwrap_or(0));

            if fc == 1 || fc == 2 {
                // 线圈/离散输入：按位读取
                // max_count 保持 2000（Modbus 协议位打包上限）
                let batches = merge_batches(&group, adaptive_gap, 2000);
                // Bug 217: 原实现逐帧 `await`，TCP 流水线并发（tcp_concurrent）从未生效。
                // 改为按总线并发上限受控并发提交：Modbus TCP 单 socket 可多事务在途；
                // 串口总线 max_concurrency()==1，信号量退化为 1 个在途，等价于原顺序读取。
                // 保持 RS485 半双工的物理串行化。
                // P0-1：用 read_concurrency（总容量 − 写保留槽）而不是 max_concurrency，
                // 与 TransactionPool 的普通事务准入上限保持一致；否则多开的并发必然拿到 Busy。
                // B7/B8：手动调试读串行提交，避免 TCP 批量读同时占满普通读槽位挤占采集。
                let concurrency = if crate::engine::priority::in_debug_read() {
                    1
                } else {
                    self.bus.read_concurrency().max(1)
                };
                let outcomes = run_batches(
                    &batches,
                    concurrency,
                    |batch| {
                        // Bug 186 (N16): use _with_retry variant on batch read path.
                        self.read_coils_with_retry(
                            slave,
                            fc,
                            batch.start_addr,
                            batch.count,
                            timeout_ms,
                        )
                    },
                    |batch, res| match res {
                        Ok(bits) => {
                            for p in &batch.points {
                                let idx = (p.address_num.unwrap_or(0) - batch.start_addr) as usize;
                                let bit = bits.get(idx).copied().unwrap_or(false);
                                let raw = if bit { 1.0 } else { 0.0 };
                                let value = convert_value(p, raw);
                                let dp = DataPoint {
                                    point_id: p.id.clone(),
                                    device_id: p.device_id.clone().unwrap_or_else(|| p.bus.clone()),
                                    value,
                                    raw_value: raw,
                                    raw_type: "bool".to_string(),
                                    quality: Quality::Good,
                                    quality_reason: String::new(),
                                    timestamp: DataPoint::now(),
                                    source_ts: DataPoint::now(),
                                    stale_count: 0,
                                    value_text: None,
                                };
                                write_point_slot(&point_index, &slots, &p.id, &dp);
                                results.insert(p.id.clone(), dp);
                            }
                        }
                        Err(e) => {
                            for p in &batch.points {
                                let dp = DataPoint::failed(
                                    &p.id,
                                    &p.device_id.clone().unwrap_or_else(|| p.bus.clone()),
                                    None,
                                    0,
                                    e.to_quality(),
                                    &e.quality_reason("modbus_batch_failed"),
                                    0,
                                );
                                write_point_slot(&point_index, &slots, &p.id, &dp);
                                results.insert(p.id.clone(), dp);
                            }
                        }
                    },
                )
                .await;
                // 决策表 #3：本 (slave, fc=1|2) 组的成功批次数写入 stats
                let successful_pts: u64 = outcomes
                    .iter()
                    .filter(|(_, res)| res.is_ok())
                    .map(|(i, _)| batches[*i].points.len() as u64)
                    .sum();
                if !outcomes.is_empty() {
                    let avg = successful_pts as f64 / outcomes.len() as f64;
                    self.merge_stats.lock().observe(avg);
                }
            } else {
                // 寄存器：FC03/FC04
                // max_count 保持 125（Modbus 协议寄存器读上限）
                let batches = merge_batches(&group, adaptive_gap, 125);
                // Bug 217: 同线圈分支——受控并发提交，让 tcp_concurrent 真正生效。
                // P0-1：用 read_concurrency（总容量 − 写保留槽）而不是 max_concurrency，
                // 与 TransactionPool 的普通事务准入上限保持一致；否则多开的并发必然拿到 Busy。
                // B7/B8：手动调试读串行提交，避免 TCP 批量读同时占满普通读槽位挤占采集。
                let concurrency = if crate::engine::priority::in_debug_read() {
                    1
                } else {
                    self.bus.read_concurrency().max(1)
                };
                let outcomes = run_batches(
                    &batches,
                    concurrency,
                    |batch| {
                        // Bug 186 (N16): use _with_retry variant on batch read path.
                        self.read_registers_with_retry(
                            slave,
                            fc,
                            batch.start_addr,
                            batch.count,
                            timeout_ms,
                        )
                    },
                    |batch, res| match res {
                        Ok(regs) => {
                            for p in &batch.points {
                                let dp = parse_point_value(p, regs, batch.start_addr);
                                write_point_slot(&point_index, &slots, &p.id, &dp);
                                results.insert(p.id.clone(), dp);
                            }
                        }
                        Err(e) => {
                            for p in &batch.points {
                                let dp = DataPoint::failed(
                                    &p.id,
                                    &p.device_id.clone().unwrap_or_else(|| p.bus.clone()),
                                    None,
                                    0,
                                    e.to_quality(),
                                    &e.quality_reason("modbus_read_failed"),
                                    0,
                                );
                                write_point_slot(&point_index, &slots, &p.id, &dp);
                                results.insert(p.id.clone(), dp);
                            }
                        }
                    },
                )
                .await;
                // 决策表 #3：本 (slave, fc=3|4) 组的成功批次数写入 stats
                let successful_pts: u64 = outcomes
                    .iter()
                    .filter(|(_, res)| res.is_ok())
                    .map(|(i, _)| batches[*i].points.len() as u64)
                    .sum();
                if !outcomes.is_empty() {
                    let avg = successful_pts as f64 / outcomes.len() as f64;
                    self.merge_stats.lock().observe(avg);
                }
            }
        }

        points
            .iter()
            .map(|p| {
                results.remove(&p.id).unwrap_or_else(|| {
                    DataPoint::failed(
                        &p.id,
                        &p.device_id.clone().unwrap_or_else(|| p.bus.clone()),
                        None,
                        0,
                        Quality::Bad,
                        // 协议返回了 Ok 但没有该点的结果（组内结果缺失），
                        // 没有可用的错误对象，只能标为 OTHER。
                        "modbus_no_result:OTHER",
                        0,
                    )
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod batch_slot_tests {
    use super::*;
    use std::time::Duration;

    /// 某批次完成后立即写共享槽；后续批次挂起并被外层超时 drop 时，
    /// 已完成批次的点位结果仍保留在槽中，不会被整批丢弃。
    #[tokio::test]
    async fn completed_batch_stays_in_shared_slot_after_outer_timeout() {
        let point_index: HashMap<String, usize> =
            [("p0".to_string(), 0usize), ("p1".to_string(), 1usize)]
                .into_iter()
                .collect();
        let slots: ResultSlots = Arc::new(std::sync::Mutex::new(vec![None, None]));
        let batches = ["p0", "p1"];

        let fut = run_batches(
            &batches,
            2,
            |id| {
                let id = *id;
                async move {
                    if id == "p0" {
                        Some(10.0f64)
                    } else {
                        // 模拟后续批次永久挂起（设备无响应）
                        std::future::pending::<Option<f64>>().await
                    }
                }
            },
            |id, res| {
                if let Some(v) = res {
                    let dp = DataPoint::good(id, "dev", *v, *v, "f64");
                    write_point_slot(&point_index, &slots, id, &dp);
                }
            },
        );
        let timed_out = tokio::time::timeout(Duration::from_millis(50), fut)
            .await
            .is_err();
        assert!(timed_out, "后续批次挂起，外层必须超时");

        let guard = slots.lock().unwrap_or_else(|e| e.into_inner());
        let first = guard[0]
            .as_ref()
            .expect("已完成批次的点位结果必须已写入共享槽")
            .as_ref()
            .expect("已完成批次应为成功结果");
        assert_eq!(first.point_id, "p0");
        assert_eq!(first.value, 10.0);
        assert!(guard[1].is_none(), "挂起批次尚未完成，槽应保持空");
    }
}
