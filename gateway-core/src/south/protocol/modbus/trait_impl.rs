//! Modbus 采集器的 `Collector` trait 实现：单点读写 / 批量读 / 多点写
//!
//! 固有方法（构造、重试读、批量读）见 `collector.rs`；写分组辅助见 `merge.rs`。

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;

use crate::config::PointConfig;
use crate::engine::codec::crc::crc16;
use crate::engine::model::{DataPoint, PointDataType, Quality};
use crate::south::bus::BusPriority;
use crate::south::protocol::{ensure_write_value_finite, validate_write_value, ResultSlots};

use super::merge::WriteItem;
use super::{
    build_read_request, build_write_multi_coils, build_write_multi_registers,
    clone_collector_error, convert_value, encode_register_values, encoded_register_count,
    merge_write_batches, parse_point_value, parse_read_response, read_function_code,
    read_register_count, reverse_convert, write_kind_of, Collector, CollectorError,
    CollectorResult, ModbusCollector, ModbusExceptionCode, WriteKind, MAX_WRITE_COILS,
    MAX_WRITE_REGISTERS,
};

impl ModbusCollector {
    /// 写失败映射：把「可能已下发」类错误转成 [`CollectorError::WriteUncertain`]。
    ///
    /// 判定规则见 [`crate::south::protocol::mark_write_uncertain_counted`]（协议无关实现）。
    fn mark_write_uncertain(&self, e: CollectorError) -> CollectorError {
        crate::south::protocol::mark_write_uncertain_counted(&self.bus, e)
    }
}

