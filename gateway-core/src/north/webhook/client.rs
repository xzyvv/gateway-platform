use std::collections::HashMap;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;

use crate::config::WebhookConfig;
use crate::engine::error::{GatewayError, GatewayResult};
use crate::engine::model::DataPoint;
use crate::north::mqtt::outbox::OutboxStore;
use crate::shared::url_safety;

use super::retry::*;

mod flush;
mod persist;

#[cfg(test)]
pub(crate) use crate::north::mqtt::outbox::OutgoingMsg;
#[cfg(test)]
pub(crate) use flush::next_processed_max_id;

/// Webhook 上报客户端。
pub struct WebhookClient {
    config: WebhookConfig,
    client: reqwest::Client,
    outbox: Arc<Mutex<OutboxStore>>,
    /// Bug C13: flush 单飞标志——上一轮未结束时跳过本轮，见 `flush_pending`。
    flushing: Arc<AtomicBool>,
    /// Bug 171: 按 outbox_id 记录重试次数与下次可重试时刻，用于指数退避与尝试上限。
    retries: Arc<Mutex<HashMap<i64, RetryState>>>,
    /// r49-WH1：本轮 flush 探测到的最大已处理 outbox_id，下次 flush 从
    /// `after_id = last_cursor` 继续向后推进，避免「首页被退避阻塞的 50 条
    /// 永远占满 REPLAY_BATCH_SIZE、其后的所有新 pending 消息被饥饿」。仅
    /// 本轮成功取到至少一条消息时前进；遇到空 / 错误时回退到 0 重新探测。
    last_flush_cursor: Arc<AtomicI64>,
    /// 报警通道（protocol='http_alarm'）独立分页游标，与数据面游标互不干扰。
    last_alarm_cursor: Arc<AtomicI64>,
    /// r61-SD1：与 r48-MQTT1 同型——run 循环无内置退出机制，靠 stopping 标志 +
    /// Notify 让 `stop()` 可唤醒 `interval.tick().await` 阻塞；避免被 systemd
    /// SIGKILL 后 outbox 中 http 协议 pending 行永久残留（重启后 replay）。
    stopping: Arc<AtomicBool>,
    stop_notify: Arc<tokio::sync::Notify>,
    /// r65-SD1：上一轮 detached flush 任务的 JoinHandle。
    ///
    /// `run()` 的 tick 会 `spawn_catch_unwind("webhook_flush", ...)` 甩出 flush
    /// ——spawn 后句柄被丢弃，若停机时 flush 仍在飞行，进程退出可能撕裂
    /// SQLite 写。改为把句柄存到本字段，下次 loop 迭代时 await 它（带超时），
    /// 并在 run 退出前 await 一次，保证 `webhook.run` 真正等完所有 in-flight 任务。
    /// `parking_lot::Mutex`——持锁极短，await 会在锁释放后执行。
    last_flush: Arc<parking_lot::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    /// r79-OBX1：指标采集器——give-up / permanent failure 路径递增
    /// `webhook_data_lost_total` / `webhook_giveup_total`，运维可告警发现
    /// 「webhook 数据丢失」事件。None = 测试模式不统计。
    metrics: Option<Arc<crate::engine::metrics::Metrics>>,
    /// outbox 单片写入与容量清理的耗时、错误和活跃阻塞状态
    outbox_persist_timing: crate::north::NorthOperationTiming,
    outbox_cleanup_timing: crate::north::NorthOperationTiming,
    /// 运行期是否接受新数据：`run()` 因 URL 为空或被 SSRF 策略拒绝而提前退出后
    /// 置 false，Dispatcher 的 `is_enabled()` 过滤会跳过本通道，`publish_batch`
    /// 也拒绝继续写入无人消费的 outbox。
    accepting: AtomicBool,
    /// outbox 写入失败、暂存内存等待重写的分片（有界，按点数封顶）。
    ///
    /// 之前 persist 失败直接计入 `webhook_data_lost_total`：SQLite 一次 busy /
    /// IO 抖动就丢一圈采集数据。现在保留在内存，由后续 `publish_batch` 与 run
    /// tick 重写 outbox；只有缓冲顶到 [`WEBHOOK_PERSIST_RETRY_MAX_POINTS`] 才丢最旧。
    persist_retry: Arc<Mutex<VecDeque<Vec<DataPoint>>>>,
    /// N-7：最近一次发送失败的原因（成功后清空）。
    ///
    /// 旧 `health()` 的 `last_error` 恒为 None、`connected` 仅看配置，
    /// 端点 4xx/5xx、TLS 失败等情况在状态页完全不可见；此处记录真实错误，
    /// 由 `NorthConnector::health()` 上报给 `/api/north/status`。
    last_error: Arc<parking_lot::RwLock<Option<String>>>,
    /// 北向 JSON 报文元数据快照：网关标识、可选字段开关、设备/测点名与单位。
    payload_meta: parking_lot::RwLock<crate::north::payload::PayloadMeta>,
    /// 设备报文自增序号（`seq` 字段）。
    payload_seq: AtomicU64,
}

