//! MqttClient 连接初始化与生命周期（从 client.rs 拆出）
//!
//! 包含：构造函数 new、启动后台 task、停止。
//! 事件循环主体见 `event_loop::run_event_loop`。

use super::*;
use crate::engine::error::GatewayError;
use crate::north::mqtt::event_loop::{run_event_loop, EventLoopInputs};
use crate::north::mqtt::outbox::OutboxStore;

/// 按 broker scheme 构造传输层配置（TCP / WS / TLS / WSS），3.1.1 与 5.0 共用。
///
/// TLS 与 WSS 共用同一套证书材料：自定义 CA + 系统 CA 合并，有客户端证书即启用 mTLS。
/// 旧实现 `Wss` 直接走 `wss_with_default_config()`，导致 wss:// 下配置的 `ca_cert_path`
/// 与客户端证书被静默忽略——私有 CA 场景连不上，且日志看起来「配置已生效」，属于
/// 配置撒谎。现改为显式构造 `TlsConfiguration::Simple` 后交给 `wss_with_config`。
fn build_transport(config: &MqttConfig, scheme: BrokerScheme) -> GatewayResult<Option<Transport>> {
    match scheme {
        BrokerScheme::Tls | BrokerScheme::Wss => {
            let custom_ca = config.tls.as_ref().and_then(|t| t.ca_cert_path.as_deref());
            let mtls_pair = match config.tls.as_ref() {
                Some(t) => match (t.client_cert_path.as_deref(), t.client_key_path.as_deref()) {
                    (Some(cert), Some(key))
                        if !cert.trim().is_empty() && !key.trim().is_empty() =>
                    {
                        Some(load_mtls_pair(cert.trim(), key.trim())?)
                    }
                    _ => None,
                },
                None => None,
            };
            let has_client_cert = mtls_pair.is_some();
            // 什么都没配时保留原生默认信任库，避免把系统根证书重编码成 PEM
            // 反而引入兼容性风险（wss 的既有行为也维持不变）。
            if matches!(scheme, BrokerScheme::Wss) && custom_ca.is_none() && !has_client_cert {
                tracing::info!("mqtt: wss enabled with system CA only (no custom CA configured)");
                return Ok(Some(Transport::wss_with_default_config()));
            }
            use rumqttc::TlsConfiguration;
            let mut ca_pem = load_custom_ca_pem(custom_ca);
            ca_pem.extend_from_slice(&load_native_ca_pem());
            let client_auth = mtls_pair.as_ref().map(|(cert_pem, key_pem)| {
                (cert_pem.as_bytes().to_vec(), key_pem.as_bytes().to_vec())
            });
            let tls_config = TlsConfiguration::Simple {
                ca: ca_pem,
                alpn: None,
                client_auth,
            };
            let kind = if matches!(scheme, BrokerScheme::Wss) {
                "wss"
            } else {
                "tls"
            };
            tracing::info!(
                "mqtt: {} enabled (client_cert={}, custom_ca={:?}, system CA merged)",
                kind,
                has_client_cert,
                custom_ca
            );
            Ok(Some(if matches!(scheme, BrokerScheme::Wss) {
                Transport::wss_with_config(tls_config)
            } else {
                Transport::Tls(tls_config)
            }))
        }
        BrokerScheme::Ws => Ok(Some(Transport::ws())),
        BrokerScheme::Tcp => Ok(None),
    }
}

/// 读取 MQTT 双向认证证书/私钥（PEM 文本），缺文件或内容非法直接报错，避免静默降级为单向。
fn load_mtls_pair(cert_path: &str, key_path: &str) -> GatewayResult<(String, String)> {
    let cert_pem = std::fs::read_to_string(cert_path).map_err(|e| {
        GatewayError::Config(format!("读取 MQTT 客户端证书失败 ({cert_path}): {e}"))
    })?;
    let key_pem = std::fs::read_to_string(key_path)
        .map_err(|e| GatewayError::Config(format!("读取 MQTT 客户端私钥失败 ({key_path}): {e}")))?;
    if !cert_pem.contains("BEGIN CERTIFICATE") {
        return Err(GatewayError::Config(format!(
            "MQTT 客户端证书不是有效 PEM ({cert_path})"
        )));
    }
    if !key_pem.contains("PRIVATE KEY") {
        return Err(GatewayError::Config(format!(
            "MQTT 客户端私钥不是有效 PEM ({key_path})"
        )));
    }
    Ok((cert_pem, key_pem))
}