impl Collector for ModbusCollector {
    fn name(&self) -> &'static str {
        "modbus"
    }

    fn bus_name(&self) -> &str {
        self.bus.name()
    }

    /// DD-11：把运行时自适应 gap 暴露给只读的「调度优化」展示，避免前端估算。
    fn merge_gap(&self) -> Option<u16> {
        Some(self.merge_stats.lock().next_gap())
    }

    fn diag_supported(&self) -> bool {
        true
    }

    /// C2：Modbus 族诊断 = 建链后用 FC03 真实读一次保持寄存器。
    ///
    /// 探针固定 `slave=1 / addr=0 / count=1`：不依赖点位配置，单帧最小开销，
    /// 也是绝大多数 Modbus 兼容设备的通用可读区起点。回读成功即同时证明
    /// 「链路可用 + 从站应答 + 帧格式/CRC 正确」；异常码与无应答按真实原因分档
    /// 报告，绝不返回假 "ok"（假成功会让运维把设备故障读成链路正常）。
    fn diag<'a>(&'a self) -> Pin<Box<dyn Future<Output = String> + Send + 'a>> {
        Box::pin(async move {
            const DIAG_SLAVE: u8 = 1;
            const DIAG_ADDR: u16 = 0;
            const DIAG_COUNT: u16 = 1;
            let bus = self.bus.name().to_string();
            let request = build_read_request(DIAG_SLAVE, 0x03, DIAG_ADDR, DIAG_COUNT);

            let response = match self.bus.transaction(request, Some(DIAG_COUNT)).await {
                Ok(r) => r,
                Err(CollectorError::ModbusException(code)) => {
                    let exc = ModbusExceptionCode::from_code(code);
                    return format!(
                        "modbus@{}: 链路可达，但从站 {} 对 FC03@{}+1 返回异常码 0x{:02X}（{}）；核对从站地址/寄存器地址是否对应现场设备",
                        bus, DIAG_SLAVE, DIAG_ADDR, code, exc.description()
                    );
                }
                Err(e) => {
                    return format!(
                        "modbus@{}: FC03 读取无应答/链路失败（{}）；检查总线端点（串口/TCP）、波特率/校验位、从站供电与接线、超时设置",
                        bus, e
                    );
                }
            };

            match parse_read_response(DIAG_SLAVE, 0x03, DIAG_COUNT, &response) {
                Ok(regs) => format!(
                    "modbus@{}: FC03 读取成功（slave={}, 起始地址={}, 寄存器数={}, 回读值={}）",
                    bus,
                    DIAG_SLAVE,
                    DIAG_ADDR,
                    regs.len(),
                    regs.first().copied().unwrap_or(0)
                ),
                Err(CollectorError::ModbusException(code)) => {
                    let exc = ModbusExceptionCode::from_code(code);
                    format!(
                        "modbus@{}: 链路可达，但从站 {} 对 FC03@{}+1 返回异常码 0x{:02X}（{}）；核对从站地址/寄存器地址是否对应现场设备",
                        bus, DIAG_SLAVE, DIAG_ADDR, code, exc.description()
                    )
                }
                Err(e) => format!(
                    "modbus@{}: 回帧校验失败（{}）；设备有应答但帧不合法，检查校验位/字节序/总线干扰",
                    bus, e
                ),
            }
        })
    }

    fn read<'a>(
        &'a self,
        point: &'a PointConfig,
    ) -> Pin<Box<dyn Future<Output = CollectorResult<DataPoint>> + Send + 'a>> {
        Box::pin(async move {
            // 读路径只认读功能码：可写功能码（5/6/15/16）在轮询时必须归一化，
            // 否则 FC06 会被当读请求下发成写单寄存器帧。
            let fc = read_function_code(point);
            if fc == 1 || fc == 2 {
                // Bug 186 (N16): single-point read uses _with_retry variant.
                let slave = point.slave_id.unwrap_or(1);
                let addr = point.address_num.unwrap_or(0);
                let bits = self
                    .read_coils_with_retry(slave, fc, addr, 1, point.timeout_ms)
                    .await?;
                let bit = bits.first().copied().unwrap_or(false);
                let raw = if bit { 1.0 } else { 0.0 };
                let value = convert_value(point, raw);
                return Ok(DataPoint {
                    point_id: point.id.clone(),
                    device_id: point.device_id.clone().unwrap_or_else(|| point.bus.clone()),
                    value,
                    raw_value: raw,
                    raw_type: "bool".to_string(),
                    quality: Quality::Good,
                    quality_reason: String::new(),
                    timestamp: DataPoint::now(),
                    source_ts: DataPoint::now(),
                    stale_count: 0,
                    value_text: None,
                });
            }

            // 寄存器宽度必须与批量/写路径同源（`read_register_count`：`data_type`
            // 优先、`register_count` 仅兜底）。旧实现这里反过来以 `register_count`
            // 优先，配 `data_type: f32` + `register_count: 1` 时只申请 1 个寄存器，
            // `parse_point_value` 判定越界 → 单点读静默返回 Bad，而批量采集正常。
            let reg_count = read_register_count(point);
            let slave = point.slave_id.unwrap_or(1);
            let fc = read_function_code(point);
            let addr = point.address_num.unwrap_or(0);
            // Bug 186 (N16): single-point read uses _with_retry variant.
            let regs = self
                .read_registers_with_retry(slave, fc, addr, reg_count, point.timeout_ms)
                .await?;
            Ok(parse_point_value(point, &regs, addr))
        })
    }

    fn read_batch<'a>(
        &'a self,
        points: &'a [PointConfig],
    ) -> Pin<Box<dyn Future<Output = Vec<CollectorResult<DataPoint>>> + Send + 'a>> {
        Box::pin(async move {
            self.read_batch_points(points)
                .await
                .into_iter()
                .map(Ok)
                .collect()
        })
    }

    /// 缺陷 #7：批量读的共享进度槽版本——沿用与 `read_batch` 相同的分组合并
    /// 算法，并在每个点位结果产生时同步写槽，使组超时后已完成结果不丢失。
    #[allow(private_interfaces)]
    fn read_batch_with_slots<'a>(
        &'a self,
        points: &'a [PointConfig],
        slots: ResultSlots,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let _ = self.read_batch_points_with_slots(points, slots).await;
        })
    }

    fn write<'a>(
        &'a self,
        point: &'a PointConfig,
        value: f64,
    ) -> Pin<Box<dyn Future<Output = CollectorResult<()>> + Send + 'a>> {
        Box::pin(async move {
            let slave = point.slave_id.unwrap_or(1);
            let fc = point.function_code.unwrap_or(3);
            let addr = point.address_num.unwrap_or(0);

            // 反向换算：value -> raw（公式无法反推时直接取 value 作为 raw）
            let raw = reverse_convert(point, value);
            // 非有限值/越界值在组帧与建链前拒绝，禁止 `as` 静默截断写入错误值
            ensure_write_value_finite(value, "modbus")?;
            ensure_write_value_finite(raw, "modbus")?;

            // Bug 161: 按配置功能码映射到正确的“写”功能码。
            //   1 | 5  -> 0x05  写单线圈
            //   3 | 6  -> 0x06  写单寄存器
            //   15      -> 0x0F  写多线圈（FC15；当前实现保守用 count=1，等价于 FC05）
            //   16      -> 0x10  写多寄存器（FC16；当前取 value 作为唯一待写寄存器）
            // 旧实现把所有非 1/5 的 fc 一律当作 FC06 写寄存器，FC04/FC02 等只读点。
            // 会被写到错误的寄存器/线圈空间。FC02/FC04 为只读，显式拒绝。
            let write_fc: u8 = match fc {
                1 | 5 => 0x05,
                3 | 6 => 0x06,
                15 => 0x0F,
                16 => 0x10,
                other => {
                    // 未下发（帧都没构造出来）→ 写确定未生效 → 明确失败，可安全重试。
                    return Err(CollectorError::Unsupported(format!(
                        "unsupported write function code {} (only fc 1/5/3/6/15/16 are writable)",
                        other
                    )));
                }
            };

            // 寄存器写：校验反向换算后的原始值落在目标数据类型范围内
            if matches!(write_fc, 0x06 | 0x10) {
                let dt = point.data_type_enum().unwrap_or(PointDataType::U16);
                validate_write_value(raw, dt)?;
            }

            let req: Vec<u8> = match write_fc {
                0x05 => {
                    // 写单个线圈 FC05
                    let coil_val = if raw != 0.0 { 0xFF } else { 0x00 };
                    let mut frame = vec![
                        slave,
                        0x05,
                        (addr >> 8) as u8,
                        (addr & 0xFF) as u8,
                        coil_val,
                        0x00,
                    ];
                    let crc = crc16(&frame);
                    frame.push((crc & 0xFF) as u8);
                    frame.push((crc >> 8) as u8);
                    frame
                }
                0x06 => {
                    // Bug 219: 旧实现用 `raw as u16` 浮点转整型走饱和语义——
                    // I16 点位写负值（如 -5）会饱和到 0，写入值错误。
                    // 改用 encode_register_values 按数据类型编码（I16 走
                    // (raw as i16).to_be_bytes()），与读路径解码互逆。
                    // Bug 220: 多寄存器类型（U32/I32/F32 等）FC06 一帧写不下。
                    // 旧实现只写低 1 个寄存器导致值损坏；regs 多于 1 个时
                    // 自动升级到 FC16 写全部寄存器。
                    let regs = encode_register_values(point, raw);
                    if regs.len() == 1 {
                        // 写单个寄存器 FC06
                        let reg_val = regs[0];
                        let mut frame = vec![
                            slave,
                            0x06,
                            (addr >> 8) as u8,
                            (addr & 0xFF) as u8,
                            (reg_val >> 8) as u8,
                            (reg_val & 0xFF) as u8,
                        ];
                        let crc = crc16(&frame);
                        frame.push((crc & 0xFF) as u8);
                        frame.push((crc >> 8) as u8);
                        frame
                    } else {
                        build_write_multi_registers(slave, addr, &regs)
                    }
                }
                0x0F => {
                    // 写多线圈 FC15：本轮保守实现用 count=1（单线圈），
                    // 走与 FC05 等价的语义。后续如需"真多线圈批量"，
                    // 需要扩展 Collector::write 接受线圈位数组，超出本轮范围。
                    let coils = [raw != 0.0];
                    build_write_multi_coils(slave, addr, 1, &coils)
                }
                0x10 => {
                    // Bug 220: 旧实现固定只写 1 个寄存器（[raw as u16]），
                    // U32/I32/F32 占 2 寄存器（I64 占 4 寄存器）类型只写一半，
                    // 从站侧值损坏。按数据类型编码全部寄存器后整帧下发。
                    let regs = encode_register_values(point, raw);
                    build_write_multi_registers(slave, addr, &regs)
                }
                _ => unreachable!("write_fc mapped above"),
            };

            // Bug 161: 正常响应是请求的 8 字节回显（slave,fc,addrH,addrL,valH,valL,crcl,crcH）。
            // 旧实现仅校验 len<6，6~7 字节的截断响应会被误判为写入成功。现要求 len>=8
            // 且逐字节与请求回显比对，防止截断/错配响应被当作成功。
            // Bug 218: FC15/FC16 的响应只有前 6 字节与请求相同（slave/fc/addr/qty），
            // 请求的第 6-7 字节是 byteCount+数据，而响应第 6-7 字节是 CRC——
            // 旧实现对所有写功能码统一做 8 字节全量回显比对，导致 FC15/FC16
            // 单点写必然失败（除非 CRC 恰好与数据字节相等）。现按帧内功能码区分。
            // FC05/FC06 保持 8 字节全回显比对；FC15/FC16 只比对前 6 字节
            // （与 write_multi 的多点写校验方式一致）。
            let expect_echo = req.clone();
            // 写事务**禁止自动重发**（见 `BusTransaction::retry_allowed`）：
            // 写帧一旦下发，从站可能已经执行；应答丢失时重发会造成重复写
            // （累加 / 脉冲类点位直接出错）。失败转成 WriteUncertain 上报。
            let resp = self
                .bus
                .transaction_no_retry(req, None, BusPriority::Control)
                .await
                .map_err(|e| self.mark_write_uncertain(e))?;
            // 修复(R-1)：从站拒绝写入时回的是 5 字节异常帧
            // [slave][fc|0x80][exception_code][crc_lo][crc_hi]。
            // 旧实现直接走下面的 `resp.len() < 8` 判定，把它当成「回显不匹配」，
            // 异常码（0x02 非法地址 / 0x04 从站故障）被彻底吞掉，现场只能看到
            // 「write response mismatch」，无法区分设备拒绝写与总线噪声。
            // 定帧层（extract_modbus_frame）本来就正确识别了 5 字节异常帧，这里补上语义。
            if resp.len() == 5 && resp[1] == (expect_echo[1] | 0x80) {
                return Err(CollectorError::ModbusException(resp[2]));
            }
            // 第三批#8：写成功响应按**语义字段**校验（前 6 字节），不再整帧比对。
            // 详见 verify_write_echo 的说明。
            // 回显不匹配 → 应答无法解析，写很可能已执行 → 结果未知（禁止自动重试）。
            verify_write_echo(&resp, &expect_echo).map_err(|e| self.mark_write_uncertain(e))?;
            Ok(())
        })
    }

    /// 批量写入多个点位（决策表 #1：Modbus FC15/FC16 多点写）
    ///
    /// 分组策略。
    /// 1. 携带非法写功能码（`write_kind_of` 返回 `None`）的点位逐点回退到 `write`（返回具体错误）
    /// 2. 其余按 `(slave_id, WriteKind)` 分组（`BTreeMap` 保证遍历顺序稳定）
    /// 3. 组内按地址升序排列后，用 `merge_write_batches` 做**严格连续**合并（空洞必须拆帧）
    /// 4. 单点片段仍走 `write`（保持 FC05/FC06 语义与 8 字节回显校验）；
    ///    多点片段构建 FC15/FC16 帧，一次事务写多个线圈/寄存器。
    ///
    /// 返回结果与入参**等长且逐位对应**（按下标回填）。
    fn write_multi<'a>(
        &'a self,
        points: &'a [(&'a PointConfig, f64)],
    ) -> Pin<Box<dyn Future<Output = Vec<CollectorResult<()>>> + Send + 'a>> {
        Box::pin(async move {
            let n = points.len();
            let mut slots: Vec<Option<CollectorResult<()>>> = (0..n).map(|_| None).collect();

            // (slave, kind) -> 组内成员 [(addr, units, 入参下标)]
            let mut groups: BTreeMap<(u8, WriteKind), Vec<WriteItem>> = BTreeMap::new();
            for (idx, (point, value)) in points.iter().enumerate() {
                let fc = point.function_code.unwrap_or(3);
                match write_kind_of(fc) {
                    Some(kind) => {
                        // 与单点写同口径：先校验有限值与目标类型范围，非法点位就地失败，
                        // 不进入分组，避免被并进同一帧后拖累其它点或写出截断值。
                        let raw = reverse_convert(point, *value);
                        let check = if kind == WriteKind::Coil {
                            ensure_write_value_finite(*value, "modbus coil")
                                .and_then(|_| ensure_write_value_finite(raw, "modbus coil"))
                        } else {
                            let dt = point.data_type_enum().unwrap_or(PointDataType::U16);
                            ensure_write_value_finite(*value, "modbus")
                                .and_then(|_| validate_write_value(raw, dt))
                        };
                        if let Err(e) = check {
                            slots[idx] = Some(Err(e));
                            continue;
                        }
                        let slave = point.slave_id.unwrap_or(1);
                        let addr = point.address_num.unwrap_or(0);
                        let units = if kind == WriteKind::Coil {
                            1
                        } else {
                            // ROI-11 + B12：寄存器宽度必须与**实际写值编码**同源。
                            // encode_register_values 只按 data_type 取宽度（无 data_type
                            // 恒为 U16=1 个寄存器）；旧实现复用 read_register_count，
                            // 在「无 data_type + register_count>1」时合并步长与编码
                            // 长度不一致，FC16 帧里后续点位会写到错误寄存器。
                            encoded_register_count(point)
                        };
                        groups
                            .entry((slave, kind))
                            .or_default()
                            .push((addr, units, idx));
                    }
                    // 非法写功能码：逐点回退，由 write 返回具体错误
                    None => {
                        slots[idx] = Some(self.write(points[idx].0, points[idx].1).await);
                    }
                }
            }

            for ((slave, kind), mut items) in groups {
                items.sort_by_key(|(addr, _, _)| *addr);
                let (max_units, is_coil) = match kind {
                    WriteKind::Coil => (MAX_WRITE_COILS, true),
                    WriteKind::Register => (MAX_WRITE_REGISTERS, false),
                };
                let keys: Vec<(u16, u16)> = items.iter().map(|(a, u, _)| (*a, *u)).collect();

                for batch in merge_write_batches(&keys, max_units) {
                    let range = batch.range.clone();
                    // 单点片段：回退到 write，保持 FC05/FC06 语义与严格 8 字节回显校验
                    if range.len() == 1 {
                        let idx = items[range.start].2;
                        slots[idx] = Some(self.write(points[idx].0, points[idx].1).await);
                        continue;
                    }

                    // 多点片段：构建 FC15/FC16 帧
                    let req = if is_coil {
                        let mut coils = Vec::with_capacity(batch.units as usize);
                        for i in range.clone() {
                            let idx = items[i].2;
                            let raw = reverse_convert(points[idx].0, points[idx].1);
                            coils.push(raw != 0.0);
                        }
                        build_write_multi_coils(slave, batch.start_addr, batch.units, &coils)
                    } else {
                        let mut regs = Vec::new();
                        for i in range.clone() {
                            let idx = items[i].2;
                            let (point, value) = points[idx];
                            let raw = reverse_convert(point, value);
                            regs.extend_from_slice(&encode_register_values(point, raw));
                        }
                        build_write_multi_registers(slave, batch.start_addr, &regs)
                    };

                    // FC15/FC16 响应 = 8 字节回显（slave,fc,addrH,addrL,qtyH,qtyL,crcL,crcH）。
                    // 请求的 6/7 字节是 byte_count + 数据，与响应第 6/7 字节（CRC）不同，
                    // 故多帧写只能比对**前 6 字节**（slave/fc/addr/qty），不能整段比对。
                    let expect = req.clone();
                    let resp = match self
                        .bus
                        .transaction_no_retry(req, None, BusPriority::Control)
                        .await
                    {
                        Ok(r) => r,
                        Err(e) => {
                            // 与单点写一致：写失败转 WriteUncertain（本批点位可能已生效）。
                            let e = self.mark_write_uncertain(e);
                            for i in range.clone() {
                                slots[items[i].2] = Some(Err(clone_collector_error(&e)));
                            }
                            continue;
                        }
                    };
                    // 修复(R-1)：批量写同样要先识别 5 字节异常帧，否则整批点位
                    // 只会拿到「回显不匹配」，丢失从站给出的异常码。
                    if resp.len() == 5 && resp[1] == (expect[1] | 0x80) {
                        let code = resp[2];
                        for i in range.clone() {
                            slots[items[i].2] = Some(Err(CollectorError::ModbusException(code)));
                        }
                        continue;
                    }
                    // 第三批#8：与单点写共用同一套语义校验。
                    // 回显不匹配 → 应答无法解析，写很可能已执行 → 结果未知。
                    if let Err(e) = verify_write_echo(&resp, &expect) {
                        let msg = format!(
                            "write_multi response mismatch (slave {}, addr {}): {}",
                            slave, batch.start_addr, e
                        );
                        let e = self.mark_write_uncertain(CollectorError::InvalidFrame(msg));
                        for i in range.clone() {
                            slots[items[i].2] = Some(Err(clone_collector_error(&e)));
                        }
                        continue;
                    }
                    for i in range.clone() {
                        slots[items[i].2] = Some(Ok(()));
                    }
                }
            }

            slots
                .into_iter()
                .map(|s| {
                    s.unwrap_or_else(|| {
                        Err(CollectorError::InvalidFrame(
                            "modbus write_multi internal: point not processed".into(),
                        ))
                    })
                })
                .collect()
        })
    }
}

