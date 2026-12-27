//! IEC 104 采集器 `Collector` trait 实现：建链 / 断连 / 单点与批量读 / 控制写入口。
//!
//! 具体报文交互（总召唤、对时、命令下发、keepalive）分别由 interrogation.rs /
//! command.rs / keepalive.rs 的固有方法实现，trait 方法仅做转调。

use std::sync::atomic::Ordering;

use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

use crate::config::PointConfig;
use crate::engine::model::{AddressReadEntry, AddressReadResult, DataPoint, Quality};
use crate::south::protocol::{
    convert_value, write_not_sent_error, Collector, CollectorError, CollectorResult, ResultSlots,
};

use super::frames::{build_uframe, encode_command_object, read_frame, STARTDT_ACT, STARTDT_CON};
use super::{command_type_of, Iec104Collector};

impl Iec104Collector {
    /// 由快照值构造 DataPoint（read / read_batch 共用）
    ///
    /// `source_ts` 为 CP56Time2a 时标（决策表 #17），无时标时为 0。
    fn to_datapoint(
        point: &PointConfig,
        raw_value: f64,
        quality: Quality,
        source_ts: u64,
        quality_reason: &str,
    ) -> DataPoint {
        DataPoint {
            point_id: point.id.clone(),
            device_id: point.device_id.clone().unwrap_or_default(),
            // 快照里存的是原始值（float / normalized / scaled），scale/offset/formula 与
            // CT/PT 变比统一在 common 层换算；此前 IEC104 配了这些也不生效
            value: convert_value(point, raw_value),
            raw_value,
            raw_type: "iec104".into(),
            quality,
            quality_reason: quality_reason.to_string(),
            timestamp: chrono::Utc::now().timestamp_millis(),
            source_ts: source_ts as i64,
            stale_count: 0,
            value_text: None,
        }
    }

    /// 解析点位地址为 IOA（十进制，协议线上仅 3 字节：0 ~ 16777215）
    pub(super) fn parse_ioa(addr: &str) -> CollectorResult<u32> {
        let ioa = addr
            .trim()
            .parse::<u32>()
            .map_err(|_| CollectorError::InvalidConfig(format!("invalid IOA '{addr}'")))?;
        if ioa > 0x00FF_FFFF {
            return Err(CollectorError::InvalidConfig(format!(
                "invalid IOA '{addr}': out of 24-bit range 0..=16777215"
            )));
        }
        Ok(ioa)
    }

    /// 单点读取：解析 IOA → 惰性建链 → 总召唤刷新快照 → 从快照取值
    pub(super) async fn read_point(&self, point: &PointConfig) -> CollectorResult<DataPoint> {
        let ioa = Self::parse_ioa(&point.address)?;

        // C-12: 生产路径不调 `Collector::connect`（同 mc 模块背景），
        // read 入口惰性建链：既是首连入口，也是 keepalive 判定断连后的重建入口。
        // 用 is_connected() 短路——已连接时不碰 stream 锁（避免与 keepalive
        // 探测窗口抢锁导致采集路径多等一个探测超时）。
        if !self.is_connected() {
            self.connect().await?;
        }

        // 单点读取语义 = 现场即时值：每次都执行一次总召唤（返回全站快照）。
        // 旧实现在此命中缓存直接返回，导致点位值永久冻结——已移除该捷径。
        self.interrogate().await?;

        let cache = self.data.lock().await;
        match cache.get(&ioa) {
            Some((val, q, ts, reason)) => Ok(Self::to_datapoint(point, *val, *q, *ts, reason)),
            None => Err(CollectorError::NoReply),
        }
    }

