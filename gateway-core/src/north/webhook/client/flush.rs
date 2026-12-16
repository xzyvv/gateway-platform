//! Webhook flush：从 outbox 取 pending 并逐条发送，按结果 ack / 退避 / 进死信。
//!
//! 从 `client.rs` 拆出（C24 行数预算），行为不变。

use super::super::retry::{
    is_retriable_status, retry_backoff, FlushGuard, RetryState, SendOutcome, REPLAY_BATCH_SIZE,
};
use std::collections::HashMap;

/// P1-15：内存重试状态表上限。容量回收（enforce_pending_limit）会物理删除最旧
/// pending 行但不会通知 retries 表；若不设上限，长期故障下 retries 随失败批次数
/// 线性增长。超限时淘汰最小 outbox id（与容量回收「删最旧」口径一致）。
const MAX_RETRY_STATES: usize = 4096;

fn prune_retry_states_for_insert(retries: &mut HashMap<i64, RetryState>, incoming_id: i64) {
    if retries.contains_key(&incoming_id) || retries.len() < MAX_RETRY_STATES {
        return;
    }
    if let Some(oldest_id) = retries.keys().min().copied() {
        retries.remove(&oldest_id);
    }
}
use super::*;
use crate::north::mqtt::outbox::OutgoingMsg;

