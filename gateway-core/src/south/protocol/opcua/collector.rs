//! `OpcUaCollector` 的采集实现：单点 / 批量读取、建链断开与诊断。
//!
//! 从 `mod.rs` 拆出（C24 行数预算），行为不变。

use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::config::PointConfig;
use crate::engine::model::DataPoint;
use crate::south::protocol::{
    convert_value, Collector, CollectorError, CollectorResult, ResultSlots, CONNECT_TIMEOUT,
};
use opcua::types::{
    AttributeId, EndpointDescription, NodeId, NumericRange, QualifiedName, ReadValueId,
    TimestampsToReturn,
};

use super::auth::{
    build_identity_token, security_mode_of, security_policy_of, user_token_policy_of,
};
use super::frames::{extract_value, parse_node_id};
use super::lifecycle::keepalive_read_value_id;
use super::quality::{fill_batch_results, quality_from_status, rejected_status};
use super::{OpcUaCollector, KEEPALIVE_RESPONSE_TIMEOUT, SESSION_TIMEOUT_MS};

impl OpcUaCollector {
    /// 缺陷 #7：与 read_batch 同批量语义，逐点结果即写共享槽（锁不跨 await），组超时 drop 不丢已完成结果。
    pub(crate) async fn read_batch_points_with_slots(
        &self,
        points: &[PointConfig],
        slots: ResultSlots,
    ) -> Vec<CollectorResult<DataPoint>> {
        self.read_batch_points_with_slots_inner(points, slots, true)
            .await
    }

    /// `consume_slots=true` 供 `read_batch` 直接收集返回值；`false` 供 `read_batch_with_slots`
    /// 保留共享槽中的逐点结果（调度层在组超时后仍从槽取回已完成点位）。
    async fn read_batch_points_with_slots_inner(
        &self,
        points: &[PointConfig],
        slots: ResultSlots,
        consume_slots: bool,
    ) -> Vec<CollectorResult<DataPoint>> {
        if points.is_empty() {
            return Vec::new();
        }
        let s = slots.clone();
        let set = move |i: usize, r: CollectorResult<DataPoint>| {
            s.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(r);
        };

        // C-11: 惰性建链（同 read 入口说明）。建链失败时逐点回填同因错误。
        if !self.is_connected() {
            if let Err(e) = self.connect().await {
                let msg = e.to_string();
                for i in 0..points.len() {
                    set(i, Err(CollectorError::IoError(msg.clone())));
                }
                return take_or_keep_slots(&slots, consume_slots);
            }
        }

        let session_guard = self.session.lock().await;
        let session = match session_guard.as_ref() {
            Some(s) => s,
            None => {
                // C-11: 整批失败计数 +1（而不是 N 次）
                self.record_read_failure().await;
                for i in 0..points.len() {
                    set(
                        i,
                        Err(CollectorError::IoError(
                            "OPC UA session not connected".into(),
                        )),
                    );
                }
                return take_or_keep_slots(&slots, consume_slots);
            }
        };

        let mut read_value_ids = Vec::with_capacity(points.len());
        let mut parse_ok = vec![true; points.len()];
        let mut parse_errors: Vec<String> = Vec::with_capacity(points.len());
        for (i, p) in points.iter().enumerate() {
            match parse_node_id(&p.address) {
                Ok(nid) => {
                    read_value_ids.push(ReadValueId {
                        node_id: nid,
                        attribute_id: AttributeId::Value as u32,
                        index_range: NumericRange::default(),
                        data_encoding: QualifiedName::null(),
                    });
                }
                Err(e) => {
                    parse_ok[i] = false;
                    parse_errors.push(e.to_string());
                    read_value_ids.push(ReadValueId {
                        node_id: NodeId::null(),
                        attribute_id: AttributeId::Value as u32,
                        index_range: NumericRange::default(),
                        data_encoding: QualifiedName::null(),
                    });
                }
            }
        }

        let data_values = match session
            .read(&read_value_ids, TimestampsToReturn::Both, 0.0)
            .await
        {
            Ok(v) => v,
            Err(e) => {
                let msg = format!("OPC UA batch read failed: {}", e);
                // C-11: 整批失败一次计数
                self.record_read_failure().await;
                for i in 0..points.len() {
                    set(i, Err(CollectorError::IoError(msg.clone())));
                }
                return take_or_keep_slots(&slots, consume_slots);
            }
        };

        // C-11: 整批 read 成功（server 端响应了）→ 清零失败计数
        self.record_read_ok();

        let now = chrono::Utc::now().timestamp_millis();
        fill_batch_results(points, &parse_ok, &parse_errors, &data_values, now, set);

        take_or_keep_slots(&slots, consume_slots)
    }
}

