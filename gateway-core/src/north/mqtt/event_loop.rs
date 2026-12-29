//! MQTT 事件循环主体（从 client.rs 抽出）
//!
//! 处理 ConnAck / PubAck / Disconnect / Publish / 错误重连等事件。
//! 通过 Arc 共享状态字段给外部 publish 路径和健康检查。
//!
//! 同时承载与事件循环紧密耦合的发布 / outbox 周期方法：
//! publish_loop、replay_outbox、cleanup_outbox、publish_raw、publish_now。

use super::publish::BatchOutcome;
use super::*;
use crate::config::ReconnectBackoffConfig;

/// P0-1：单个发布周期内允许的最大批次数。
///
/// 排空循环必须有上界：否则当"生产速度 ≥ 消费速度"时单个周期永远排不空，
/// 会饿死外层定时器与优雅停机（80s 宽限）。100 批 × 500 条/批 = 5 万条/周期，
/// 足以覆盖正常积压场景。
const MAX_BATCHES_PER_CYCLE: usize = 100;

/// outbox 中 `protocol='mqtt'` 的 pending 行上限（与 webhook 同口径）。
/// 断网 / broker 长期不可达时按最旧物理删除，删除动作即数据丢失，必须计数。
#[cfg(test)]
const MAX_MQTT_OUTBOX_PENDING: i64 = 100_000;

/// 处理一次 outbox 容量清理结果。
///
/// 旧实现在 `spawn_blocking` 闭包里 `let _ = store.enforce_pending_limit(...)`：
/// COUNT/DELETE 失败被完全吞掉，断网期间 pending 行不再裁剪，磁盘可能被耗尽
/// 却没有任何日志或指标；而清理成功时的批量删除同样是数据丢失，也从未计数。
fn report_pending_limit_outcome(
    result: Option<crate::engine::error::GatewayResult<usize>>,
    metrics: &crate::engine::metrics::Metrics,
    limit: i64,
) {
    match result {
        Some(Ok(0)) => {}
        Some(Ok(n)) => {
            metrics.inc_mqtt_outbox_dropped(n as u64);
            tracing::error!(
                "mqtt outbox over limit ({}): dropped {} oldest pending rows (data lost)",
                limit,
                n
            );
        }
        Some(Err(e)) => {
            metrics.inc_mqtt_outbox_cleanup_failed();
            tracing::error!(
                "mqtt enforce_pending_limit failed (pending rows not pruned): {}",
                e
            );
        }
        None => {
            tracing::debug!("mqtt enforce_pending_limit skipped: outbox locked by another task");
        }
    }
}

pub(super) use super::event_loop_inputs::EventLoopInputs;

/// 记录最近一次连接失败/断开原因（截断超长错误，避免状态响应与日志被撑爆）。
fn set_last_conn_error(slot: &parking_lot::RwLock<Option<String>>, text: impl Into<String>) {
    const MAX_CHARS: usize = 240;
    let text = text.into();
    let stored = if text.chars().count() > MAX_CHARS {
        let mut s: String = text.chars().take(MAX_CHARS).collect();
        s.push('…');
        s
    } else {
        text
    };
    *slot.write() = Some(stored);
}

