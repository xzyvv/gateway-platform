//! Web 层服务门面（Facade）
//!
//! 收敛 web 对 north/south 内部模块的直接依赖：handler 只依赖本模块，
//! 底层模块路径或实现变化时（如协议注册表重构、模板引擎迁移）只需改这一处。
//!
//! 注：这里封装的能力均为**无状态纯函数/常量**，故使用门面函数与再导出，
//! 而非 `web::traits` 的 trait 注入——trait 注入是为需要 mock 的有状态依赖
//! （scheduler/queue/gateway）设计的。

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use gateway_core::config::BusConfig;
use gateway_core::engine::model::AddressReadResult;
use gateway_core::north::template::TemplateEngine;

use crate::web::debug_bus::{classify_bus_error, BusErrorKind};

/// IEC104 按 IOA 直读的取数来源
///
/// 现场两种场景对应两条取数路径：总线**已建点位**（采集器实例已在跑）与总线
/// **未建点位**（没有采集器，只能自建连接）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Iec104ReadSource {
    /// 复用该总线上已存在的采集器实例（不新建第二条 TCP 连接）
    Collector,
    /// 自建连接直读（总线未建点位时的唯一路径）
    Standalone,
}

/// 直读失败：机器码 + 现场可读原因
pub(crate) struct AddressReadFailure {
    /// 调试面机器码（供前端分支）
    pub kind: BusErrorKind,
    /// 现场可读的失败原因（协议层原始错误文本）
    pub detail: String,
}

/// 复用已有采集器实例按 IOA 直读。
///
/// IEC 104 协议**没有**「读单个 IOA」的请求帧，唯一取数机制是总召唤
/// （C_IC_NA_1）一次返回全站快照，故这里的「直读」= 一次总召唤 → 从快照取目标 IOA。
///
/// 错误在门面内完成归类：handler 侧不感知 `south` 层的错误类型（分层规则）。
pub(crate) async fn iec104_read_via_collector(
    collector: &Arc<dyn Collector>,
    addresses: &[u32],
) -> Result<AddressReadResult, AddressReadFailure> {
    collector.read_addresses(addresses).await.map_err(|e| {
        let detail = e.to_string();
        AddressReadFailure {
            kind: classify_bus_error(e),
            detail,
        }
    })
}

/// 自建连接按 IOA 直读（总线**未建点位**场景）。
///
/// IEC 104 从站通常只接受一条主站连接，因此本路径只在「该总线没有采集器实例」
/// 时使用；读完即丢弃采集器（其 `Drop` 会中断 keepalive 并关闭 TCP 连接）。
///
/// 协议裁剪构建（未启用 `iec104` feature）下 core 不含该协议模块，此处如实返回
/// 「不支持」而不是让整个 gateway-api 编译失败。
#[cfg(feature = "iec104")]
pub(crate) async fn iec104_read_standalone(
    bus: &BusConfig,
    addresses: &[u32],
    timeout_ms: Option<u64>,
) -> Result<AddressReadResult, AddressReadFailure> {
    // 总召唤窗口与采集路径同源（bus.timeout_ms），允许现场按需放大以取全站快照
    let io_timeout_ms = timeout_ms.unwrap_or(bus.timeout_ms);
    let addr = bus
        .tcp_addr
        .clone()
        .unwrap_or_else(|| "localhost:2404".to_string());
    let collector = gateway_core::south::protocol::iec104::Iec104Collector::new(
        addr,
        bus.port_name.clone(),
        Duration::from_millis(io_timeout_ms),
        bus.asdu_addr_len.unwrap_or(2),
    );
    // 整个操作（含 TCP 建链）设总预算：建链 3s + 总召唤窗口
    let budget = Duration::from_millis(io_timeout_ms.saturating_add(3000));
    match tokio::time::timeout(budget, Collector::read_addresses(&collector, addresses)).await {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(e)) => {
            let detail = e.to_string();
            Err(AddressReadFailure {
                kind: classify_bus_error(e),
                detail,
            })
        }
        Err(_) => Err(AddressReadFailure {
            kind: BusErrorKind::Timeout,
            detail: format!("总召唤超时（预算 {} ms）", budget.as_millis()),
        }),
    }
}