/// 读取 Webhook 自定义 CA 证书（支持 PEM / DER）。
fn load_root_certificate(path: &str) -> Result<reqwest::Certificate, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取失败: {e}"))?;
    reqwest::Certificate::from_pem(&bytes)
        .or_else(|_| reqwest::Certificate::from_der(&bytes))
        .map_err(|e| format!("解析失败: {e}"))
}

/// 读取 TLS 双向认证客户端证书/私钥（PEM）并组装为 reqwest Identity。
///
/// 缺文件或内容非法直接报错，避免静默降级为单向认证。
fn load_client_identity(cert_path: &str, key_path: &str) -> Result<reqwest::Identity, String> {
    let cert = std::fs::read_to_string(cert_path)
        .map_err(|e| format!("读取客户端证书失败 ({cert_path}): {e}"))?;
    let key = std::fs::read_to_string(key_path)
        .map_err(|e| format!("读取客户端私钥失败 ({key_path}): {e}"))?;
    if !cert.contains("BEGIN CERTIFICATE") {
        return Err(format!("客户端证书不是有效 PEM ({cert_path})"));
    }
    if !key.contains("PRIVATE KEY") {
        return Err(format!("客户端私钥不是有效 PEM ({key_path})"));
    }
    let mut combined = cert;
    if !combined.ends_with('\n') {
        combined.push('\n');
    }
    combined.push_str(&key);
    reqwest::Identity::from_pem(combined.as_bytes())
        .map_err(|e| format!("解析客户端证书/私钥失败: {e}"))
}