impl MqttClient {
    /// 创建 MQTT 客户端
    pub fn new(
        config: MqttConfig,
        queue: Arc<DataQueue>,
        outbox_path: Option<&str>,
        _client_cert: Option<CertPair>,
        metrics: Arc<crate::engine::metrics::Metrics>,
    ) -> GatewayResult<Self> {
        // client_id 必须全局唯一：hostname + pid + 时间戳（毫秒）
        let pid = std::process::id();
        let hostname = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .unwrap_or_else(|_| "unknown".to_string());
        let auto_client_id = format!(
            "gateway_{}_{}_{}",
            hostname,
            pid,
            chrono::Utc::now().timestamp_millis()
        );
        let client_id = config
            .client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(auto_client_id);

        let (host, port, scheme) = parse_broker(&config.broker)?;
        let transport = build_transport(&config, scheme)?;

        // B11: keep_alive 范围校验。MqttConfig 的 keep_alive 是 Option<u64>，
        // 缺失/为 0/超过 1 小时 / 小于 5 秒 都不合理（broker 频繁断线 / 长时间无心跳假在线）。
        // 这里在使用点 clamp 到合法范围 [5, 3600]，避免修改 schema 触发迁移。
        let keep_alive = match config.keep_alive {
            Some(v) if (5..=3600).contains(&v) => v,
            Some(v) => {
                tracing::warn!(
                    "mqtt keep_alive={} out of range [5, 3600], fallback to 30s",
                    v
                );
                30
            }
            None => 30,
        };

        // 静默点判活 Step 1：注册连接级 Last Will。网关掉电/断网/崩溃时由 broker
        // 代发 retain 的 offline，云端无需依赖网关存活即可判离线；ConnAck 成功后
        // 由事件循环发布 retain 的 online 覆盖它。优雅停机不发 DISCONNECT，
        // socket 关闭同样会被 broker 视为异常断开并代发 offline。
        // topic 由上报 topic 派生（`<topic>/status`），不新增配置字段。
        let status = crate::north::mqtt::status::status_topic_for(&config);
        let will_payload = crate::north::mqtt::status::will_payload_for(&config);

        // #5: MQTT broker 鉴权（用户名/密码）。配置中可密文落盘，启动前已由
        // decrypt_config_secrets 解密为明文。两者都给定时才设置凭据。
        let credentials = match (&config.username, &config.password) {
            (Some(u), Some(p)) if !u.is_empty() => Some((u.clone(), p.clone())),
            _ => None,
        };

        let (client, eventloop) = if config.is_mqtt_v5() {
            // MQTT 5.0：独立 rumqttc::v5 连接；clean_session 语义对应 Clean Start。
            let mut options = rumqttc::v5::MqttOptions::new(client_id, host, port);
            if let Some(t) = transport {
                options.set_transport(t);
            }
            options.set_keep_alive(Duration::from_secs(keep_alive));
            options.set_clean_start(config.clean_session);
            // MQTT 5.0 会话过期时间：Clean Start=false 时 broker 保留会话的时长；
            // 不设置时 v5 默认 0（断线即清除），与 3.1.1 Clean Session=false 语义不一致。
            if let Some(secs) = config
                .session_expiry_secs
                .and_then(|v| u32::try_from(v).ok())
            {
                options.set_session_expiry_interval(Some(secs));
                tracing::info!("mqtt v5 session expiry interval set: {}s", secs);
            }
            options.set_max_packet_size(Some(256 * 1024));
            if let Some((u, p)) = credentials {
                options.set_credentials(u, p);
            }
            options.set_last_will(rumqttc::v5::mqttbytes::v5::LastWill::new(
                status.clone(),
                will_payload,
                rumqttc::v5::mqttbytes::QoS::AtLeastOnce,
                true,
                None,
            ));
            let (c, el) = rumqttc::v5::AsyncClient::new(options, 50);
            (ClientHandle::V5(c), EventLoopHandle::V5(Box::new(el)))
        } else {
            let mut options = MqttOptions::new(client_id, host, port);
            if let Some(t) = transport {
                options.set_transport(t);
            }
            options.set_keep_alive(Duration::from_secs(keep_alive));
            options.set_clean_session(config.clean_session);
            options.set_max_packet_size(256 * 1024, 256 * 1024);
            if let Some((u, p)) = credentials {
                options.set_credentials(u, p);
            }
            options.set_last_will(LastWill::new(
                status.clone(),
                will_payload,
                QoS::AtLeastOnce,
                true,
            ));
            let (c, el) = rumqttc::AsyncClient::new(options, 50);
            (ClientHandle::V311(c), EventLoopHandle::V311(Box::new(el)))
        };
        tracing::info!(
            "mqtt last will registered: topic={} state=offline retain=true protocol={}",
            status,
            if config.is_mqtt_v5() { "5.0" } else { "3.1.1" }
        );

        let shutdown = Arc::new(Notify::new());
        // r48-MQTT1：关停标志（与 shutdown Notify 配合，消除 notify_waiters 的
        // 丢失唤醒竞态，见 mod.rs::wait_shutdown）。
        let stopping = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // P1-4：pending_ack 元素为 PendingAckSlot（ack_id + data_id + sender），
        // 超时/失败路径按 ack_id 定位移除，杜绝盲 pop_front 误删其它批次槽位。
        let pending_ack: PendingAckQueue = Arc::new(parking_lot::Mutex::new(VecDeque::new()));
        let orphan_acks = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let ack_id_gen = Arc::new(std::sync::atomic::AtomicU64::new(0));
        // Bug 54: connected 用于在事件循环中维护连接状态
        let connected = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // 最近一次连接失败/断开原因（与事件循环共享）
        let last_conn_error: Arc<parking_lot::RwLock<Option<String>>> =
            Arc::new(parking_lot::RwLock::new(None));

        // outbox 必须在事件循环前创建，以便 ConnAck 时触发 replay。
        // 断点续传开关/缓存位置/上限/写满策略由目标配置决定：
        // 关闭 -> 不建 outbox；内存 -> :memory:；文件 -> 默认持久化路径。
        let resolved_outbox_path = outbox_path.and_then(|p| config.outbox_path(p));
        let outbox = match resolved_outbox_path {
            Some(p) => match OutboxStore::open_with_policy(
                std::path::Path::new(&p),
                config.outbox_max_pending.min(i64::MAX as u64) as i64,
                config.outbox_reject_new(),
            ) {
                Ok(store) => {
                    // Bug-N1 (fix)：sqlite open 失败时 OutboxStore 内部已降级到
                    // 内存模式（进程内可用、重启丢失）。此处必须递增降级计数，
                    // 否则 MQTT 通道会「静默降级」——数据丢了监控上却一切正常。
                    if store.is_degraded() {
                        metrics
                            .queue_persist
                            .outbox_degraded
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        tracing::warn!(
                            "mqtt outbox 持久化模式 open 失败，已降级到内存模式 — 重启后未送达数据将丢失（gateway_outbox_degraded_total +1）"
                        );
                    }
                    Some(Arc::new(AsyncMutex::new(store)))
                }
                Err(e) => {
                    tracing::warn!("outbox init failed, continuing without outbox: {}", e);
                    None
                }
            },
            None => None,
        };
        let replay_in_progress = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let publish_semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PUBLISH));
        let circuit_failures = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let circuit_open = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let circuit_opened_at = Arc::new(std::sync::atomic::AtomicU64::new(0));

        // 反向控制：指令处理器 + 事件循环→worker 有界通道（默认关闭时 channel 不启用）
        let command = Arc::new(CommandProcessor::new(config.clone(), metrics.clone()));
        let (command_tx, command_rx) = mpsc::channel::<Vec<u8>>(COMMAND_CHANNEL_CAPACITY);
        let command_tx = config.command.enabled.then_some(command_tx);
        let command_subscribed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let command_subscribe_error: Arc<parking_lot::RwLock<Option<String>>> =
            Arc::new(parking_lot::RwLock::new(None));

        // 启动事件循环（实现见 event_loop::run_event_loop）
        let eventloop_handle = crate::engine::supervision::spawn_catch_unwind(
            "mqtt_eventloop",
            run_event_loop(EventLoopInputs {
                eventloop,
                shutdown: shutdown.clone(),
                stopping: stopping.clone(),
                pending_ack: pending_ack.clone(),
                connected: connected.clone(),
                last_conn_error: last_conn_error.clone(),
                outbox: outbox.clone(),
                replay_in_progress: replay_in_progress.clone(),
                orphan_acks: orphan_acks.clone(),
                ack_id_gen: ack_id_gen.clone(),
                publish_semaphore: publish_semaphore.clone(),
                queue: queue.clone(),
                config: config.clone(),
                client: client.clone(),
                metrics: metrics.clone(),
                circuit_failures: circuit_failures.clone(),
                circuit_open: circuit_open.clone(),
                circuit_opened_at: circuit_opened_at.clone(),
                command_tx,
                command_subscribed: command_subscribed.clone(),
                command_subscribe_error: command_subscribe_error.clone(),
            }),
        );

        let payload_meta = crate::north::payload::PayloadMeta::new(
            config.gateway_id.clone(),
            config.opt_fields.clone(),
        );
        Ok(Self {
            client,
            queue,
            config,
            shutdown,
            stopping,
            pending_ack,
            orphan_acks,
            ack_id_gen,
            eventloop_handle: parking_lot::Mutex::new(Some(eventloop_handle)),
            publish_handle: parking_lot::Mutex::new(None),
            // Bug 54: connected 字段包装为 Arc，让事件循环和外部共享同一 AtomicBool
            connected,
            last_conn_error,
            rate_tokens: std::sync::atomic::AtomicU64::new(0),
            rate_last_refill: std::sync::atomic::AtomicU64::new(0),
            outbox,
            circuit_failures,
            circuit_open,
            circuit_opened_at,
            publish_semaphore,
            outbox_cmd_tx: arc_swap::ArcSwapOption::new(None),
            outbox_writer_handle: parking_lot::Mutex::new(None),
            payload_meta: parking_lot::RwLock::new(payload_meta),
            // seq 从 1 开始递增
            payload_seq: std::sync::atomic::AtomicU64::new(1),
            alarm_notify: Arc::new(Notify::new()),
            metrics,
            command,
            command_rx: parking_lot::Mutex::new(Some(command_rx)),
            command_handle: parking_lot::Mutex::new(None),
            command_subscribed,
            command_subscribe_error,
        })
    }

    /// 注入北向报文元数据快照（网关标识 / 可选字段开关 / 名称与单位）。
    pub fn set_payload_meta(&self, meta: crate::north::payload::PayloadMeta) {
        *self.payload_meta.write() = meta;
    }

    /// 当前生效网关标识（供报警发布按通道写入报文头）。
    pub(crate) fn effective_gateway_id(&self) -> String {
        self.payload_meta.read().effective_gw_id().to_string()
    }

    /// 仅刷新测点名与单位（模板展开点位变更等场景，保留当前报文格式开关）。
    pub fn refresh_payload_points(&self, expanded_points: &[crate::config::PointConfig]) {
        self.payload_meta.write().refresh_points(expanded_points);
    }

    /// 启动上传循环
    pub fn start(self: &Arc<Self>) {
        let client = self.clone();
        let handle = crate::engine::supervision::spawn_supervised("mqtt_publish", move || {
            let client = client.clone();
            async move {
                client.publish_loop().await;
            }
        });
        *self.publish_handle.lock() = Some(handle);

        // 反向控制：启动独立指令 worker（不阻塞事件循环/发布循环）
        if self.config.command.enabled {
            if let Some(rx) = self.command_rx.lock().take() {
                let client = self.clone();
                let handle = crate::engine::supervision::spawn_catch_unwind(
                    "mqtt_command_worker",
                    async move {
                        command_worker_loop(rx, client).await;
                    },
                );
                *self.command_handle.lock() = Some(handle);
            }
        }

        // P3: 启动 outbox 异步写入器（若 outbox 已配置）
        if let Some(outbox) = &self.outbox {
            let (tx, rx) = mpsc::channel::<OutboxCmd>(256);
            self.outbox_cmd_tx.store(Some(Arc::new(tx)));
            let outbox = outbox.clone();
            let metrics = self.metrics.clone();
            let handle =
                crate::engine::supervision::spawn_catch_unwind("outbox_writer", async move {
                    outbox_writer_loop(outbox, rx, metrics).await;
                });
            *self.outbox_writer_handle.lock() = Some(handle);
        }
    }

    /// 只发出关停信号，不等待后台 task 退出。
    ///
    /// 供热重载「prepare 成功、落盘失败」的回归路径使用：预连客户端被丢弃时
    /// 无法 await，必须至少让它自行退出，避免连接/任务泄漏。
    pub fn request_stop(&self) {
        self.outbox_cmd_tx.store(None);
        // r48-MQTT1：先置位关停标志再唤醒。若此刻事件循环正阻塞在 poll()、
        // 发布循环正阻塞在 publish_batch()（PubAck 超时最长 10s），
        // notify_waiters() 会丢失通知 → 两任务漏停、stop() 等满 5s 后放弃。
        // 置位标志后，两个 waiter 无论何时注册都能经 wait_shutdown 复查到并退出。
        self.stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.shutdown.notify_waiters();
    }

    /// 停止客户端并等待后台 task 退出（最多 5 秒）
    pub async fn stop(&self) {
        // P3：先关闭 outbox 写入器通道，触发 flush 并退出
        self.request_stop();
        let eventloop_handle = self.eventloop_handle.lock().take();
        let publish_handle = self.publish_handle.lock().take();
        let outbox_handle = self.outbox_writer_handle.lock().take();
        let command_handle = self.command_handle.lock().take();
        let wait_one = |h: Option<JoinHandle<()>>| async move {
            if let Some(h) = h {
                let _ = tokio::time::timeout(Duration::from_secs(5), h).await;
            }
        };
        let (a, b) = futures::future::join(
            futures::future::join3(
                wait_one(eventloop_handle),
                wait_one(publish_handle),
                wait_one(outbox_handle),
            ),
            wait_one(command_handle),
        )
        .await;
        let _ = (a, b);
    }
}