    /// 批量读取：整批点位共享**一次**总召唤快照
    ///
    /// IEC 104 总召唤一次即返回全站数据，逐点各发一次总召唤既低效、又会把
    /// N(S)/N(R) 与 server 发送窗口（k ≤ 12）打满；故本协议覆盖默认的"逐点 read"。
    pub(super) async fn read_batch_points(
        &self,
        points: &[PointConfig],
    ) -> Vec<CollectorResult<DataPoint>> {
        let slots: ResultSlots = std::sync::Arc::new(std::sync::Mutex::new(
            (0..points.len()).map(|_| None).collect(),
        ));
        self.read_batch_points_with_slots(points, slots.clone())
            .await;
        let mut guard = slots.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .iter_mut()
            .map(|s| s.take().unwrap_or(Err(CollectorError::NoReply)))
            .collect()
    }

    /// 缺陷 #7：与 [`Self::read_batch_points`] 相同的「一次总召唤 + 共享快照」语义，
    /// 但每产生一个点位结果就立即写入共享槽 `slots`（await 在锁外、锁内立即写）。
    /// 组超时 drop future 时，已完成点位的结果仍在槽中，不会被整批判 Timeout。
    pub(super) async fn read_batch_points_with_slots(
        &self,
        points: &[PointConfig],
        slots: ResultSlots,
    ) {
        if points.is_empty() {
            return;
        }
        let set = |idx: usize, r: CollectorResult<DataPoint>| {
            slots.lock().unwrap_or_else(|e| e.into_inner())[idx] = Some(r);
        };

        if !self.is_connected() {
            if let Err(e) = self.connect().await {
                // 保留原始错误变体（IoError / Timeout / BusClosed 等），
                // 不要统一压平成 IoError，否则统计层无法按稳定错误码分类。
                for i in 0..points.len() {
                    set(i, Err(crate::south::protocol::clone_collector_error(&e)));
                }
                return;
            }
        }

        // 一次总召唤刷新整批点位；失败时整批返回同因错误（不逐点重复等待）
        if let Err(e) = self.interrogate().await {
            // 总召唤失败可能是 InvalidFrame / NoReply 等，保留原变体供质量原因与监控分类。
            for i in 0..points.len() {
                set(i, Err(crate::south::protocol::clone_collector_error(&e)));
            }
            return;
        }

        let cache = self.data.lock().await;
        for (i, p) in points.iter().enumerate() {
            let r = match Self::parse_ioa(&p.address) {
                Ok(ioa) => match cache.get(&ioa) {
                    Some((val, q, ts, reason)) => Ok(Self::to_datapoint(p, *val, *q, *ts, reason)),
                    None => Err(CollectorError::NoReply),
                },
                Err(e) => Err(e),
            };
            set(i, r);
        }
    }

    /// 按 IOA 直读（不依赖点位表）
    ///
    /// IEC 104 协议**没有**「读单个 IOA」的请求帧，唯一取数机制是总召唤
    /// （C_IC_NA_1 / ASDU 100）一次返回全站快照。故「按 IOA 直读」= 一次总召唤
    /// → 从本轮快照取目标 IOA。
    ///
    /// 未命中语义：目标 IOA 不在本轮快照里 → `value = None`，
    /// **不返回 0**（0 是合法工程量，静默 0 会把「从站没这个点」误读成「值为 0」）。
    pub(super) async fn read_addresses_by_ioa(
        &self,
        addresses: &[u32],
    ) -> CollectorResult<AddressReadResult> {
        if addresses.is_empty() {
            return Ok(AddressReadResult {
                entries: Vec::new(),
                snapshot: Vec::new(),
            });
        }

        // 惰性建链（与 read_point 同口径）：首连入口 + keepalive 判定断连后的重建入口。
        if !self.is_connected() {
            self.connect().await?;
        }

        // 一次总召唤刷新整站快照（失败时如实返回错误，不返回空快照冒充成功）
        self.interrogate().await?;

        let cache = self.data.lock().await;

        // 命中项：与请求地址一一对应，保持请求顺序
        let entries: Vec<AddressReadEntry> = addresses
            .iter()
            .map(|ioa| match cache.get(ioa) {
                Some((val, q, ts, _reason)) => AddressReadEntry {
                    address: *ioa,
                    value: Some(*val),
                    quality: Some(*q),
                    source_ts: *ts as i64,
                },
                None => AddressReadEntry {
                    address: *ioa,
                    value: None,
                    quality: None,
                    source_ts: 0,
                },
            })
            .collect();

        // 全量快照：按 IOA 升序，保证前端渲染稳定
        let mut snapshot: Vec<AddressReadEntry> = cache
            .iter()
            .map(|(ioa, (val, q, ts, _reason))| AddressReadEntry {
                address: *ioa,
                value: Some(*val),
                quality: Some(*q),
                source_ts: *ts as i64,
            })
            .collect();
        snapshot.sort_by_key(|e| e.address);

        Ok(AddressReadResult { entries, snapshot })
    }