/// 运行 MQTT 事件循环（ConnAck / PubAck / Disconnect / 错误重连）
///
/// 在 `MqttClient::new` 中由 `spawn_catch_unwind("mqtt_eventloop", ...)` 启动。
/// 所有共享状态通过 Arc 传入，与 publish 路径 / 健康检查共享同一份原子。
pub(super) async fn run_event_loop(inputs: EventLoopInputs) {
    let EventLoopInputs {
        mut eventloop,
        shutdown,
        stopping,
        pending_ack,
        connected,
        last_conn_error,
        outbox,
        replay_in_progress,
        orphan_acks,
        ack_id_gen,
        publish_semaphore,
        queue,
        config,
        client,
        metrics,
        circuit_failures,
        circuit_open,
        circuit_opened_at,
        command_tx,
        command_subscribed,
        command_subscribe_error,
    } = inputs;
    let mut reconnect_failures: u32 = 0;
    loop {
        tokio::select! {
            _ = wait_shutdown(&shutdown, &stopping) => {
                break;
            }
            event = eventloop.poll() => {
                match event {
                    Ok(MqttEvent::ConnAckOk) => {
                        // 3.1.1 与 5.0 的 ConnAck 已在协议适配层归一化为 ConnAckOk；
                        // 被拒返回码走 ConnAckRefused 分支。
                        reconnect_failures = 0; // F1: 连接成功，重置退避
                        // Bug 54: 更新 connected 状态供健康检查 / publish_raw 使用。
                        // r46-MQTT1：clean_session 新建会话，须一并重置孤儿对账基线，
                        // 否则故障期遗留的陈旧 orphan 会让重连后所有 PubAck 被误消化
                        // （头部槽位永不确认 → 永久重复投递）。见 mark_connected_fresh_session。
                        mark_connected_fresh_session(&pending_ack, &orphan_acks, connected.as_ref());
                        *last_conn_error.write() = None;
                        tracing::info!("mqtt connected");
                        // 静默点判活 Step 1：发布 retain 的 online，覆盖上次异常断开
                        // 时 broker 代发的 offline。失败只告警（最常见原因是 broker ACL
                        // 未放行 `<topic>/status` 的发布权限），不能影响数据上行；加超时
                        // 是因为此刻事件循环未 poll，请求通道满时会一直等下去。
                        // P0-4：必须用 QoS0——此处无法登记 pending_ack 槽位/信号量，
                        // 若用 QoS1 其 PubAck 会被 reconcile_puback 当作后续 replay/批次的
                        // 队头确认（假确认 + FIFO 错位）。QoS0 不产生 PubAck，状态消息允许丢失。
                        let status = crate::north::mqtt::status::status_topic_for(&config);
                        match tokio::time::timeout(
                            Duration::from_secs(2),
                            client.publish(
                                &status,
                                QoS::AtMostOnce,
                                true,
                                crate::north::mqtt::status::online_payload(),
                            ),
                        )
                        .await
                        {
                            Ok(Ok(())) => {
                                tracing::info!("mqtt online status published: {}", status)
                            }
                            Ok(Err(e)) => tracing::warn!(
                                "mqtt publish online status to {} failed: {}（检查 broker ACL 是否允许发布该 topic）",
                                status,
                                e
                            ),
                            Err(_) => {
                                tracing::warn!("mqtt publish online status to {} timed out", status)
                            }
                        }
                        // 反向控制：连接/重连成功后自动订阅指令主题（独立于数据主题）。
                        // 订阅是否生效以 Broker 返回的 SUBACK 为准（见 SubAck 分支）；
                        // 请求发送失败只告警并记录状态，不影响数据上行；下次重连会重试。
                        command_subscribed.store(false, std::sync::atomic::Ordering::Relaxed);
                        *command_subscribe_error.write() = None;
                        if config.command.enabled {
                            let cmd_topic = config.command_topic();
                            let qos = qos_from_u8(config.command.qos);
                            match tokio::time::timeout(
                                Duration::from_secs(2),
                                client.subscribe(&cmd_topic, qos),
                            )
                            .await
                            {
                                Ok(Ok(())) => {
                                    tracing::info!(
                                        "mqtt command topic subscribe requested: {} (qos={})",
                                        cmd_topic,
                                        config.command.qos
                                    );
                                }
                                Ok(Err(e)) => {
                                    let msg = format!(
                                        "发送订阅指令主题 \"{cmd_topic}\" 请求失败：{e}"
                                    );
                                    *command_subscribe_error.write() = Some(msg.clone());
                                    tracing::warn!("{msg}");
                                }
                                Err(_) => {
                                    let msg = format!(
                                        "发送订阅指令主题 \"{cmd_topic}\" 请求超时（2s）"
                                    );
                                    *command_subscribe_error.write() = Some(msg.clone());
                                    tracing::warn!("{msg}");
                                }
                            }
                        }
                        if let Some(o) = outbox.clone() {
                            let pa = pending_ack.clone();
                            let rp = replay_in_progress.clone();
                            let oa = orphan_acks.clone();
                            let ag = ack_id_gen.clone();
                            let ps = publish_semaphore.clone();
                            let q = queue.clone();
                            let cfg = config.clone();
                            let c = client.clone();
                            let m = metrics.clone();
                            let cf = circuit_failures.clone();
                            let co = circuit_open.clone();
                            let ca = circuit_opened_at.clone();
                            crate::engine::supervision::spawn_catch_unwind("mqtt_replay_outbox", async move {
                                replay_pending_outbox(ReplayHandles {
                                    outbox: &o,
                                    client: &c,
                                    pending_ack: &pa,
                                    orphan_acks: &oa,
                                    ack_id_gen: &ag,
                                    publish_semaphore: &ps,
                                    queue: &q,
                                    replay_in_progress: rp.as_ref(),
                                    metrics: &m,
                                    circuit_failures: &cf,
                                    circuit_open: &co,
                                    circuit_opened_at: &ca,
                                    replay_topic: cfg.replay_topic.as_deref(),
                                }, cfg.ack_timeout_secs).await;
                            });
                        }
                    }
                    Ok(MqttEvent::ConnAckRefused(code)) => {
                        // r46-MQTT1：与 Disconnect / poll 出错统一收敛到 mark_disconnected。
                        // 旧实现只手写 connected=false，不清理 pending 槽位与 orphan 基线，
                        // 导致故障尝试期间登记/超时的槽位留下陈旧 orphan 计数（故障期没有
                        // Disconnect 事件来清零），重连成功后每个真实 PubAck 都会被误当作
                        // 孤儿消化 → 头部槽位永不确认 → 每条消息永久重复投递。
                        mark_disconnected(&pending_ack, &orphan_acks, connected.as_ref());
                        command_subscribed.store(false, std::sync::atomic::Ordering::Relaxed);
                        *command_subscribe_error.write() = None;
                        set_last_conn_error(
                            &last_conn_error,
                            format!(
                                "MQTT Broker 拒绝连接（ConnAck code={code}，请检查用户名密码、权限或客户端标识）"
                            ),
                        );
                        // R2: ConnAck 被拒（鉴权失败/服务不可用/标识被拒）单独计数 +
                        // error 级日志，与普通断网重连区分，便于运维告警与排障。
                        metrics.inc_mqtt_connack_refused();
                        tracing::error!(
                            "mqtt connack refused: code={}（鉴权失败/权限不足/服务不可用，请检查 broker 凭据与配置）",
                            code
                        );
                        // 不重放 outbox，应用退避。r45-MQTT1：与普通重连失败分支
                        // 统一走 reconnect_delay_secs（叠加配置的 jitter_ratio，MQTT
                        // 默认 0.4）；旧实现单独用无抖动的 base_delay_secs，忽略运维
                        // 配置，多网关对同一 broker 同步重试会形成惊群。
                        reconnect_failures = reconnect_failures.saturating_add(1);
                        let delay = reconnect_delay_secs(
                            &config.reconnect_backoff,
                            reconnect_failures,
                            ReconnectBackoffConfig::time_rand01(),
                        );
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs_f64(delay)) => {}
                            _ = wait_shutdown(&shutdown, &stopping) => { return; }
                        }
                    }
                    Ok(MqttEvent::PubAck { rejected }) => {
                        // P1-4 修复：confirm_pending 先对账孤儿计数——超时/
                        // 失败路径按 ack_id 移除槽位时递增 orphan_acks（publish
                        // 可能已发出、确认迟到）。orphan>0 时本次确认属于
                        // 已被移除的槽位：减一并跳过 pop_front，防止偷走 FIFO
                        // 头部（后续批次的真实 ack 槽位）造成假确认 → 丢数据。
                        // MQTT 5.0 错误原因码（如 NotAuthorized）按拒绝处理，不得当成功。
                        match rejected {
                            Some(reason) => {
                                reject_pending(&pending_ack, &orphan_acks, "puback", &reason)
                            }
                            None => confirm_pending(&pending_ack, &orphan_acks, "puback"),
                        }
                    }
                    Ok(MqttEvent::PubRec) => {
                        // QoS2 握手中间态：rumqttc 已自动回 PubRel，槽位确认必须等 PubComp，
                        // 此处**不得**消费槽位（否则会在握手完成前提前确认）。
                        tracing::trace!("mqtt PubRec received (qos2 handshake in progress)");
                    }
                    Ok(MqttEvent::PubComp { rejected }) => {
                        // QoS2 握手完成：与 QoS1 的 PubAck 同口径确认/拒绝槽位。
                        match rejected {
                            Some(reason) => {
                                reject_pending(&pending_ack, &orphan_acks, "pubcomp", &reason)
                            }
                            None => confirm_pending(&pending_ack, &orphan_acks, "pubcomp"),
                        }
                    }
                    Ok(MqttEvent::Disconnect) => {
                        command_subscribed.store(false, std::sync::atomic::Ordering::Relaxed);
                        *command_subscribe_error.write() = None;
                        // Bug 54: 断连时立即更新 connected 状态，
                        // 防止 publish_raw 在重连窗口期内误判。
                        // P0-2: clean_session=true 下断线时 rumqttc 丢弃 inflight，
                        // broker 端 PubAck 不再到达；清空 pending_ack 防僵尸槽位
                        // 无界增长 + FIFO 头错位导致重连后重复投递。真实未送达
                        // 数据由 outbox 持久化，ConnAck 成功路径会 replay。
                        // r41-MQTT1：与 Err 分支统一收敛到 mark_disconnected，
                        // 避免"置 connected=false + 清槽"两处重复实现再次漂移。
                        let dropped =
                            mark_disconnected(&pending_ack, &orphan_acks, connected.as_ref());
                        set_last_conn_error(
                            &last_conn_error,
                            "与 MQTT Broker 的连接已断开，等待自动重连",
                        );
                        if dropped > 0 {
                            tracing::warn!(
                                "mqtt disconnected: cleared {} pending ack slots (will replay outbox on reconnect)",
                                dropped
                            );
                        } else {
                            tracing::warn!("mqtt disconnected");
                        }
                    }
                    Ok(MqttEvent::Publish { topic, payload, retain, .. }) => {
                        // 反向控制：只接受指令主题的下行消息；事件循环不做写/解析，
                        // 仅投递到有界通道交给独立 worker，避免阻塞心跳与上行。
                        if !config.command.enabled {
                            continue;
                        }
                        let expected = config.command_topic();
                        if topic != expected {
                            tracing::debug!("mqtt ignore publish on non-command topic: {}", topic);
                            continue;
                        }
                        // 指令主题禁止 retain：否则 Broker 会在每次重连后重放旧指令，
                        // 在进程重启（内存去重缓存丢失）且 TTL 未过时造成重复写设备。
                        if retain {
                            metrics.inc_mqtt_command_dropped();
                            tracing::warn!(
                                "mqtt ignore retained command on topic {}（指令主题禁止 retain）",
                                topic
                            );
                            continue;
                        }
                        if payload.len() > super::command::MAX_COMMAND_PAYLOAD_BYTES {
                            metrics.inc_mqtt_command_dropped();
                            tracing::warn!(
                                "mqtt command payload too large ({} bytes > {}), dropped",
                                payload.len(),
                                super::command::MAX_COMMAND_PAYLOAD_BYTES
                            );
                            continue;
                        }
                        if let Some(tx) = &command_tx {
                            match tx.try_send(payload) {
                                Ok(()) => metrics.inc_mqtt_command_received(),
                                Err(mpsc::error::TrySendError::Full(_)) => {
                                    metrics.inc_mqtt_command_dropped();
                                    tracing::warn!(
                                        "mqtt command queue full ({}), command dropped",
                                        super::command::COMMAND_CHANNEL_CAPACITY
                                    );
                                }
                                Err(mpsc::error::TrySendError::Closed(_)) => {
                                    tracing::debug!("mqtt command worker channel closed");
                                }
                            }
                        }
                    }
                    Ok(MqttEvent::SubAck { ok, detail }) => {
                        if config.command.enabled {
                            if ok {
                                command_subscribed.store(true, std::sync::atomic::Ordering::Relaxed);
                                *command_subscribe_error.write() = None;
                                tracing::info!(
                                    "mqtt command topic subscription confirmed: {}",
                                    config.command_topic()
                                );
                            } else {
                                command_subscribed
                                    .store(false, std::sync::atomic::Ordering::Relaxed);
                                let msg = format!(
                                    "Broker 拒绝订阅指令主题 \"{}\"：{detail}",
                                    config.command_topic()
                                );
                                *command_subscribe_error.write() = Some(msg.clone());
                                tracing::warn!("{msg}");
                            }
                        }
                    }
                    Ok(MqttEvent::Other) => {}
                    Err(e) => {
                        command_subscribed.store(false, std::sync::atomic::Ordering::Relaxed);
                        *command_subscribe_error.write() = None;
                        // F1: 指数退避，避免 broker 不可用时每秒重连
                        reconnect_failures = reconnect_failures.saturating_add(1);
                        // S5: 加抖动（默认 ±20%），避免多台网关同时断网后同步重连导致 broker 雪崩
                        let delay_secs = reconnect_delay_secs(
                            &config.reconnect_backoff,
                            reconnect_failures,
                            ReconnectBackoffConfig::time_rand01(),
                        );
                        // P0-2: 事件循环出错通常意味着底层连接已不可用，pending
                        // 槽位与 Disconnect 同样会变成僵尸。清空 + 清零 orphan。
                        // r41-MQTT1：网络掉线走的是本分支（未必有 Disconnect 事件），
                        // 必须同样置 connected=false，否则整段重连期间 is_connected()
                        // 持续误报在线。统一收敛到 mark_disconnected。
                        let dropped =
                            mark_disconnected(&pending_ack, &orphan_acks, connected.as_ref());
                        let err_text = e.to_string();
                        set_last_conn_error(
                            &last_conn_error,
                            format!("MQTT 连接失败：{err_text}"),
                        );
                        if dropped > 0 {
                            tracing::warn!(
                                "mqtt eventloop error: {}, cleared {} pending slots; retrying in {:.1}s",
                                err_text, dropped, delay_secs
                            );
                        } else {
                            tracing::warn!(
                                "mqtt eventloop error: {}, retrying in {:.1}s",
                                err_text, delay_secs
                            );
                        }
                        // Bug 33: 退避期间也监听 shutdown，避免停机延迟最长 60s
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs_f64(delay_secs)) => {}
                            _ = wait_shutdown(&shutdown, &stopping) => { return; }
                        }
                    }
                }
            }
        }
    }
    tracing::info!("mqtt eventloop stopped");
}