impl WebhookClient {
    /// 从 outbox 取出 pending 的 http 消息并发送。
    ///
    /// tracing: Webhook 批量 flush span，tracing feature off 时 cfg_attr 剥离为零成本。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self), level = "debug"))]
    pub(super) async fn flush_pending(&self) {
        // Bug C13: 单飞——若上一轮 flush 尚未结束（端点慢 / 请求最长 timeout_secs），
        // 本轮直接跳过，避免多轮并发重发同一批 pending 造成重复上报与乱序 ack。
        // `run()` 用 spawn_catch_unwind 分离任务，无法靠串行 await 保证互斥。
        if self.flushing.swap(true, Ordering::AcqRel) {
            tracing::debug!("webhook flush skipped: previous flush still in flight");
            return;
        }
        let _flush_guard = FlushGuard(self.flushing.clone());

        let outbox = self.outbox.clone();
        // r49-WH1：用本进程持久游标作为分页起点；上一轮成功取到至少一条时
        // 由本函数尾部前移。空 / 错误时回退到 0 重新探测。
        let after_id = self.last_flush_cursor.load(Ordering::Acquire);
        let msgs = match tokio::task::spawn_blocking(move || {
            // Bug 57: parking_lot::Mutex.lock() 永不中毒，无需 unwrap
            // Bug C4/C19: 在 SQL 内按 protocol 过滤后再分页，避免"LIMIT + filter"的饥饿。
            // r49-WH1：after_id 由调用方传入的持久游标驱动，分页窗口随本轮处理前进。
            outbox
                .lock()
                .replay_pending_batch("http", after_id, REPLAY_BATCH_SIZE)
        })
        .await
        {
            Ok(Ok(m)) => m,
            Ok(Err(e)) => {
                // r49-WH1：replay 失败时不要前移游标，下次仍从相同位置重试。
                // 但也不能让游标卡住导致之后的查询一直空——保守把游标回退到 0，
                // 让下一轮从 outbox 头重新探测，规避"游标越过某待发行"的漏发风险。
                self.last_flush_cursor.store(0, Ordering::Release);
                tracing::error!("webhook replay failed: {}", e);
                return;
            }
            Err(e) => {
                // spawn_blocking join 错误：与上面同理回退游标后退。
                self.last_flush_cursor.store(0, Ordering::Release);
                tracing::error!("webhook replay join error: {}", e);
                return;
            }
        };

        // Bug C4/C19: 已由 SQL 保证只返回 protocol='http' 的消息，此处不再二次过滤。
        if msgs.is_empty() {
            // r49-WH1：本次窗口无新数据——回到 outbox 头重新探测，避免本进程
            // 永远停在旧游标、漏掉旧 flush 期间新插入的高 id 行（例如重启后
            // last_flush_cursor 残留 >0，但启动期间新 id 仍可能为 pending）。
            // 这是 fail-open 取向：宁可多扫一次也不要漏发。
            self.last_flush_cursor.store(0, Ordering::Release);
            return;
        }

        // r49-WH1：记录本轮窗口的最大 outbox_id，作为下次 flush 的 after_id。
        // msgs 按 id ASC 排序，末元素即为最大 id。回写采用 AcqRel 与开头 load
        // 的 Acquire 配对，保证游标推进在单进程内单调可见。
        //
        // r59-WH1：游标推进**只在被本轮实际处理过的行**之间取最大。退避跳过的
        // 行（`continue`）不计入 max_id——否则：50 条全部处于退避期，本轮一条都
        // 没发请求，但 max_id 仍推进到窗口末——下一轮 `replay_pending_batch` 的
        // `WHERE id > max_id` 完全跳过这些 pending 行，但它们 status=0 仍占 outbox
        // 槽位、id < 等于 max_id 永远查不到（直到重启清空游标或 cleanup 触发）。
        // 同步：循环内维护 `processed[i]`，尾部调 `next_processed_max_id`
        // 取实际处理过的最大 id。
        let mut processed: Vec<bool> = Vec::with_capacity(msgs.len());

        // Bug 171: 逐条发送并按结果分类处理：
        // - 成功(2xx)：ack 删除，清空重试状态；
        // - 可重试(网络错误 / 408 / 425 / 429 / 5xx)：保留在 outbox，按指数退避延后重发；
        // - 永久失败(其余 4xx)：重发也不会成功，显式记 error 后从 outbox 移除，避免无限重发。
        // 原实现把「非 2xx」一律视为可重试——端点持续 4xx 时无限重发（MQTT 关闭时更无全局上限）。
        for (idx, (outbox_id, msg)) in msgs.iter().enumerate() {
            let outbox_id = *outbox_id;
            let now = Instant::now();
            // 退避闸门：若该消息尚未到下次可重试时刻，跳过本轮（避免每轮间隔都轰炸故障端点）。
            // r59-WH1：跳过时不计入 processed——见函数尾 r59 注释。
            {
                let retries = self.retries.lock();
                if let Some(st) = retries.get(&outbox_id) {
                    // E-5：attempts 已达上限但仍留在 in-memory 表里，说明上次删 outbox 行失败
                    // （DB 故障）。此时必须**停止重试**：否则本轮及后续会无限重发死信。
                    if st.attempts >= self.config.max_retries || now < st.next_at {
                        processed.push(false);
                        continue;
                    }
                }
            }
            // A2：先占位 false，只有进入终态（成功/放弃/永久失败）才置 true。
            // 原实现在 send_once 之前就置 true，Retriable 失败行也被算作「本轮处理过」，
            // 游标随即推进过它；只要持续有新数据到达，该 pending 行就再也不会被
            // replay_pending_batch（WHERE id > cursor）查到，最终被 outbox 上限淘汰丢数。
            processed.push(false);

            match self.send_once(msg).await {
                SendOutcome::Ack => {
                    processed[idx] = true;
                    // Bug P0-B2 (fix)：成功路径用 remove 物理删除，避免 mark_acked
                    // 保留行到 cleanup_acked 触发（默认 1 小时）。
                    // r80-WH5：删除失败不再静默——残留行会被下一轮 flush 再次 POST，
                    // 形成"持续重复上报"（不止重启后一次）。先有界重试删除，
                    // 仍失败则把该行标记为"已达尝试上限"，让退避闸门在本进程内
                    // 永久跳过，避免每轮重复发送。
                    if let Err(e) = self.remove_acked_row(outbox_id).await {
                        let mut retries = self.retries.lock();
                        prune_retry_states_for_insert(&mut retries, outbox_id);
                        retries.insert(
                            outbox_id,
                            RetryState {
                                attempts: self.config.max_retries,
                                next_at: now,
                            },
                        );
                        tracing::error!(
                            "webhook acked but outbox row {} could not be removed: {} \
                             (row kept and suppressed this process; duplicate re-POST possible after restart)",
                            outbox_id,
                            e
                        );
                    } else {
                        self.retries.lock().remove(&outbox_id);
                        tracing::debug!("webhook acked & removed outbox_id={}", outbox_id);
                    }
                }
                SendOutcome::Retriable(reason) => {
                    // 更新该消息的重试状态（计算全部在锁内完成，不跨 await 持锁）。
                    let attempts = {
                        let mut retries = self.retries.lock();
                        prune_retry_states_for_insert(&mut retries, outbox_id);
                        let st = retries.entry(outbox_id).or_insert(RetryState {
                            attempts: 0,
                            next_at: now,
                        });
                        st.attempts += 1;
                        st.next_at = now + retry_backoff(self.config.interval_ms, st.attempts);
                        st.attempts
                    };
                    // r51-WH1：每次 Retriable 都把 attempt_count 持久化到 outbox，
                    // 否则进程重启后 in-memory 计数清零，故障端点下同一行可能
                    // 无限重试。`record_attempt` 用 spawn_blocking，逻辑上独立于
                    // in-memory 重试状态，失败仅 warn 不影响主流程。outbox_id 是
                    // i64（Copy），在 give-up 分支仍需用：先复制再 move 进闭包。
                    let outbox = self.outbox.clone();
                    let id_for_record = outbox_id;
                    let _ = tokio::task::spawn_blocking(move || {
                        outbox.lock().record_attempt(id_for_record)
                    })
                    .await;
                    if attempts >= self.config.max_retries {
                        // 达到尝试上限后本行在本进程内进入终态（转死信或抑制），
                        // 不再需要后续轮次重试，允许游标越过它。
                        processed[idx] = true;
                        // 达到尝试上限仍失败：移入**死信表**并删除 outbox 行，
                        // 避免永久重试占满带宽。
                        //
                        // Bug P0-B2 原实现是直接 remove（物理删除，数据永久消失）。
                        // 改为死信：这批数据在接收端修好（路径/鉴权/白名单）之后
                        // 仍然可以人工重投，现场不必接受"丢一批"。
                        tracing::error!(
                            "webhook give up after {} attempts, moving outbox_id={} to dead letter",
                            attempts,
                            outbox_id
                        );
                        // r79-OBX1：give-up 路径递增 giveup 指标——区分「持续不可达
                        // 重试用尽」与 4xx 直接拒」，便于告警分流。
                        if let Some(m) = &self.metrics {
                            m.inc_webhook_giveup();
                        }
                        let outbox = self.outbox.clone();
                        // E-5：只有 outbox 行确实搬走才重置 attempt 计数。搬移失败时保留
                        // （attempts 已 >= 上限），由退避闸门永久跳过，避免死信无限重发。
                        let moved = tokio::task::spawn_blocking(move || {
                            outbox
                                .lock()
                                .move_to_dead_letter(outbox_id, "retry_exhausted")
                        })
                        .await;
                        match moved {
                            Ok(Ok(true)) => {
                                if let Some(m) = &self.metrics {
                                    m.add_dead_letter_moved(1);
                                }
                                self.retries.lock().remove(&outbox_id);
                            }
                            Ok(Ok(false)) => {
                                // outbox 行已被并发 ack/删除，无需计数
                                self.retries.lock().remove(&outbox_id);
                            }
                            Ok(Err(e)) => tracing::error!(
                                "webhook give-up: move outbox_id={} to dead letter failed: {} \
                                 (attempt count kept, will not retry until restart)",
                                outbox_id,
                                e
                            ),
                            Err(e) => tracing::error!(
                                "webhook give-up: dead-letter join failed for outbox_id={}: {} \
                                 (attempt count kept, will not retry until restart)",
                                outbox_id,
                                e
                            ),
                        }
                    } else {
                        tracing::warn!(
                            "webhook send failed (retriable), outbox_id={} attempt={} retry_in={}ms: {}",
                            outbox_id,
                            attempts,
                            retry_backoff(self.config.interval_ms, attempts).as_millis(),
                            reason
                        );
                    }
                }
                SendOutcome::Permanent(reason) => {
                    processed[idx] = true;
                    // 4xx 永久失败：**移入死信表**而不是物理删除。
                    //
                    // 现场最常见的成因不是"数据无效"，而是接收端配置错误
                    // （路径改了、Token 过期、IP 白名单变更）。这类问题修好后
                    // 数据本可正常投递，原实现却直接丢弃，等于把一次配置失误
                    // 变成一段永久的数据空洞。
                    //
                    // D6：原因直接取自本次 `send_once` 的返回值，不再读共享槽
                    // `last_error`——那个槽是"全局最近一次错误"，同批次里后一条
                    // 消息的失败会把它覆盖，导致先失败那条的死信 reason 指向别人。
                    tracing::error!(
                        "webhook permanent failure ({}), moving outbox_id={} to dead letter",
                        reason,
                        outbox_id
                    );
                    // r79-OBX1：永久失败递增 data_lost 指标。
                    // 语义已从「数据丢失」变为「数据进入死信（需人工处置）」，
                    // 指标名保持不变以兼容既有 Grafana 面板。
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_data_lost();
                    }
                    let outbox = self.outbox.clone();
                    let reason_for_task = reason.clone();
                    let moved = tokio::task::spawn_blocking(move || {
                        outbox
                            .lock()
                            .move_to_dead_letter(outbox_id, &reason_for_task)
                    })
                    .await;
                    // E-5：搬移成功才清 in-memory 重试状态；失败时保留 attempts 且标记为
                    // 「已达上限」，退避闸门会永久跳过，避免 4xx 死信无限重发。
                    match moved {
                        Ok(Ok(true)) => {
                            if let Some(m) = &self.metrics {
                                m.add_dead_letter_moved(1);
                            }
                            self.retries.lock().remove(&outbox_id);
                        }
                        Ok(Ok(false)) => {
                            // outbox 行已被并发 ack/删除，无需计数
                            self.retries.lock().remove(&outbox_id);
                        }
                        Ok(Err(e)) => {
                            tracing::error!(
                                "webhook permanent failure: dead-letter outbox_id={} failed: {}",
                                outbox_id,
                                e
                            );
                            let mut retries = self.retries.lock();
                            prune_retry_states_for_insert(&mut retries, outbox_id);
                            retries.insert(
                                outbox_id,
                                RetryState {
                                    attempts: self.config.max_retries,
                                    next_at: now,
                                },
                            );
                        }
                        Err(e) => {
                            tracing::error!(
                                "webhook permanent failure: dead-letter join failed for outbox_id={}: {}",
                                outbox_id,
                                e
                            );
                            let mut retries = self.retries.lock();
                            prune_retry_states_for_insert(&mut retries, outbox_id);
                            retries.insert(
                                outbox_id,
                                RetryState {
                                    attempts: self.config.max_retries,
                                    next_at: now,
                                },
                            );
                        }
                    }
                }
            }
        }