    /// 决策表 #18：写入 = 下发控制方向命令
    ///
    /// 命令类型由 `point.function_code` 决定：46=双点 / 50=调节步 / 其余（含 45 与未指定）=单点，
    /// 见 [`command_type_of`]。目标值语义：0 → 分/降；非 0 → 合/升。返回 Ok 即代表从站已给出
    /// 肯定确认（COT=激活确认/激活终止），未被确认一律返回错误，绝不静默丢弃控制命令。
    pub(super) async fn write_point(&self, point: &PointConfig, value: f64) -> CollectorResult<()> {
        let ioa = Self::parse_ioa(&point.address)?;
        let type_id = command_type_of(point.function_code);
        let obj = encode_command_object(type_id, value);

        if !self.is_connected() {
            // 建链失败时命令帧尚未发出，属明确失败（不能按 IoError 误判为 WriteUncertain）
            self.connect().await.map_err(write_not_sent_error)?;
        }
        self.send_command(ioa, type_id, obj).await
    }
}

impl Collector for Iec104Collector {
    fn name(&self) -> &'static str {
        "iec104"
    }

    fn bus_name(&self) -> &str {
        &self.bus_name
    }

    fn connect<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CollectorResult<()>> + Send + 'a>> {
        Box::pin(async move {
            let mut guard = self.stream.lock().await;
            if guard.is_some() {
                return Ok(());
            }

            // 建链超时：SYN 被丢弃（设备掉电 / 黑洞路由 / 防火墙 DROP）时裸 connect 会
            // 挂到内核超时，期间同总线读写全部排在 stream 锁后（与 bus::tcp_task 同口径）。
            let stream = tokio::time::timeout(
                crate::south::protocol::CONNECT_TIMEOUT,
                TcpStream::connect(&self.addr),
            )
            .await
            .map_err(|_| {
                CollectorError::IoError(format!(
                    "IEC104 connect {} timeout after {}s",
                    self.addr,
                    crate::south::protocol::CONNECT_TIMEOUT.as_secs()
                ))
            })?
            .map_err(|e| {
                CollectorError::IoError(format!("IEC104 connect {} failed: {}", self.addr, e))
            })?;

            let mut stream = stream;

            let frame = build_uframe(STARTDT_ACT);
            stream
                .write_all(&frame)
                .await
                .map_err(|e| CollectorError::IoError(format!("send STARTDT: {}", e)))?;

            // 读必须带超时：从站不回 STARTDT_CON 时裸 read_exact 会永久挂起并占住
            // stream 锁（keepalive / 采集 / 诊断全部排队等待）。
            let resp = tokio::time::timeout(self.io_timeout, read_frame(&mut stream))
                .await
                .map_err(|_| {
                    CollectorError::IoError(format!(
                        "IEC104 STARTDT no response within {} ms",
                        self.io_timeout.as_millis()
                    ))
                })??;
            // STARTDT_CON 是建链成功的唯一依据。旧实现只在命中时打 debug、其它应答
            // 一律放行并置 connected=true：从站回残留数据 / 其它 U 帧时建链被误判成功，
            // 后续总召唤与遥控全部无应答，现场表现为整条总线 Timeout 且日志无线索。
            // 必须完整比对 4 字节控制域：STARTDT_CON = 0B 00 00 00；只看首字节会把
            // 其它首字节碰巧为 0x0B 的畸形/残留帧误判为握手成功。
            if resp.len() < 4 || resp[..4] != STARTDT_CON {
                return Err(CollectorError::IoError(format!(
                    "IEC104 STARTDT not confirmed (expected {:02X?}, got {:02X?})",
                    STARTDT_CON,
                    &resp[..resp.len().min(4)]
                )));
            }
            tracing::debug!("IEC104 STARTDT confirmed");

            self.connected.store(true, Ordering::Relaxed);
            // 新建链：IEC 104 的 N(S)/N(R) 从 0 重新开始
            self.seq_send.store(0, Ordering::Relaxed);
            self.seq_recv.store(0, Ordering::Relaxed);

            // 决策表 #19：建链后主动对时（C_CS_NA_1, 103）。
            // 电力从站依赖主站下发时标做 SOE 时标准确，故随建链同步一次；
            // 失败仅告警不影响建链（个别从站不支持对时不应导致整链不可用）。
            // 注意：必须在 stream 移入 guard 之前调用（借用 &mut stream）。
            self.send_clock_sync(&mut stream).await;

            *guard = Some(stream);
            drop(guard); // 显式释放锁，spawn 之前

            // C-12: 连接成功后启动 keepalive supervisor
            self.spawn_keepalive_supervisor();

            Ok(())
        })
    }

    fn disconnect<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            // C-12: 先停 supervisor（让 supervisor 退出循环），再 drop stream
            if let Ok(mut h) = self.keepalive_handle.try_lock() {
                if let Some(handle) = h.take() {
                    handle.abort();
                }
            }
            let _ = self.stream.lock().await.take();
            self.connected.store(false, Ordering::Relaxed);
        })
    }

    fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    fn diag_supported(&self) -> bool {
        true
    }

    /// P4：IEC104 连通性诊断 = TCP 建链 + STARTDT 握手 + 一次总召唤。
    ///
    /// 只看「TCP 连上」不足以证明远动链路可用：现场常见 TCP 通但 STARTDT 未被
    /// 从站确认、或公共地址/IOA 配置错误导致总召唤返回空。因此这里把建链与
    /// 总召唤都走一遍，并报告本轮拿到的 IOA 数量；调用方（/api/protocols/:name/diag）
    /// 已先暂停该总线，诊断与采集不会争用同一链路。
    fn diag<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = String> + Send + 'a>> {
        Box::pin(async move {
            if !self.is_connected() {
                if let Err(e) = self.connect().await {
                    return format!("iec104@{}: 建链失败（{}）", self.bus_name, e);
                }
            }
            match self.interrogate().await {
                Ok(()) => {
                    let ioa_count = self.data.lock().await.len();
                    format!(
                        "iec104@{}: TCP 已连接，STARTDT 已确认，总召唤返回 {} 个 IOA",
                        self.bus_name, ioa_count
                    )
                }
                Err(CollectorError::NoReply) => format!(
                    "iec104@{}: TCP 已连接，但总召唤未返回任何数据（检查公共地址 / 总召唤是否被从站接受）",
                    self.bus_name
                ),
                Err(e) => format!(
                    "iec104@{}: TCP 已连接，但总召唤失败（{}）",
                    self.bus_name, e
                ),
            }
        })
    }

    fn read<'a>(
        &'a self,
        point: &'a PointConfig,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CollectorResult<DataPoint>> + Send + 'a>>
    {
        Box::pin(self.read_point(point))
    }

    fn read_batch<'a>(
        &'a self,
        points: &'a [PointConfig],
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Vec<CollectorResult<DataPoint>>> + Send + 'a>,
    > {
        Box::pin(self.read_batch_points(points))
    }

    /// 缺陷 #7：沿用 `read_batch` 的一次总召唤共享快照语义，每个点位结果产生即写
    /// 共享槽，组超时 drop future 时已完成结果不丢失（await 在锁外、锁内立即写）。
    fn read_batch_with_slots<'a>(
        &'a self,
        points: &'a [PointConfig],
        slots: ResultSlots,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            self.read_batch_points_with_slots(points, slots).await;
        })
    }

    fn read_addresses<'a>(
        &'a self,
        addresses: &'a [u32],
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = CollectorResult<AddressReadResult>> + Send + 'a>,
    > {
        Box::pin(self.read_addresses_by_ioa(addresses))
    }

    fn write<'a>(
        &'a self,
        point: &'a PointConfig,
        value: f64,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CollectorResult<()>> + Send + 'a>> {
        Box::pin(self.write_point(point, value))
    }
}