#[cfg(not(feature = "iec104"))]
pub(crate) async fn iec104_read_standalone(
    _bus: &BusConfig,
    _addresses: &[u32],
    _timeout_ms: Option<u64>,
) -> Result<AddressReadResult, AddressReadFailure> {
    Err(AddressReadFailure {
        kind: BusErrorKind::UnsupportedProtocol,
        detail: "当前构建未启用 iec104 协议，无法按 IOA 直读".to_string(),
    })
}

/// 模板变量表（handler 构造渲染参数用）
pub(crate) use gateway_core::north::template::{ExtraValue, TemplateVars};
/// 协议能力位查询（注册表驱动的调试工具门控：从站扫描 / 寄存器扫描 / 参数探测）。
/// 与下方返回全部描述符的 [`protocol_capabilities`] 区分：本函数按协议名取能力位。
pub(crate) use gateway_core::south::protocol::registry::protocol_capabilities as protocol_capabilities_of;
/// 采集器契约（`Collector::diag` 等），供协议诊断 handler 调用动态实例
pub(crate) use gateway_core::south::protocol::Collector;
/// 协议白名单（来自 south 协议注册表），供设备/测点配置校验使用
pub(crate) use gateway_core::south::protocol::VALID_PROTOCOLS;

/// 队列健康判定（P0-1 的唯一口径）。
///
/// `web/api` 的分层规则不允许直接引用 `gateway_core::queue`（存储内核），
/// 但 `/api/status`、`/api/watchdog/services`、`/api/health/report`、`/health/ready`
/// 必须共用同一套阈值，否则同一队列长度会得出互斥结论。这里按分层规则做门面再导出：
/// 阈值与判定函数只此一份，handler 侧通过 `crate::web::services` 访问。
pub(crate) use gateway_core::queue::{
    capacity_pressure_rows, queue_health, QueueHealth, BACKLOG_WARN_ROWS, BACKPRESSURE_ROWS,
};

/// 构造 Modbus 读请求帧（FC01/02/03/04 通用格式）
///
/// 协议裁剪构建（`--no-default-features` 且未启用 `modbus`）下 core 的
/// `south::protocol::modbus` 会在编译期被剥离，此处退化为等价本地拼帧：
/// 帧格式由 Modbus 规范固定，CRC16 复用 core 的通用实现（不受 feature 影响），
/// 字节与 `modbus::build_read_request` 完全一致，使参数探测 / 从站扫描 /
/// 寄存器扫描在裁剪构建下仍可用，而不是让整个 gateway-api 编译失败。
#[cfg(feature = "modbus")]
pub(crate) fn modbus_read_request_frame(slave: u8, fc: u8, addr: u16, count: u16) -> Vec<u8> {
    gateway_core::south::protocol::modbus::build_read_request(slave, fc, addr, count)
}

#[cfg(not(feature = "modbus"))]
pub(crate) fn modbus_read_request_frame(slave: u8, fc: u8, addr: u16, count: u16) -> Vec<u8> {
    // `[slave][fc][addrH addrL][qtyH qtyL][CRClo CRChi]`
    let mut frame = Vec::with_capacity(8);
    frame.push(slave);
    frame.push(fc);
    frame.extend_from_slice(&addr.to_be_bytes());
    frame.extend_from_slice(&count.to_be_bytes());
    frame.extend_from_slice(&gateway_core::engine::codec::crc::crc16(&frame).to_le_bytes());
    frame
}