        // r49/r59-WH1：游标只前移到**连续**处理过的最大 id（遇退避 continue 的行即停）；
        // 全部退避时 next_processed_max_id 返回 0，此时**不前进**游标以保留重试机会，
        // 避免"首页 50 条卡退避、后续 51+ 饥饿"及退避行被 id>游标 永久跳过。
        let processed_max_id = next_processed_max_id(&msgs, &processed);
        if processed_max_id > 0 {
            self.last_flush_cursor
                .store(processed_max_id, Ordering::Release);
        }
    }

    /// r80-WH5：HTTP 2xx 确认后的 outbox 行清理，带小步有界重试。
    ///
    /// SQLite 一次瞬时 SQLITE_BUSY 不应把已投递成功的消息留在 pending 里，
    /// 否则下一轮 flush 会把它再 POST 一次——现场看到的现象是"同一条数据重复上报"。
    /// 3 次 × 100ms 的重试远小于 flush 节拍，不会拖慢整体。
    pub(super) async fn remove_acked_row(&self, outbox_id: i64) -> GatewayResult<()> {
        const REMOVE_ATTEMPTS: u32 = 3;
        const REMOVE_RETRY_DELAY: Duration = Duration::from_millis(100);

        let mut last_err: Option<GatewayError> = None;
        for attempt in 1..=REMOVE_ATTEMPTS {
            let outbox = self.outbox.clone();
            let result = tokio::task::spawn_blocking(move || outbox.lock().remove(outbox_id)).await;
            match result {
                Ok(Ok(())) => return Ok(()),
                Ok(Err(e)) => last_err = Some(e),
                Err(e) => {
                    last_err = Some(GatewayError::Message(format!("outbox remove join: {}", e)));
                }
            }
            if attempt < REMOVE_ATTEMPTS {
                tokio::time::sleep(REMOVE_RETRY_DELAY).await;
            }
        }
        if let Some(m) = &self.metrics {
            m.inc_webhook_outbox_remove_failed();
        }
        Err(last_err.unwrap_or_else(|| GatewayError::Message("outbox remove failed".to_string())))
    }

    /// 发送单个 outbox 消息，并按 HTTP 状态码/错误分类结果（Bug 171）。
    ///
    /// 返回 [`SendOutcome`] 由 `flush_pending` 决定 ack 删除 / 退避重试 / 放弃。
    ///
    /// tracing: Webhook 单条发送 span，tracing feature off 时 cfg_attr 剥离为零成本。
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self, msg), fields(data_id = msg.data_id), level = "debug"))]
    pub(in crate::north::webhook) async fn send_once(&self, msg: &OutgoingMsg) -> SendOutcome {
        // 发送前对 outbox topic 再校验（残留地址 / 热变更绕过 run 校验）。
        if let Err(reason) = url_safety::SsrfPolicy::default().check_url_str(&msg.topic) {
            tracing::error!(
                "webhook blocked by SSRF policy at send_once: {} ({})",
                msg.topic,
                reason
            );
            *self.last_error.write() = Some(format!("webhook target blocked (SSRF): {}", reason));
            if let Some(m) = &self.metrics {
                m.inc_webhook_publish(false);
            }
            return SendOutcome::Permanent(reason);
        }

        let mut req = self
            .client
            .post(&msg.topic)
            .header("Content-Type", "application/json")
            .body(msg.payload.clone());

        for (k, v) in &self.config.headers {
            req = req.header(k, v);
        }

        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                if status.is_success() {
                    // N-7：成功即恢复健康，清空上一次失败记录。
                    *self.last_error.write() = None;
                    // P7：成功发送计数——此前 webhook 侧从未写过 publish_success，
                    // 导致 `gateway_uplink_total`（= mqtt + webhook）恒等于 MQTT 单边值，
                    // `gateway_webhook_publish_total{result="success"}` 恒 0。
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_publish(true);
                    }
                    SendOutcome::Ack
                } else if is_retriable_status(status) {
                    tracing::warn!("webhook retriable http error: status={}", status);
                    let reason = format!("http status {status}");
                    *self.last_error.write() = Some(reason.clone());
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_publish(false);
                    }
                    SendOutcome::Retriable(reason)
                } else {
                    tracing::error!("webhook non-retriable http error: status={}", status);
                    let reason = format!("http status {status} (non-retriable)");
                    *self.last_error.write() = Some(reason.clone());
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_publish(false);
                    }
                    SendOutcome::Permanent(reason)
                }
            }
            Err(e) => {
                // Bug r08-WH1 (fix): reqwest 错误分类——旧实现所有错误一律 Retriable，
                // 导致 URL 拼错 / TLS 证书错误等永久失败也经 8 次重试 + 5min 退避后才丢弃，
                // 期间该条消息在 outbox 占位 ~5min。
                //
                // 分类语义：
                // - is_timeout() / is_connect()  → 网络抖动，可重试
                // - is_builder()                 → URL 解析/构造阶段失败（如方法非法），永久
                // - is_request()                 → 请求阶段（DNS 失败 / TLS 握手失败 / 协议错），永久
                // - is_decode()                  → 响应解析失败，永久
                // - 其它（罕见）→ 保守为 Retriable
                if e.is_timeout() || e.is_connect() {
                    tracing::warn!("webhook retriable transport error: {}", e);
                    let reason = e.to_string();
                    *self.last_error.write() = Some(reason.clone());
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_publish(false);
                    }
                    SendOutcome::Retriable(reason)
                } else if e.is_builder() || e.is_request() || e.is_decode() {
                    tracing::error!(
                        "webhook permanent transport error (config/protocol issue): {}",
                        e
                    );
                    let reason = e.to_string();
                    *self.last_error.write() = Some(reason.clone());
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_publish(false);
                    }
                    SendOutcome::Permanent(reason)
                } else {
                    tracing::warn!("webhook unknown transport error (treated retriable): {}", e);
                    let reason = e.to_string();
                    *self.last_error.write() = Some(reason.clone());
                    if let Some(m) = &self.metrics {
                        m.inc_webhook_publish(false);
                    }
                    SendOutcome::Retriable(reason)
                }
            }
        }
    }
}