#[cfg(test)]
mod conversion_tests {
    use super::*;

    /// 用最小 JSON 造点位配置：只写关心的字段，其余走 serde 默认值
    fn point(extra: serde_json::Value) -> PointConfig {
        let mut base = serde_json::json!({
            "id": "p1", "bus": "b1", "protocol": "iec104", "address": "100",
            "interval": 1,
        });
        if let (Some(b), Some(e)) = (base.as_object_mut(), extra.as_object()) {
            for (k, v) in e {
                b.insert(k.clone(), v.clone());
            }
        }
        serde_json::from_value(base).expect("point config")
    }

    /// 读路径必须按点位换算：scale/offset 与 CT/PT 变比统一在 common 层应用。
    /// 回归：此前 IEC104 把快照里的原始值直接当工程量，配了 scale 也不生效。
    #[test]
    fn to_datapoint_applies_scale_offset_and_ratio() {
        let p = point(serde_json::json!({
            "unit": "kW", "scale": 0.1, "offset": 1.0,
            "ct_ratio": 30.0, "pt_ratio": 100.0,
        }));
        let dp = Iec104Collector::to_datapoint(&p, 2.0, Quality::Good, 123, "");
        // 原始 2 → ×0.1+1 = 1.2 二次侧 → ×30×100 = 3600 一次侧
        assert!((dp.value - 3600.0).abs() < 1e-9, "got {}", dp.value);
        assert!((dp.raw_value - 2.0).abs() < 1e-9, "原始值必须保留");
        assert_eq!(dp.source_ts, 123);
    }