/// 写响应语义校验：只比协议字段，不比 CRC。
///
/// 第三批#8。写成功响应固定 8 字节：
/// `[slave][fc][addr_h][addr_l][值或数量_h][值或数量_l][crc_l][crc_h]`。
/// 前 6 字节是语义字段——FC05/06 为写入值、FC15/16 为写入数量——必须与请求一致；
/// CRC 由定帧层（`extract_modbus_frame`）统一校验，这里不再重复。
///
/// 旧实现对 FC05/06 做 8 字节全等比对（含 CRC）。串口下从站原样回显请求，恰好成立；
/// 但 TCP 路径的响应是 `build_rtu_response` 重建的（重算 CRC），"整帧相等"实际依赖
/// 重建 CRC 恰好与原请求 CRC 一致。一旦 MBAP 封装或功能码映射有改动，这种巧合就会
/// 静默失效，表现为"写其实成功但报 mismatch"。按语义字段比对可消除这一脆弱点。
fn verify_write_echo(resp: &[u8], expect: &[u8]) -> CollectorResult<()> {
    if resp.len() != 8 {
        return Err(CollectorError::InvalidFrame(format!(
            "write response must be 8 bytes, got {}",
            resp.len()
        )));
    }
    let semantic = 6.min(expect.len());
    if resp[..semantic] != expect[..semantic] {
        return Err(CollectorError::InvalidFrame(format!(
            "write response mismatch: expect {:02X?}, got {:02X?}",
            &expect[..semantic],
            &resp[..semantic]
        )));
    }
    Ok(())
}