// 注：r49 的 next_flush_after_id 已由 r59 的 next_processed_max_id 取代，定义与专属测试移入下方测试模块（r69）。
/// r59-WH1 / r60-WH1：取「从窗口首行起**连续** `processed[i] == true`」的最大 id。
///
/// `flush_pending` 内联循环对每条消息按退避闸门 / 实际 send_once 判定 `processed[i]`。
/// 原实现取「所有 true 行的最大 id」，退避行**之后**的已处理行会把游标推过退避行：
/// 下一轮 `replay_pending_batch` 的 `WHERE id > cursor` 永远查不到这些退避行，
/// 它们既不计入 attempts 也不进死信，只有窗口排空或重启才重试。
/// 因此这里遇到第一个 false 即停，保证游标不越过任何未处理行。
/// 若首行即 false（全部退避）则返回 0，由调用方决定是否前移游标（选择**不前进**）。
///
/// `msgs` 与 `processed` 长度必须一致，且 `msgs` 按 id ASC 排序
/// （与 `replay_pending_batch` SQL `ORDER BY id` 一致），否则「连续前缀」语义不成立。
pub(crate) fn next_processed_max_id(msgs: &[(i64, OutgoingMsg)], processed: &[bool]) -> i64 {
    debug_assert_eq!(
        msgs.len(),
        processed.len(),
        "r59: msgs/processed 长度不一致"
    );
    let mut max_id = 0;
    for ((id, _), &p) in msgs.iter().zip(processed.iter()) {
        if !p {
            break;
        }
        max_id = *id;
    }
    max_id
}