    /// 批量读失败回填必须保留原始错误变体，不能压平成 IoError。
    #[test]
    fn clone_collector_error_preserves_variant() {
        use crate::south::protocol::clone_collector_error;
        use std::time::Duration;
        assert!(matches!(
            clone_collector_error(&CollectorError::InvalidFrame("bad".into())),
            CollectorError::InvalidFrame(_)
        ));
        assert!(matches!(
            clone_collector_error(&CollectorError::NoReply),
            CollectorError::NoReply
        ));
        assert!(matches!(
            clone_collector_error(&CollectorError::Timeout(Duration::from_secs(1))),
            CollectorError::Timeout(_)
        ));
    }

    /// IOA 在 IEC 104 报文中仅 3 字节：超过 0xFFFFFF 必须按非法配置拒绝，
    /// 不能静默拼出截断地址后永远 NoReply。
    #[test]
    fn parse_ioa_enforces_24bit_range() {
        assert_eq!(
            Iec104Collector::parse_ioa("16777215").expect("max 24-bit IOA"),
            0x00FF_FFFF
        );
        assert!(matches!(
            Iec104Collector::parse_ioa("16777216"),
            Err(CollectorError::InvalidConfig(_))
        ));
        assert!(Iec104Collector::parse_ioa("abc").is_err());
    }

    /// 未配置 scale/offset 时换算必须是恒等，避免给存量点位引入偏移
    #[test]
    fn to_datapoint_without_scale_is_identity() {
        let p = point(serde_json::json!({ "unit": "V" }));
        let dp = Iec104Collector::to_datapoint(&p, 220.0, Quality::Good, 0, "");
        assert!((dp.value - 220.0).abs() < 1e-9, "got {}", dp.value);
    }
}