impl MqttClient {
    /// 发布循环
    #[cfg_attr(feature = "tracing", tracing::instrument(skip(self)))]
    pub(crate) async fn publish_loop(&self) {
        let interval = Duration::from_secs(self.config.publish_interval.max(1));
        let mut cleanup_counter: u32 = 0;
        let urgent_notify = self.queue.urgent_notifier();
        let publish_notify = self.queue.publish_notifier();
        // 固定节拍定时器：紧急唤醒/策略周期唤醒不重置周期定时器，
        // 保证周期上报节拍稳定为 publish_interval。
        let mut tick = tokio::time::interval(interval);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tick.tick().await; // 跳过首次立即触发
                           // W3: MQTT 发布循环心跳
        let hb = crate::engine::monitor::heartbeat::get()
            .register("mqtt-publish", 60_000)
            .await;
        loop {
            hb.kick();
            tokio::select! {
                _ = wait_shutdown(&self.shutdown, &self.stopping) => {
                    break;
                }
                _ = self.alarm_notify.notified() => {
                    // 报警事件独立通道：只排空 alarm_outbox，不触碰数据队列。
                    self.drain_alarm_outbox(&hb).await;
                }
                _ = urgent_notify.notified() => {
                    // 变化立即上报：只排空 urgent 行，不触碰周期行，也不重置周期定时器。
                    let sent = self.drain_pending(&hb, true).await;
                    if sent > 0 {
                        tracing::debug!("mqtt urgent wake drained {} points", sent);
                    }
                    self.drain_alarm_outbox(&hb).await;
                }
                _ = publish_notify.notified() => {
                    // 策略引擎在周期到点产出上行行（最新快照/周期合并/心跳）后唤醒，
                    // 立即执行一次周期发布（不重置周期定时器）。
                    let sent = self.drain_pending(&hb, false).await;
                    if sent > 0 {
                        tracing::debug!("mqtt policy cycle drained {} points", sent);
                    }
                    self.drain_alarm_outbox(&hb).await;
                }
                _ = tick.tick() => {
                    // P0-1：周期内排空积压（旧的"每周期只发一批"是上行 20 条/s
                    // 天花板的根因）。排空逻辑见 `drain_pending`。
                    let sent = self.drain_pending(&hb, false).await;
                    if sent > 0 {
                        tracing::debug!("mqtt publish cycle drained {} points", sent);
                    }
                    // 报警 outbox 回放/重试：断网恢复后即使数据队列为空也在此补发。
                    self.drain_alarm_outbox(&hb).await;
                    // 每 10 个发布周期清理一次已确认的 outbox 记录（>1小时）
                    cleanup_counter += 1;
                    if cleanup_counter >= 10 {
                        cleanup_counter = 0;
                        self.cleanup_outbox(3_600_000).await;
                        // F2: 限制未 ACK 消息数量，防止断网期间 outbox 无限增长
                        // Bug 169: COUNT+DELETE 是同步 SQLite 操作，直接在 tokio worker 上
                        // 执行会阻塞该 worker（与上方 A3 的 cleanup_outbox 处理方式对齐，
                        // 改走 spawn_blocking）。try_lock 拿不到锁说明另有任务在写，跳过即可。
                        // r71-OBX1：宽限窗口——broker 已收到但 PubAck 在途的行
                        // （`last_attempt_at` 较新）暂时保留，避免被立即删后 reconcile
                        // 永久 orphan。窗口必须跟随 `ack_timeout_secs`：固定 60s 在运维把
                        // 超时调大（如 120s）后小于单次在途时间，容量回收会把「已发出、
                        // PubAck 仍在途」的行物理删除。保持原口径的 6 倍余量（默认 10s → 60s）。
                        if let Some(outbox) = &self.outbox {
                            let outbox_clone = outbox.clone();
                            let grace_ms = self
                                .config
                                .ack_timeout_secs
                                .unwrap_or(10)
                                .saturating_mul(6)
                                .saturating_mul(1000);
                            let joined = tokio::task::spawn_blocking(move || {
                                // try_lock 拿不到锁说明另有任务在写，跳过本周期即可；
                                // 拿到锁后必须把 COUNT/DELETE 的错误带出来，不能吞掉。
                                outbox_clone.try_lock().ok().map(|mut store| {
                                    let limit = store.max_pending();
                                    let outcome = if store.reject_new() {
                                        // 拒绝新数据：不在后台淘汰旧行，由 persist 直接拒收新行
                                        Ok(0)
                                    } else {
                                        store.enforce_pending_limit("mqtt", limit, Some(grace_ms))
                                    };
                                    (limit, outcome)
                                })
                            })
                            .await;
                            match joined {
                                Ok(Some((limit, outcome))) => {
                                    report_pending_limit_outcome(Some(outcome), &self.metrics, limit)
                                }
                                Ok(None) => {
                                    report_pending_limit_outcome(None, &self.metrics, 0)
                                }
                                Err(e) => {
                                    self.metrics.inc_mqtt_outbox_cleanup_failed();
                                    tracing::warn!(
                                        "mqtt: enforce_pending_limit task failed: {}",
                                        e
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        tracing::info!("mqtt publish loop stopped");
    }

    /// P0-1：在单个发布周期内排空 MQTT 上行积压。
    ///
    /// 旧实现每 `publish_interval`（默认 5s）只发**一批**（上限 100 条），
    /// 上行吞吐被硬锁在 100 / 5s = 20 条/s。本方法在周期内连续发布，直到
    /// 队列排空 / 发布失败 / 达到批次数上界。
    ///
    /// 退出条件与语义：
    /// - `Sent(n)`：本批成功，继续排空；
    /// - `Throttled { wait_ms }`：令牌桶额度不足，退避 `wait_ms` 后重试
    ///   （退避期间仍监听关停，避免拖住优雅停机）；
    /// - `Empty`：队列已空，本轮结束；
    /// - `Busy`：串行发布锁被 outbox replay 占用，本轮结束，把机会让给它；
    /// - `Failed`：断路器打开 / 网络错误 / PubAck 超时，本轮结束，等下个周期。
    ///
    /// 安全约束：
    /// - 每批之前检查 `stopping`，保证 80s 优雅停机宽限不被排空循环耗尽；
    /// - 批次数上界 `MAX_BATCHES_PER_CYCLE`，防止"生产 ≥ 消费"时单周期永不结束；
    /// - 每批之间 kick 心跳，防止排空耗时超过心跳超时被误判为死循环。
    async fn drain_pending(
        &self,
        hb: &crate::engine::monitor::heartbeat::Heartbeat,
        urgent_only: bool,
    ) -> usize {
        let mut sent_total = 0usize;
        for _ in 0..MAX_BATCHES_PER_CYCLE {
            if self.stopping.load(std::sync::atomic::Ordering::Relaxed) {
                break;
            }
            match self.publish_batch(urgent_only).await {
                BatchOutcome::Sent(n) => sent_total += n,
                BatchOutcome::Throttled { wait_ms } => {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                        _ = wait_shutdown(&self.shutdown, &self.stopping) => break,
                    }
                }
                BatchOutcome::Empty | BatchOutcome::Busy | BatchOutcome::Failed => break,
            }
            hb.kick();
        }
        sent_total
    }

    /// T2.2: 清理已确认且过期的 outbox 记录（周期调用）
    pub async fn cleanup_outbox(&self, older_than_ms: i64) {
        if let Some(outbox) = &self.outbox {
            // A3: cleanup_acked 放到 spawn_blocking，避免大量 DELETE 阻塞 tokio runtime
            let outbox_clone = outbox.clone();
            let join_handle = tokio::task::spawn_blocking(move || {
                outbox_clone.blocking_lock().cleanup_acked(older_than_ms)
            });
            match join_handle.await {
                Ok(Ok(n)) if n > 0 => tracing::info!("outbox cleaned {} acked records", n),
                Ok(Ok(_)) => {}
                Ok(Err(e)) => tracing::warn!("outbox cleanup failed: {}", e),
                Err(e) => tracing::error!("outbox cleanup spawn_blocking join failed: {}", e),
            }
        }
    }

    /// 直接发布原始消息到指定 topic（供报警引擎等非数据流场景使用）
    ///
    /// QoS=AtLeastOnce，不保留。失败返回 false，不重试（报警允许偶尔丢失）。
    ///
    /// tracing: 原始消息发布 span（topic 通过 Debug 自动记录），tracing feature off 时 cfg_attr 剥离为零成本。
    #[cfg_attr(
        feature = "tracing",
        tracing::instrument(skip(self, payload), level = "debug")
    )]
    pub async fn publish_raw(&self, topic: &str, payload: Vec<u8>) -> bool {
        if !self.is_connected() {
            tracing::debug!("mqtt publish_raw skipped: not connected");
            return false;
        }
        // Bug 132: 检查断路器——熔断期间拒绝发布，避免 burst 流量绕过
        // publish_batch 的冷却保护。原实现 publish_raw 总是尝试发布，
        // 与 publish_batch 行为不一致（后者有断路器检查）。
        if self.is_circuit_open() {
            tracing::debug!("mqtt publish_raw skipped: circuit open");
            return false;
        }
        // P1-4 修复：publish_raw 也走 publish_semaphore + 登记 pending_ack 槽位。
        // 原实现绕过登记，其 PubAck 到达时会被事件循环 pop_front 偷走——
        // 误 signal FIFO 头部（其它批次的真实 ack 槽位），导致 publish_batch
        // 以为数据已确认而从队列删除，造成数据丢失。try_acquire 保持报警
        // 路径非阻塞：常规发布在飞时本次报警直接丢弃（报警语义允许丢失）。
        let _permit = match self.publish_semaphore.try_acquire() {
            Ok(p) => p,
            Err(_) => {
                tracing::debug!("mqtt publish_raw skipped: publish in flight");
                return false;
            }
        };
        let qos = qos_from_u8(self.config.qos);
        if !qos_needs_ack(qos) {
            // QoS0：不登记槽位（无确认事件），发布成功即视为已发出。
            return match self.client.publish(topic, qos, false, payload).await {
                Ok(_) => true,
                Err(e) => {
                    tracing::warn!("mqtt publish_raw (qos0) to {} failed: {}", topic, e);
                    self.metrics.inc_mqtt_publish(false);
                    self.record_circuit_failure();
                    false
                }
            };
        }
        let ack_id = next_ack_id(&self.ack_id_gen);
        let (tx, _rx) = oneshot::channel();
        self.pending_ack.lock().push_back(PendingAckSlot {
            ack_id,
            data_id: 0, // 非队列来源
            tx,
        });
        match self.client.publish(topic, qos, false, payload).await {
            Ok(_) => {
                // F9：publish_raw 的 rx 被丢弃，若 broker 一直不回确认，槽位会永久占住 FIFO 头部。
                // 到期按 ack_id 原子移除并计入 orphan（迟到的确认由事件循环对账消化）。
                let pending_ack = self.pending_ack.clone();
                let orphan_acks = self.orphan_acks.clone();
                let ack_timeout = Duration::from_secs(self.config.ack_timeout_secs.unwrap_or(10));
                tokio::spawn(async move {
                    tokio::time::sleep(ack_timeout).await;
                    if remove_slot_and_count_orphan(&pending_ack, &orphan_acks, ack_id) {
                        tracing::warn!(
                            ack_id,
                            "mqtt publish_raw ack timeout, slot reclaimed as orphan"
                        );
                    }
                });
                true
            }
            Err(e) => {
                // publish 调用本身失败：消息未入 rumqttc 队列，不会有
                // PubAck 到达——只移除槽位，不递增孤儿计数。
                remove_slot_by_ack_id(&self.pending_ack, ack_id);
                // r50-MQTT1 修复：原实现注释承诺"递增失败计数（由 eventloop 统计）"
                // 但代码只打 warn、未调 record_circuit_failure / inc_mqtt_publish(false)。
                // 这会导致：
                //   1) publish_raw 连续失败永不触发断路器——故障 broker 下报警
                //      流量绕开发布冷却保护，反复对故障端点施压；
                //   2) mqtt_publish{ok=false} 指标对 publish_raw 路径全盲，
                //      运维告警 / 仪表盘失真。
                // 修复：与 publish_batch 失败路径（publish.rs:234 / 220）一致，
                // 失败时调 record_circuit_failure + inc_mqtt_publish(false)。
                // 注：reset_circuit_failures 由 publish_batch 半开成功路径管理，
                // 本路径不重置——避免报警等旁路流量频繁成功/失败掩盖 publish_batch 失败累计。
                tracing::warn!("mqtt publish_raw to {} failed: {}", topic, e);
                self.metrics.inc_mqtt_publish(false);
                self.record_circuit_failure();
                false
            }
        }
    }
}

/// 重连退避延迟（秒）——**ConnAck 被拒与普通断线重连共用同一口径**。
///
/// 统一走 [`ReconnectBackoffConfig::delay_secs`]（叠加配置的 `jitter_ratio`，
/// MQTT 默认 0.4），`jitter_ratio=0.0` 时结果仍等于基准，不改变既有重连节奏。
/// 历史缺陷：ConnAck 被拒分支单独用了无抖动的 `base_delay_secs`，把运维配置完全忽略，
/// 多网关对同一 broker 同步重试会形成惊群，违背本项目「退避重试须加随机抖动」的约定。
fn reconnect_delay_secs(cfg: &ReconnectBackoffConfig, attempt: u32, rand01: f64) -> f64 {
    cfg.delay_secs(attempt, rand01)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod pending_limit_tests {
    use super::*;
    use crate::engine::error::GatewayError;
    use crate::engine::metrics::Metrics;
    use std::sync::atomic::Ordering;

    /// 清理失败与容量删除都必须计数：旧实现 `let _ =` 把两者一起吞掉。
    #[test]
    fn cleanup_outcome_is_counted_not_swallowed() {
        let m = Metrics::new();
        report_pending_limit_outcome(Some(Ok(7)), &m, MAX_MQTT_OUTBOX_PENDING);
        report_pending_limit_outcome(Some(Ok(0)), &m, MAX_MQTT_OUTBOX_PENDING);
        report_pending_limit_outcome(
            Some(Err(GatewayError::Queue("db busy".into()))),
            &m,
            MAX_MQTT_OUTBOX_PENDING,
        );
        report_pending_limit_outcome(None, &m, MAX_MQTT_OUTBOX_PENDING);
        assert_eq!(
            m.mqtt.outbox_dropped.load(Ordering::Relaxed),
            7,
            "按上限删除的 pending 行数必须计入 outbox_dropped"
        );
        assert_eq!(
            m.mqtt.outbox_cleanup_failed.load(Ordering::Relaxed),
            1,
            "COUNT/DELETE 失败必须计入 cleanup_failed"
        );
    }
}