impl WebhookClient {
    /// 创建 Webhook 客户端。
    ///
    /// r79-OBX1：增加 `metrics: Arc<Metrics>` 必传参数——give-up / permanent
    /// 失败路径丢弃 outbox 行前必须递增 `webhook_data_lost_total`
    /// / `webhook_giveup_total` 指标，运维通过 Grafana 告警可立即发现。
    /// 旧实现仅 `tracing::error!`，无指标 —— 数据丢失静默，只能事后翻日志定位。
    ///
    /// r80-WH5：`webhook_data_lost_total` 的单位是批次/事件（含 4xx 永久失败、
    /// 重试用尽、序列化失败、内存淘汰、停机残留）；已知点数的场景另记 `webhook_lost_points_total`。
    pub fn new(
        config: WebhookConfig,
        outbox: OutboxStore,
        metrics: Arc<crate::engine::metrics::Metrics>,
    ) -> Self {
        // 缺陷 #2：SSRF 防护下沉到 shared/url_safety，逐跳复检重定向（防 302→元数据绕过）。
        let ssrf = url_safety::SsrfPolicy::default();
        let custom_ca = config
            .tls_ca_cert_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|path| match load_root_certificate(path) {
                Ok(cert) => Some(cert),
                Err(e) => {
                    tracing::error!(
                        "webhook custom CA load failed (path={}): {}；HTTPS 将使用系统 CA 校验",
                        path,
                        e
                    );
                    None
                }
            });
        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(config.timeout_secs))
        // B3: connect_timeout 限制 DNS 解析 + TCP 建连 + TLS 握手阶段。
        // 单纯 timeout 在 DNS/TCP 阶段挂起时仍会等到 timeout 秒；
            // connect_timeout 提前 10s 失败，让 outbox 改走重试逻辑。
            .connect_timeout(Duration::from_secs(10))
            .redirect(url_safety::redirect_policy(&ssrf));
        if let Some(cert) = custom_ca {
            builder = builder.add_root_certificate(cert);
        }
        // TLS 双向认证：客户端证书 + 私钥（PEM）。加载失败时记录到 last_error，
        // 不静默假装双向认证已生效（请求会因握手失败继续暴露错误）。
        let mut init_error: Option<String> = None;
        let cert_path = config
            .client_cert_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let key_path = config
            .client_key_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match (cert_path, key_path) {
            (Some(cert), Some(key)) => match load_client_identity(cert, key) {
                Ok(identity) => {
                    builder = builder.identity(identity);
                }
                Err(e) => {
                    tracing::error!(
                        "webhook mTLS identity load failed (cert={}, key={}): {}；双向认证将无法建立连接",
                        cert,
                        key,
                        e
                    );
                    init_error = Some(format!("webhook mTLS 客户端证书加载失败: {e}"));
                }
            },
            (Some(_), None) | (None, Some(_)) => {
                let msg =
                    "webhook TLS 双向认证配置不完整：必须同时填写客户端证书与私钥路径".to_string();
                tracing::error!("{}", msg);
                init_error = Some(msg);
            }
            (None, None) => {}
        }
        let client = builder
            .build()
            // Bug 134: fallback 客户端也有 timeout——默认 reqwest::Client::new()
            // 无超时限制，可能导致网络 hang 时整个上报循环阻塞。
            // 这里用 30s 兜底（与 config.timeout_secs 默认值一致）。
            .unwrap_or_else(|_| {
                reqwest::Client::builder()
                    .timeout(Duration::from_secs(30))
                    .connect_timeout(Duration::from_secs(10))
                    .redirect(url_safety::redirect_policy(&ssrf))
                    .build()
                    .unwrap_or_else(|_| reqwest::Client::new())
            });
        let payload_meta = crate::north::payload::PayloadMeta::new(
            config.gateway_id.clone(),
            config.opt_fields.clone(),
        );
        let client = Self {
            config,
            client,
            outbox: Arc::new(Mutex::new(outbox)),
            flushing: Arc::new(AtomicBool::new(false)),
            retries: Arc::new(Mutex::new(HashMap::new())),
            // r49-WH1：游标初值 0，等价「从头探测」——首次 flush 与原行为一致。
            last_flush_cursor: Arc::new(AtomicI64::new(0)),
            last_alarm_cursor: Arc::new(AtomicI64::new(0)),
            // r61-SD1：与 r48 同型 shutdown 标志 + Notify 配套。
            stopping: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(tokio::sync::Notify::new()),
            // r65-SD1：detached flush 句柄槽，run 循环写入 + 取走。
            last_flush: Arc::new(parking_lot::Mutex::new(None)),
            // r79-OBX1：metrics 句柄。生产路径在 new() 直接传，测试路径用
            // Arc::new(Metrics::new()) 即可。give-up / permanent 失败递增
            // webhook_data_lost_total / webhook_giveup_total。
            metrics: Some(metrics),
            outbox_persist_timing: crate::north::NorthOperationTiming::default(),
            outbox_cleanup_timing: crate::north::NorthOperationTiming::default(),
            persist_retry: Arc::new(Mutex::new(VecDeque::new())),
            // N-7：最近错误初始为空（尚未发送过，也就没有可报告的失败）。
            last_error: Arc::new(parking_lot::RwLock::new(None)),
            payload_meta: parking_lot::RwLock::new(payload_meta),
            payload_seq: AtomicU64::new(1),
            accepting: AtomicBool::new(true),
        };
        if let Some(err) = init_error {
            *client.last_error.write() = Some(err);
        }
        client
    }

    /// 注入北向报文元数据快照（网关标识 / 可选字段开关 / 名称与单位）。
    pub fn set_payload_meta(&self, meta: crate::north::payload::PayloadMeta) {
        *self.payload_meta.write() = meta;
    }

    /// 当前生效网关标识（供报警发布等按通道写入报文头）。
    pub(crate) fn effective_gateway_id(&self) -> String {
        self.payload_meta.read().effective_gw_id().to_string()
    }

    /// r61-SD1：触发 webhook run 循环退出（不等待最后一次 flush 收尾——callers
    /// 应在 stop 之前先 await 一次 flush_pending 让 in-flight 落地）。
    ///
    /// 设计参考 r48-MQTT1 / r60-SD2：先置位 stopping 再 notify_waiters，覆盖
    /// `interval.tick().await` 与 wait 到 stop 之间的丢失唤醒窗口。
    /// webhook 没有真正的「事件循环」/「pending 任务」分离——run 内单一 loop，
    /// 唤醒后下一次 `interval.tick().await` 会立即因 stopping=true break。
    pub async fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        // 立即停止接收新数据：热重载替换后仍持有旧 Arc 的在飞批次应被拒绝，
        // 避免写入已无消费者（或与新 run 并发 flush）的 outbox。
        self.accepting.store(false, Ordering::SeqCst);
        self.stop_notify.notify_waiters();
    }

    /// 启动 Webhook flush 循环
    ///
    /// 1.2: publish_batch 直接调用 persist_batch（数据入 outbox），
    /// 本循环仅定时从 outbox 取 pending 消息发送（flush_pending）。
    pub async fn run(self: Arc<Self>) {
        if !self.config.enabled {
            tracing::info!("webhook disabled, skip");
            return;
        }
        if self.config.url.is_empty() {
            tracing::warn!("webhook enabled but url is empty, skip");
            // 同步写 last_error：否则 `health()` 仍按「url 非空 + 无错误」判定
            // connected=true，状态页会把「run 循环已退出」的通道显示为正常。
            *self.last_error.write() = Some("webhook url is empty".to_string());
            self.accepting.store(false, Ordering::SeqCst);
            return;
        }
        // 协议前缀校验升级为 SSRF 字面量校验（scheme / 域名黑名单 / IP）。
        if let Err(e) = url_safety::check_webhook_url(&self.config.url) {
            let (log, err) = e.messages(&self.config.url);
            tracing::error!("{}", log);
            *self.last_error.write() = Some(err);
            // 启动校验失败后 run 立即退出；必须停止接收新数据，否则 Dispatcher
            // 仍会持续调用 publish_batch 往 outbox 写数据，直到容量上限丢数。
            self.accepting.store(false, Ordering::SeqCst);
            return;
        }

        let client = self;

        // 报警回调地址（可选）：与数据地址同主机/端口；非法时只停用报警通道，不影响数据面。
        let alarm_url = client.resolved_alarm_url();
        if let Some(url) = &alarm_url {
            if let Err(e) = url_safety::check_webhook_url(url) {
                let (log, _err) = e.messages(url);
                tracing::error!(
                    "webhook alarm url rejected (alarm channel disabled): {}",
                    log
                );
            }
        }

        tracing::info!(
            "webhook started (persistent), url={}, alarm_url={:?}, batch_size={}, interval={}ms",
            client.config.url,
            alarm_url,
            client.config.batch_size,
            client.config.interval_ms
        );

        // r51-WH1：进程重启后 in-memory `RetryState` 丢失，单纯靠
        // `attempts` 计数会被清零，故障端点下同一行可被无限重试。
        // 启动首轮必须**先**清理「attempt_count 已达尝试上限」的 pending 行，
        // 再做容量回收与首次 replay：顺序反了会让已耗尽的行在重启后又多发一次请求。
        // 保留持久化层的不变量：
        // - 首次 persist 时 attempt_count=0
        // - 每次 Retriable send_once 路径后 record_attempt+1
        // - attempt_count 命中上限则删除（本次启动前已用尽 + 本次启动内累计达限）
        // 删除条件 `>= max_attempts` 等价于「尝试用尽」，与内存里 give-up 一致。
        match client.drop_exhausted_pending().await {
            Ok(0) => {}
            Ok(n) => tracing::error!(
                "webhook startup: dropped {} pending rows that already exhausted retries (data lost)",
                n
            ),
            Err(e) => tracing::warn!("webhook startup: drop_exhausted_pending failed: {}", e),
        }

        // P0：重启前可能已积累超限的 pending（上次运行端点长期不可达 + 未走到入队回收
        // 就停机），启动首轮先做一次容量回收，避免带着巨量积压进入 flush。
        client.enforce_pending_limit().await;

        // 启动后 replay 所有 pending 的 http 消息（放清理/回收之后，避免对将删除的行发请求）
        client.flush_pending().await;
        // 报警通道（protocol='http_alarm'）同样启动即回放未送达事件
        client.flush_alarm_pending().await;

        // B-1: interval_ms=0 会让 tokio::time::interval 内部断言 panic。
        // panic 被 spawn_catch_unwind 吞掉后本任务永久停摆，转发静默停止且无告警。
        // 与 kafka/mod.rs 保持一致做 .max(1) 兜底（北向 0 间隔无业务意义）。
        let mut interval =
            tokio::time::interval(Duration::from_millis(client.config.interval_ms.max(1)));

        // r61-SD1：loop 监听 stop_notify + stopping 标志——与 r48-MQTT1 同型。
        // 旧实现 `loop { interval.tick().await; ...
        // }` 无退出机制：systemd SIGKILL
        // 后 outbox 中 protocol='http' 的 pending 行只能等下次启动 replay，但在
        // SIGKILL 时正在 flush 写入会丢数据。stop() 触发后本循环立即 break，
        // 让 graceful_shutdown 知道 webhook 任务已退出。
        //
        // r65-SD1：loop 迭代顶部 await 上一轮 detached flush（带超时），并在
        // break 前再 await 一次——保证 run 退出时 in-flight flush 不会拖到
        // 进程退出后被 SIGKILL 撕裂。详见 WebhookClient::last_flush 字段注释。
        let stopping = client.stopping.clone();
        let stop_notify = client.stop_notify.clone();
        let last_flush = client.last_flush.clone();
        'run_loop: loop {
            // 立刻检查 stopping——若 stop() 在 enable 之前已置位，立刻退出。
            if stopping.load(Ordering::SeqCst) {
                tracing::info!("webhook run loop exiting (stopping already set)");
                break;
            }
            // r65-SD1：开始 tick 前先等上一轮 detached flush（避免在飞任务累计，
            // 或 N 次 + 启动时一次报 5xx 风暴）；超时后**保留句柄并推迟下一轮 flush**，
            // 不能丢弃 JoinHandle 让旧任务脱离监管、更不能同时启动新的 flush。
            // 先 take 到局部变量再 if let——`if let ... = lock().take()` 的
            // scrutinee 临时量会活到块结束，guard 将跨过下方 await 被持有。
            let pending_flush = last_flush.lock().take();
            if let Some(h) = pending_flush {
                let deadline = tokio::time::Instant::now() + PREV_FLUSH_WAIT;
                let mut h_opt = Some(h);
                let notified = stop_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if stopping.load(Ordering::SeqCst) {
                    *last_flush.lock() = h_opt.take();
                    break 'run_loop;
                }
                let wait_result = tokio::select! {
                    biased;
                    _ = &mut notified => None,
                    r = async {
                        let handle = match h_opt.as_mut() {
                            Some(handle) => handle,
                            None => unreachable!("h_opt 在等待期间始终持有"),
                        };
                        tokio::time::timeout_at(deadline, &mut *handle).await
                    } => Some(r),
                };
                match wait_result {
                    None => {
                        // stop() 在等待上一轮 flush 期间到达：保留句柄交给退出前 final wait。
                        *last_flush.lock() = h_opt.take();
                        tracing::info!("webhook run loop exiting (stop notify)");
                        break 'run_loop;
                    }
                    Some(Ok(Ok(()))) => {
                        // 上一轮 flush 正常结束；句柄随作用域释放。
                    }
                    Some(Ok(Err(e))) => {
                        tracing::warn!(
                            "webhook run loop: previous flush task join error (panicked?): {}",
                            e
                        );
                    }
                    Some(Err(_)) => {
                        // 仍在上轮 flush：保留句柄继续跟踪，本轮不 spawn 新 flush，
                        // 等它完成（或收到 stop 后由 final wait 收尾）。
                        tracing::warn!(
                            "webhook run loop: previous flush still running after {:?}, deferring next flush",
                            PREV_FLUSH_WAIT
                        );
                        *last_flush.lock() = h_opt.take();
                        continue 'run_loop;
                    }
                }
            }
            // 与 MQTT wait_shutdown 同型：先注册 waiter 并复查 stopping，消除
            // stop() 恰好落在「检查 stopping」与 `select!` 注册之间的丢失唤醒窗口。
            let notified = stop_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if stopping.load(Ordering::SeqCst) {
                tracing::info!("webhook run loop exiting (stopping set before select)");
                break 'run_loop;
            }
            tokio::select! {
                biased;
                _ = &mut notified => {
                    tracing::info!("webhook run loop exiting (stop notify)");
                    break 'run_loop;
                }
                _ = interval.tick() => {
                    let c = client.clone();
                    let handle = crate::engine::supervision::spawn_catch_unwind(
                        "webhook_flush",
                        async move {
                            // 先把因 SQLite 抖动暂存在内存的分片写回 outbox，
                            // 本轮 flush 即可一并投递，不必等新数据触发。
                            c.flush_persist_retries().await;
                            c.flush_pending().await;
                            c.flush_alarm_pending().await;
                        },
                    );
                    // r65-SD1：记下新 flush 句柄，下一 tick 顶部再
                    // break 时 await。
                    *last_flush.lock() = Some(handle);
                }
            }
        }
        // r65-SD1：退出前 await 最后一次 in-flight flush（无超时？给个短上限避免
        // 极端情况 flush 永久卡停机序；超时不 abort，仅告警继续）。
        // 同上：先 take 再 if let，避免 guard 临时量跨 await。
        let final_flush = last_flush.lock().take();
        if let Some(h) = final_flush {
            match tokio::time::timeout(FINAL_FLUSH_WAIT, h).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => tracing::warn!(
                    "webhook run loop: final flush task join error (panicked?): {}",
                    e
                ),
                Err(_) => tracing::warn!(
                    "webhook run loop: final flush still running after {:?}, exiting anyway",
                    FINAL_FLUSH_WAIT
                ),
            }
        }
        // 退出前再尝试一次内存重写队列；仍失败说明后端不可用，剩余分片随进程
        // 消失，必须计入丢失并显式告警，不能静默丢。
        client.flush_persist_retries().await;
        let (leftover, leftover_points) = {
            let queue = client.persist_retry.lock();
            (queue.len(), queue.iter().map(Vec::len).sum::<usize>())
        };
        if leftover > 0 {
            if let Some(m) = &client.metrics {
                m.inc_webhook_data_lost();
                m.inc_webhook_lost_points(leftover_points as u64);
            }
            tracing::error!(
                "webhook stopped with {} unpersisted chunks ({} points) in memory (data lost)",
                leftover,
                leftover_points
            );
        }
        tracing::info!("webhook run loop exited");
    }

    /// r51-WH1：启动首轮清理 http 协议下已超过 `max_retries` 的 pending 行。
    ///
    /// 调用 `OutboxStore::drop_exhausted_pending` 物理删除（直接丢弃并计入
    /// data_lost）：进程重启后 in-memory 计数清零，但 DB 列的 attempt_count
    /// 仍保留历史累计，必须基于 DB 真实计数清理，避免故障端点下同一行无限重试。
    /// 仅在启动首轮调用一次；周期 `flush_pending` 中的内存 give-up 路径
    /// 仍走 in-memory `RetryState`，无需每次 SQL 检查。
    pub(crate) async fn drop_exhausted_pending(&self) -> GatewayResult<usize> {
        // r15-WH2：上限来自配置；闭包需要值拷贝（不能借 self）。
        // max_retries=0 语义为「不重试但仍尝试首次发送」，因此至少允许 1 次尝试，
        // 不能把从未发过的 attempt_count=0 新行在启动时当成已耗尽删除。
        let max_attempts = self.config.max_retries.max(1);
        let mut total_dropped = 0usize;
        // 数据面（http）与报警面（http_alarm）各自独立清理已耗尽行
        for protocol in ["http", "http_alarm"] {
            let outbox = self.outbox.clone();
            let dropped = tokio::task::spawn_blocking(move || {
                outbox.lock().drop_exhausted_pending(protocol, max_attempts)
            })
            .await
            .map_err(|e| GatewayError::Message(format!("join drop_exhausted_pending: {}", e)))??;
            total_dropped += dropped;
        }
        let dropped = total_dropped;
        if dropped > 0 {
            if let Some(m) = &self.metrics {
                m.inc_webhook_data_lost();
                m.inc_webhook_giveup();
            }
        }
        Ok(dropped)
    }

    /// 报警通道目标 URL：配置了独立报警路径用报警地址，否则复用数据地址。
    pub(crate) fn resolved_alarm_url(&self) -> Option<String> {
        self.config
            .alarm_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                let url = self.config.url.trim();
                (!url.is_empty()).then(|| url.to_string())
            })
    }
}