/// S4: 加载系统 CA 证书为 PEM 字节，供 mTLS 的 TlsConfiguration::Simple.ca 使用。
///
/// 原实现 ca: Vec::new() 会导致 rustls root store 为空，服务器证书验证全部失败。
/// 本函数从系统信任库（Windows: 证书存储；Linux: /etc/ssl/certs）加载 CA，
/// 用 pem crate 转为 PEM 格式后拼接为单一字节向量。
fn load_native_ca_pem() -> Vec<u8> {
    let mut pem_bytes = Vec::new();
    match rustls_native_certs::load_native_certs() {
        Ok(certs) => {
            let cert_count = certs.len();
            for cert in certs {
                // cert 是 rustls::Certificate(Vec<u8>)，.0 取 DER 字节
                let pem_block = pem::Pem::new("CERTIFICATE", cert.0);
                let pem_str = pem::encode(&pem_block);
                pem_bytes.extend_from_slice(pem_str.as_bytes());
            }
            tracing::debug!("loaded {} native CA certs for mTLS", cert_count);
        }
        Err(e) => {
            tracing::warn!(
                "failed to load native CA certs: {}, mTLS server verification may fail",
                e
            );
        }
    }
    pem_bytes
}

/// Bug 2.4: 加载自定义 CA 证书（PEM 格式）
///
/// 读取路径指定的文件并原样返回字节。多个证书可序连接在同一 PEM 文件中。
/// 失败旵 warn 日志不中断连接（附加系统 CA 依然可用）。
fn load_custom_ca_pem(ca_path: Option<&str>) -> Vec<u8> {
    let mut pem_bytes = Vec::new();
    let Some(path) = ca_path else {
        return pem_bytes;
    };
    match std::fs::read(path) {
        Ok(bytes) => {
            // 序连接 PEM 内容：rumqttc::TlsConfiguration::Simple.ca 期望是 PEM 字节。
            // 不区分 PEM/DER：用户提供 PEM 文件，直接原样传递；
            // 若供应是 DER，补充一个 BEGIN/END 包裹中后调用方报错。该路径限 PEM，避免隐藏识别 bug。
            pem_bytes.extend_from_slice(&bytes);
            tracing::info!(
                "loaded custom CA bundle from {} ({} bytes)",
                path,
                bytes.len()
            );
        }
        Err(e) => {
            // 配置里已经指定了自定义 CA，却读不到文件：不能让这条配置「看起来生效」。
            // 私有 CA 场景下（无客户端证书时也会走到这里）握手必然失败，
            // 因此用 error 级别并说明后果，而不是一句 info 级 warn 混在启动日志里。
            tracing::error!(
                "mqtt: 自定义 CA {} 读取失败（{}）——本次将仅使用系统 CA；\
                 若 broker 使用私有 CA，握手会失败，请检查路径与文件权限",
                path,
                e
            );
        }
    }
    pem_bytes
}