/// 直连型协议的单点探测后端（mc / fins 寄存器扫描）。
///
/// 这两个协议自建 TCP 连接、不经过总线 task，`DebugBusTrait::exchange` 的裸帧
/// 语义无法复用，故直接构造采集器调用其 `probe_word`（与采集路径同一套
/// 建帧/应答判定）。本枚举仍放在门面层，避免 `web/api` 直接引用
/// `gateway_core::south`（分层规则）。
pub(crate) enum WordProbe {
    #[cfg(feature = "mc")]
    Mc(gateway_core::south::protocol::mc::McCollector),
    #[cfg(feature = "fins")]
    Fins(gateway_core::south::protocol::fins::FinsCollector),
    /// 当前构建未启用该协议 feature（注册表也不会暴露该协议，正常不可达）
    Unsupported,
}

impl WordProbe {
    /// 按总线配置选择探测后端；`timeout_ms` 为单地址读超时（扫描参数）。
    pub(crate) fn new(bus: &BusConfig, timeout_ms: u64) -> Self {
        // mc/fins 均未启用时，唯一使用 timeout 的分支会被 cfg 剔除，
        // 此时该局部变量在 `-D warnings` 下会触发 unused variable。
        #[cfg_attr(not(any(feature = "mc", feature = "fins")), allow(unused_variables))]
        let timeout = Duration::from_millis(timeout_ms);
        match bus.protocol.as_str() {
            #[cfg(feature = "mc")]
            // 默认端口与 registry 工厂保持一致，避免调试面与采集面连到不同端点
            "mc" => Self::Mc(gateway_core::south::protocol::mc::McCollector::new(
                bus.tcp_addr
                    .clone()
                    .unwrap_or_else(|| "localhost:6000".into()),
                bus.port_name.clone(),
                timeout,
                bus.effective_variant(),
            )),
            #[cfg(feature = "fins")]
            "fins" => Self::Fins(gateway_core::south::protocol::fins::FinsCollector::new(
                bus.tcp_addr
                    .clone()
                    .unwrap_or_else(|| "localhost:9600".into()),
                bus.port_name.clone(),
                timeout,
                bus.effective_variant(),
            )),
            _ => Self::Unsupported,
        }
    }

    /// 探测一个字；`Some(Ok((结束码, 值)))` 表示拿到应答（值 None=结束码非 0）。
    /// `Some(Err(说明))` 表示链路/帧级失败；`None` 表示该构建不支持此协议。
    // 同 `new`：mc/fins 均未启用时三个入参只服务于被 cfg 剔除的分支。
    #[cfg_attr(not(any(feature = "mc", feature = "fins")), allow(unused_variables))]
    pub(crate) async fn probe(
        &self,
        station: i32,
        area: &str,
        addr: i32,
    ) -> Option<Result<(u16, Option<i32>), String>> {
        match self {
            #[cfg(feature = "mc")]
            Self::Mc(c) => Some(
                c.probe_word(station as u8, area, addr as u32)
                    .await
                    .map_err(|e| e.to_string()),
            ),
            #[cfg(feature = "fins")]
            Self::Fins(c) => Some(
                c.probe_word(station as u8, area, addr as u32)
                    .await
                    .map_err(|e| e.to_string()),
            ),
            Self::Unsupported => None,
        }
    }
}