// ============================================================================
// 1.2: NorthConnector 统一北向 SPI 实现（Phase A: additive only）
// ============================================================================

#[async_trait::async_trait]
impl crate::north::NorthConnector for WebhookClient {
    fn name(&self) -> &str {
        "webhook"
    }

    async fn publish_batch(&self, batch: &[DataPoint]) -> crate::engine::error::GatewayResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        // run() 已因 URL 非法/为空退出时不再接收数据，避免写入无人消费的 outbox。
        if !self.is_enabled() {
            return Err(GatewayError::Message(
                "webhook is not accepting data (disabled or invalid startup URL)".to_string(),
            ));
        }
        // 复用 persist_batch：数据入 outbox，run() 循环定时 flush_pending 发送。
        // DD-24：失败必须向上返回（dispatch 会按 connector 记录告警），不再静默。
        self.persist_batch(batch.to_vec()).await?;
        Ok(())
    }

    fn metrics_prometheus(&self) -> String {
        let mut output = self.outbox_persist_timing.prometheus_lines(
            "gateway_north_webhook_outbox_persist",
            "{connector=\"webhook\"}",
        );
        output.push_str(&self.outbox_cleanup_timing.prometheus_lines(
            "gateway_north_webhook_outbox_cleanup",
            "{connector=\"webhook\"}",
        ));
        output
    }

    fn health(&self) -> crate::north::ConnectorHealth {
        // N-7：HTTP 无长连接，用「最近一次发送是否成功」作为健康判据。
        // 尚未发送过（last_error 为空）时按配置可用性判定，避免刚启动即报未连接。
        let last_error = self.last_error.read().clone();
        crate::north::ConnectorHealth {
            connected: self.config.enabled && !self.config.url.is_empty() && last_error.is_none(),
            last_error,
        }
    }

    fn is_enabled(&self) -> bool {
        self.config.enabled && self.accepting.load(Ordering::Relaxed)
    }
}

impl WebhookClient {
    /// r61-SD1：暴露 stopping 标志供测试断言 stop() 已触发 run 循环退出。
    #[cfg(test)]
    pub(crate) fn is_stopping_set(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    /// r65-SD1：暴露 `last_flush` 槽的当前状态供测试断言"已记下句柄 / 已清空"。
    #[cfg(test)]
    pub(crate) fn last_flush_is_some(&self) -> bool {
        self.last_flush.lock().is_some()
    }
}

/// 客户端级回归测试（真实 HTTP 桩 + 真实 sqlite outbox）。
///
/// 必须是 `client` 的**子模块**：用例要驱动私有的 `flush_pending`，并直接读
/// `self.outbox` 断言 outbox 行状态。放在 `webhook/tests.rs` 里够不到这些。
#[cfg(test)]
#[path = "client_tests.rs"]
mod client_tests;