/// `consume_slots=true` 时取回逐点结果供 `read_batch` 返回；`false` 时保留共享槽。
fn take_or_keep_slots(slots: &ResultSlots, consume_slots: bool) -> Vec<CollectorResult<DataPoint>> {
    if !consume_slots {
        return Vec::new();
    }
    let mut guard = slots.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .iter_mut()
        .map(|r| r.take().unwrap_or(Err(CollectorError::NoReply)))
        .collect()
}

impl Collector for OpcUaCollector {
    fn name(&self) -> &'static str {
        "opcua"
    }

    fn bus_name(&self) -> &str {
        &self.bus_name
    }

    fn connect<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CollectorResult<()>> + Send + 'a>> {
        Box::pin(async move {
            let mut session_guard = self.session.lock().await;
            if session_guard.is_some() {
                return Ok(());
            }
            // 新建会话即清空写类型缓存：teardown_session/断链重连后服务端节点类型
            // 可能已变化，旧缓存不得跨连接复用。
            self.write_types.lock().await.clear();

            let auth = self.auth.as_ref();
            let mut builder = opcua::client::ClientBuilder::new()
                .application_name("Gateway OPC UA Client")
                .application_uri("urn:gateway:opcua-client")
                .session_retry_limit(3)
                .session_timeout(SESSION_TIMEOUT_MS);
            // P0-3: 证书与信任策略。缺省配置保持历史行为（自动信任 + 示例密钥对），
            // 避免存量匿名连接因缺证书直接断链。
            match auth {
                Some(cfg) => {
                    builder = builder
                        .trust_server_certs(cfg.trust_server_certs)
                        .create_sample_keypair(true);
                    if let (Some(cert), Some(key)) = (&cfg.client_cert_path, &cfg.client_key_path) {
                        let (cert, key) = (cert.trim(), key.trim());
                        if !cert.is_empty() && !key.is_empty() {
                            builder = builder
                                .certificate_path(cert.to_string())
                                .private_key_path(key.to_string());
                        }
                    }
                }
                None => {
                    builder = builder.trust_server_certs(true).create_sample_keypair(true);
                }
            }
            let mut client = builder.client().map_err(|e: Vec<String>| {
                CollectorError::IoError(format!("OPC UA client build failed: {}", e.join(", ")))
            })?;

            let endpoint: EndpointDescription = (
                self.endpoint.as_str(),
                security_policy_of(auth).to_str(),
                security_mode_of(auth),
                user_token_policy_of(auth),
            )
                .into();

            let identity_token = build_identity_token(auth)?;

            // 建链 + 会话确认总预算：TCP 黑洞/服务端不回时，避免持有 session 锁
            // 无限等待而阻塞同会话所有读/写/keepalive（与直连协议 CONNECT_TIMEOUT 同口径）。
            let deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
            let connect_timeout_err = || {
                CollectorError::IoError(format!(
                    "OPC UA connect timed out after {:?}",
                    CONNECT_TIMEOUT
                ))
            };
            let (session, event_loop) = tokio::time::timeout_at(
                deadline,
                client.connect_to_matching_endpoint(endpoint, identity_token),
            )
            .await
            .map_err(|_| connect_timeout_err())?
            .map_err(|e| CollectorError::IoError(format!("OPC UA connect failed: {}", e)))?;

            let handle = event_loop.spawn();

            let connected =
                match tokio::time::timeout_at(deadline, session.wait_for_connection()).await {
                    Ok(connected) => connected,
                    Err(_) => {
                        handle.abort();
                        return Err(connect_timeout_err());
                    }
                };
            if !connected {
                handle.abort();
                return Err(CollectorError::IoError(
                    "OPC UA session connection failed".into(),
                ));
            }

            *self.event_loop_handle.lock().await = Some(handle);
            self.connected.store(true, Ordering::Relaxed);
            // C-11: 重置失败计数（新连接）
            self.consecutive_read_failures.store(0, Ordering::Relaxed);
            *session_guard = Some(session);
            drop(session_guard); // C-14: 先释放 session 锁再 spawn supervisor

            // C-14: 连接成功后启动 keepalive supervisor（会话保活）
            self.spawn_keepalive_supervisor();

            Ok(())
        })
    }

    fn disconnect<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            // C-14: 先停 keepalive supervisor（让 supervisor 退出循环），再拆 session
            if let Ok(mut h) = self.keepalive_handle.try_lock() {
                if let Some(handle) = h.take() {
                    handle.abort();
                }
            }
            // 断链后节点类型缓存可能已过期（服务端配置变更），下次写重新推断
            self.write_types.lock().await.clear();
            let mut session_guard = self.session.lock().await;
            if let Some(session) = session_guard.take() {
                let _ = session.disconnect().await;
            }
            let mut handle_guard = self.event_loop_handle.lock().await;
            if let Some(h) = handle_guard.take() {
                h.abort();
            }
            self.connected.store(false, Ordering::Relaxed);
        })
    }

    fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    fn diag_supported(&self) -> bool {
        true
    }

    /// B3：建链 + 一次真实交互（读标准节点 ServerStatus）。
    ///
    /// 诊断返回文本而不是错误：现场需要看到「连上了但 ServerStatus 非 Good」与
    /// 「根本没连上」的区别；无数据如实报，不伪造成功。
    fn diag<'a>(
        &'a self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = String> + Send + 'a>> {
        Box::pin(async move {
            if let Err(e) = self.connect().await {
                return format!("OPC UA 端点 {} 建链失败：{e}", self.endpoint);
            }
            let guard = self.session.lock().await;
            let Some(session) = guard.as_ref() else {
                return format!(
                    "OPC UA 端点 {} 建链后 session 为空（未建立会话）",
                    self.endpoint
                );
            };
            let probe = tokio::time::timeout(
                KEEPALIVE_RESPONSE_TIMEOUT,
                session.read(
                    &[keepalive_read_value_id()],
                    TimestampsToReturn::Neither,
                    0.0,
                ),
            )
            .await;
            match probe {
                Err(_) => format!(
                    "OPC UA 端点 {} 建链成功，但 ServerStatus 读取超时（>{:?}）",
                    self.endpoint, KEEPALIVE_RESPONSE_TIMEOUT
                ),
                Ok(Err(e)) => format!(
                    "OPC UA 端点 {} 建链成功，但 ServerStatus 读取失败：{e}",
                    self.endpoint
                ),
                Ok(Ok(values)) => match values.first().and_then(|dv| dv.status) {
                    Some(code) if code.is_good() => format!(
                        "OPC UA 端点 {} 建链成功，ServerStatus 读取正常（StatusCode=Good）",
                        self.endpoint
                    ),
                    Some(code) => format!(
                        "OPC UA 端点 {} 建链成功，但 ServerStatus 返回 StatusCode={code}（非 Good）",
                        self.endpoint
                    ),
                    None => format!(
                        "OPC UA 端点 {} 建链成功，但 ServerStatus 无状态码（空响应）",
                        self.endpoint
                    ),
                },
            }
        })
    }

    /// 写入单个点位：类型与当前节点值对齐后经 OPC UA Write 服务下发。
    fn write<'a>(
        &'a self,
        point: &'a PointConfig,
        value: f64,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CollectorResult<()>> + Send + 'a>> {
        Box::pin(self.write_point(point, value))
    }

    fn read<'a>(
        &'a self,
        point: &'a PointConfig,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CollectorResult<DataPoint>> + Send + 'a>>
    {
        Box::pin(async move {
            // C-11: 生产路径不调 `Collector::connect`（同 mc 模块背景），
            // read 入口惰性建链：既是首连入口，也是判定断连后的重建入口
            if !self.is_connected() {
                self.connect().await?;
            }

            let session_guard = self.session.lock().await;
            let session = match session_guard.as_ref() {
                Some(s) => s,
                None => {
                    // C-11: 记录失败 + 标记断连（让外层重连）
                    self.record_read_failure().await;
                    return Err(CollectorError::IoError(
                        "OPC UA session not connected".into(),
                    ));
                }
            };

            let node_id = parse_node_id(&point.address)?;
            let read_value_id = ReadValueId {
                node_id: node_id.clone(),
                attribute_id: AttributeId::Value as u32,
                index_range: NumericRange::default(),
                data_encoding: QualifiedName::null(),
            };

            // C-11: 失败计入；session 已经 take 时直接返回错误（不调 read）
            let read_result = session
                .read(&[read_value_id], TimestampsToReturn::Both, 0.0)
                .await;
            let results = match read_result {
                Ok(v) => v,
                Err(e) => {
                    self.record_read_failure().await;
                    return Err(CollectorError::IoError(format!(
                        "OPC UA read failed: {}",
                        e
                    )));
                }
            };

            if results.is_empty() {
                self.record_read_failure().await;
                return Err(CollectorError::InvalidFrame(
                    "OPC UA read returned no results".into(),
                ));
            }

            // C-11 / UA-E2: server 已返回 Read 响应 → 链路健康，先清零链路失败计数。
            // 单点取不到值 / StatusCode 为 Bad 属于点位问题：只降级该点质量，
            // **不得**计入拆会话阈值（否则一个权限不足的点位会把整台设备踢下线）。
            self.record_read_ok();

            let dv = &results[0];
            let raw_value = match extract_value(dv) {
                Ok(v) => v,
                // 取不到值只影响本点位，不计链路失败；Bad 状态且无值是服务端
                // 明确拒绝（DeviceRejected），其余按解码/类型错误上送。
                Err(e) => return Err(rejected_status(dv).unwrap_or(e)),
            };
            // 与其它协议一致：scale/offset/formula 与 CT/PT 变比统一在 common 层换算。
            let value = convert_value(point, raw_value);

            let (quality, quality_reason) = quality_from_status(dv.status.as_ref());

            let source_ts = dv
                .source_timestamp
                .as_ref()
                .map(|t| t.as_chrono().timestamp_millis())
                .unwrap_or(0);

            Ok(DataPoint {
                point_id: point.id.clone(),
                device_id: point.device_id.clone().unwrap_or_default(),
                value,
                raw_value,
                raw_type: "opcua".into(),
                quality,
                quality_reason,
                timestamp: chrono::Utc::now().timestamp_millis(),
                source_ts,
                stale_count: 0,
                value_text: None,
            })
        })
    }

    /// 批量读取：一次 OPC UA Read 请求读取所有节点，避免 N 次网络往返
    fn read_batch<'a>(
        &'a self,
        points: &'a [PointConfig],
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Vec<CollectorResult<DataPoint>>> + Send + 'a>,
    > {
        Box::pin(async move {
            let slots: ResultSlots = Arc::new(std::sync::Mutex::new(
                (0..points.len()).map(|_| None).collect(),
            ));
            self.read_batch_points_with_slots(points, slots).await
        })
    }

    /// 缺陷 #7：沿用 read_batch 批量语义，逐点结果即写共享槽，组超时 drop 不丢。
    fn read_batch_with_slots<'a>(
        &'a self,
        points: &'a [PointConfig],
        slots: ResultSlots,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let _ = self
                .read_batch_points_with_slots_inner(points, slots, false)
                .await;
        })
    }
}