/// 校验模板能否编译，失败返回错误消息
pub(crate) fn validate_template(template: &str) -> Result<(), String> {
    TemplateEngine::new(template)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// 渲染模板，失败返回错误消息
pub(crate) fn render_template(template: &str, vars: &TemplateVars) -> Result<String, String> {
    let engine = TemplateEngine::new(template).map_err(|e| e.to_string())?;
    Ok(engine.render(vars))
}

/// 安装已启用的数据质量规则到处理管道运行时（range / rate / nan 的真实执行入口）。
///
/// `web/api` 分层规则不允许直接引用 `gateway_core::pipeline`，故由本门面经
/// `QualityRuleInstaller` 端口承接（DD-14：运行时实例由装配点创建，pipeline 与
/// Web 写接口共享同一个 `Arc`，不再有进程级全局 static）。
///
/// DD-41：返回真实安装结果。旧实现把读取/安装失败吞成一条 error 日志，
/// 写接口照样返回 200——现场看到「保存成功」，实际规则根本没生效。
/// 现在调用方拿到 Err 后返回 5xx，并明确告知「已保存但未生效」。
pub(crate) fn install_quality_rules(
    state: &crate::web::types::PlatformRefs,
) -> Result<usize, String> {
    state
        .quality_rule_installer
        .install_from_store(&state.quality_rule_store)
}

/// 协议描述符（已序列化为 API 响应形状），供 GET /api/protocols 使用。
/// 前端协议下拉/标签/默认超时/地址提示全部由此驱动，后端注册表是唯一来源。
/// 字段保持向后兼容：`name` / `capabilities` 不变，新增 `label` / `transport` /
/// `default_timeout_ms` / `address_hint` / `endpoint_hint` / `variants` / `tag_color`。
pub(crate) fn protocol_capabilities() -> Vec<Value> {
    gateway_core::south::protocol::registry::all_protocol_descriptors()
        .into_iter()
        .map(|d| {
            serde_json::json!({
                "name": d.name,
                "label": d.label,
                "transport": d.transport,
                "default_timeout_ms": d.default_timeout_ms,
                "address_hint": d.address_hint,
                "endpoint_hint": d.endpoint_hint,
                "variants": d
                    .variants
                    .iter()
                    .map(|(value, label)| serde_json::json!({ "value": value, "label": label }))
                    .collect::<Vec<_>>(),
                "tag_color": d.tag_color,
                "capabilities": d.capabilities,
                // 前端据此决定点位表单是否露出「数据类型 / 字节序」，
                // 与后端 uses_numeric_decode 同源，前端不再硬编码协议清单
                "numeric_decode": d.numeric_decode,
            })
        })
        .collect()
}

/// DD-11：「调度优化」页的单个合并读取组（只读展示）。
// 裁剪构建（未启用 modbus）下 `merge_plan` 恒返回空 Vec，本结构不会被构造，
// 字段也不会被读取——显式放行 dead_code，避免 `-D warnings` 的裁剪构建失败。
#[cfg_attr(not(feature = "modbus"), allow(dead_code))]
pub(crate) struct MergeGroupDto {
    pub slave_id: u8,
    pub function_code: u8,
    pub start_addr: u16,
    pub end_addr: u16,
    pub point_count: u16,
}

/// DD-11：用**采集路径同一实现**计算合并计划，供只读展示。
///
/// 旧前端自己按「地址差 ≤ 5」估算，忽略从站号 / 功能码 / 寄存器宽度 /
/// 运行时自适应 gap，显示出的优化率是假的。这里直接复用 `merge_batches`，
/// `gap` 由 `SchedulerTrait::merge_gap` 从运行时自适应状态读取。
#[cfg(feature = "modbus")]
pub(crate) fn merge_plan(
    points: &[&gateway_core::config::PointConfig],
    gap: u16,
) -> Vec<MergeGroupDto> {
    gateway_core::south::protocol::modbus::merge_plan(points, gap)
        .into_iter()
        .map(|g| MergeGroupDto {
            slave_id: g.slave_id,
            function_code: g.function_code,
            start_addr: g.start_addr,
            end_addr: g.end_addr,
            point_count: g.point_count,
        })
        .collect()
}

/// 协议裁剪构建（未启用 `modbus`）下的退化实现：core 的
/// `south::protocol::modbus` 在编译期被剥离，返回空计划而不是让整个
/// gateway-api 编译失败（同 `modbus_read_request_frame` 的处理口径）。
#[cfg(not(feature = "modbus"))]
pub(crate) fn merge_plan(
    _points: &[&gateway_core::config::PointConfig],
    _gap: u16,
) -> Vec<MergeGroupDto> {
    Vec::new()
}
