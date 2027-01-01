//! 配置热重载主流程与总线重建：prepare → persist → commit。
//!
//! 从 `gateway.rs` 拆出（C24 行数预算），行为不变。
//!
//! # 全量配置重载契约（输入 / 输出 / 不变量）
//!
//! 本文件是「全量配置重载」的唯一编排入口；调度点位重载的细节契约见
//! `crate::south::scheduler::reload`，两者分工固定如下：
//! - 本层：比较整份 `GatewayConfig`，编排总线 / 点位 / MQTT / Webhook / NTP /
//!   虚拟点位 / 上报策略的差异应用，并持有 `reload_lock` 串行化整次重载；
//! - 调度层：只负责点位分组差异与采集组重建，不理解配置分节，也不写盘。
//!
//! ## 输入契约
//! - `old` / `new`：当前生效配置与目标配置；各分节仅按 `old != new` 增量应用。
//! - `expanded_points`：按 `new` 展开后的**全量启用点位**（含模板展开结果），
//!   不是仅 `new.points` 里的静态点位。
//! - `persist`（仅 [`GatewayRuntime::apply_config_transaction`]）：落盘闭包。
//!   仅在 prepare 成功后调用一次，且严格位于 commit 之前。
//!
//! ## 输出契约
//! - 成功：`Vec<String>` 逐条记录本次在线应用的分节（未变更时为空列表）。
//! - 失败：[`ConfigApplyError`] 的阶段语义固定——
//!   - `Prepare`：校验 / 预构建失败，磁盘与运行态均未改动，`persist` 不会被调用；
//!   - `Persist`：落盘失败，运行态未改动（prepare 产物随 Drop 清理）；
//!   - `Commit`：仅串口交接可能失败，已按旧配置自愈回滚并返回错误。
//!
//! ## 不变量（由 `gateway-core/tests/reload_contract.rs` 与下方单测锁定）
//! 1. `prepare_reload` 零运行态副作用：失败时总线表、collector、点位、报警阈值均保持原样。
//! 2. `persist` 严格位于 prepare 与 commit 之间：落盘时运行态仍是旧配置，落盘成功后
//!    才执行内存交换，不会出现「磁盘已新、运行态仍旧」或反向的中间态。
//! 3. `commit_reload` 的提交顺序固定：报警主题 → 总线 → 点位（含 `alarm_points` 报警阈值
//!    快照）→ MQTT → Webhook → 报警扇出 → 报文元数据 → NTP → 虚拟点位 → 上报策略。
//! 4. 全量重载不得解除已暂停总线；报警阈值快照必须使用调度层提供的
//!    `alarm_points()`（含暂停总线点位），不得使用过滤后的调度点位集。
//! 5. `reload_expanded_points` 不写盘，仅刷新调度点位、报警阈值与 MQTT 报文字段快照。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::config::{BusConfig, GatewayConfig, MqttConfig, PointConfig};
use crate::engine::error::{GatewayError, GatewayResult};
use crate::north::mqtt::MqttClient;
use crate::south::bus::BusManager;
use crate::south::protocol::Collector;

use super::reload_plan::{
    BusReloadPlan, ConfigApplyError, PreparedMqtt, PreparedWebhook, ReloadPlan, SerialReopen,
};
use super::{should_force_rebuild, GatewayRuntime};

impl GatewayRuntime {
    /// 热更新配置：prepare + commit（不落盘，供非写盘路径/兼容调用）。
    ///
    /// 返回应用说明列表（供 API 响应展示）。
    /// 通过 `reload_lock` 保证同一时刻只有一个 reload 在执行。
    ///
    /// 失败时返回 `Err`，且运行态保证与旧配置一致（prepare 零副作用；
    /// 串口交接失败会恢复旧口并重建受影响采集组）。
    pub async fn reload_config(
        &self,
        old: &GatewayConfig,
        new: &GatewayConfig,
        expanded_points: Vec<PointConfig>,
    ) -> GatewayResult<Vec<String>> {
        let plan = self.prepare_reload(old, new, expanded_points).await?;
        self.commit_reload(plan).await
    }

    /// 模板等“配置外展开源”变更后，按重新展开的启用点位刷新采集调度与 MQTT 点位元数据。
    ///
    /// 不写盘 `config.json`（模板文件由模板管理器单独保存）。与配置热重载共用
    /// `reload_lock`，保证与并发配置保存串行。
    pub async fn reload_expanded_points(
        &self,
        expanded_points: Vec<PointConfig>,
    ) -> GatewayResult<Vec<String>> {
        let _lock = self.reload_lock.clone().lock_owned().await;
        let available: HashSet<String> = self.scheduler.collectors().keys().cloned().collect();
        let meta_points = expanded_points.clone();
        let plan = self
            .scheduler
            .prepare_points_reload(expanded_points, &HashSet::new(), &available)
            .await
            .map_err(GatewayError::Config)?;
        if let Some(state) = &self.alarm_state {
            state.update_points(meta_points.clone());
        }
        self.scheduler.commit_points_reload(plan).await;
        // 模板点位展开变化后刷新 MQTT 报文的测点名/单位快照
        if let Some(client) = self.mqtt.lock().as_ref() {
            client.refresh_payload_points(&meta_points);
        }
        Ok(vec!["points reloaded online (template change)".to_string()])
    }

    /// ROI-12：事务式热更新——`prepare`（可失败，零副作用）→ `persist`（落盘）
    /// → `commit`（内存交换；串口交接失败会自愈回滚）。
    ///
    /// 落盘失败时计划直接被丢弃：预建的总线 task 中止、预连 MQTT 客户端关停，
    /// 磁盘与运行态都保持旧配置，不会出现「磁盘已新、运行态仍旧」的中间态。
    pub async fn apply_config_transaction(
        &self,
        old: &GatewayConfig,
        new: &GatewayConfig,
        expanded_points: Vec<PointConfig>,
        persist: Box<dyn FnOnce() -> Result<(), String> + Send + 'static>,
    ) -> Result<Vec<String>, ConfigApplyError> {
        let plan = self
            .prepare_reload(old, new, expanded_points)
            .await
            .map_err(ConfigApplyError::Prepare)?;
        // 落盘失败：plan 在此 drop，运行态零改动（prepare 不产生任何副作用）。
        // ROI-10：落盘是同步文件 I/O（含 secrets 重新加密），必须移出 tokio worker——
        // 直接在 async 上下文里跑会占住一个 worker 线程，保存配置期间拖慢采集与北向。
        tokio::task::spawn_blocking(persist)
            .await
            .map_err(|e| ConfigApplyError::Persist(format!("config save task failed: {e}")))?
            .map_err(ConfigApplyError::Persist)?;
        self.commit_reload(plan)
            .await
            .map_err(ConfigApplyError::Commit)
    }

    /// 阶段 1：构建热重载计划（**零运行态副作用**）。
    ///
    /// - TCP 总线的新 manager/collector 在此建好但不上岗；
    /// - 串口总线只登记，commit 时才 close 旧口 → open 新口（端口独占）；
    /// - MQTT 新客户端在此创建（后台异步连接/自动重连）但尚未 start；
    /// - 点位分组差异在此算好并校验 collector 齐全。
    pub async fn prepare_reload(
        &self,
        old: &GatewayConfig,
        new: &GatewayConfig,
        expanded_points: Vec<PointConfig>,
    ) -> GatewayResult<ReloadPlan> {
        // 序列化 reload：guard 一直持有到 commit 结束，防止并发更新交叉。
        let lock = self.reload_lock.clone().lock_owned().await;

        let mut notes = Vec::new();
        let buses_changed = old.buses != new.buses;
        let mqtt_changed = old.mqtt != new.mqtt;
        let webhook_changed = old.webhook != new.webhook;
        let ntp_changed = old.ntp != new.ntp;
        let points_changed = old.points != new.points;
        let devices_changed = old.devices != new.devices;

        // 北向报文元数据（设备名/测点名/单位/可选字段开关）：
        // MQTT 客户端重建或点位/设备变化时都需要刷新，必须在 expanded_points 被 move 前计算。
        let payload_meta = if mqtt_changed || points_changed || devices_changed {
            Some(crate::north::payload::PayloadMeta::from_mqtt_config(
                new,
                &expanded_points,
            ))
        } else {
            None
        };
        // Webhook 报文元数据：配置变化（重建客户端）或点位/设备变化（刷新现有客户端）都需要。
        let webhook_payload_meta = if (webhook_changed || points_changed || devices_changed)
            && new.webhook.as_ref().is_some_and(|w| w.enabled)
        {
            new.webhook.as_ref().map(|wh| {
                crate::north::payload::PayloadMeta::from_webhook_config(new, wh, &expanded_points)
            })
        } else {
            None
        };

        // 1. 总线与点位：总线变更时先准备新 manager/collector，再按新总线集合校验点位组。
        let (buses, points) = if buses_changed {
            let bus_plan = self.prepare_buses(&old.buses, &new.buses)?;
            let available = bus_plan.available_buses();
            let points_plan = self
                .scheduler
                .prepare_points_reload(expanded_points, &bus_plan.changed, &available)
                .await
                .map_err(GatewayError::Config)?;
            notes.push(
                "buses reloaded online (serial ports reopened, collectors rebuilt)".to_string(),
            );
            (Some(bus_plan), Some(points_plan))
        } else if points_changed || devices_changed {
            let available: HashSet<String> = self.scheduler.collectors().keys().cloned().collect();
            let points_plan = self
                .scheduler
                .prepare_points_reload(expanded_points, &HashSet::new(), &available)
                .await
                .map_err(GatewayError::Config)?;
            notes.push("points reloaded online (incremental)".to_string());
            (None, Some(points_plan))
        } else {
            (None, None)
        };

        // 2. MQTT：只创建新客户端并启动后台重连事件循环，不在保存时强制等待 Broker
        //    可达；Broker 暂不可达时配置仍落盘生效，连接状态与最近错误由运行态体现。
        let (mqtt, alarm_topic, custom_alarm_topic) = if mqtt_changed {
            let prepared = self
                .prepare_mqtt(new.mqtt.clone(), payload_meta.clone())
                .await?;
            notes.push("mqtt reloaded online".to_string());
            (
                Some(prepared),
                Some(new.mqtt.topic.clone()),
                Some(new.mqtt.alarm_topic.clone()),
            )
        } else {
            (None, None, None)
        };

        // 2b. Webhook：启用/修改时预建客户端（打开 outbox，不注册 connector、不启动 run），
        // 停用/删除时只标记 disable；commit 阶段完成新旧切换。
        let webhook = if webhook_changed {
            match new.webhook.as_ref().filter(|w| w.enabled) {
                Some(wh_cfg) => {
                    let runtime = self.webhook_runtime.as_ref().ok_or_else(|| {
                        GatewayError::Config("webhook runtime not initialized".to_string())
                    })?;
                    let meta = webhook_payload_meta.clone().unwrap_or_default();
                    let client = runtime.prepare_client(wh_cfg, self.metrics.clone(), meta)?;
                    notes.push("webhook reloaded online".to_string());
                    Some(PreparedWebhook {
                        client: Some(client),
                        disable: false,
                    })
                }
                None => {
                    notes.push("webhook disabled by config".to_string());
                    Some(PreparedWebhook {
                        client: None,
                        disable: true,
                    })
                }
            }
        } else {
            None
        };

        // 3. NTP / 虚拟点位：纯规则替换，准备阶段只取快照。
        let ntp = if ntp_changed {
            notes.push("ntp config updated online".to_string());
            Some(new.ntp.clone().unwrap_or_default())
        } else {
            None
        };
        let virtual_points = if old.virtual_points != new.virtual_points {
            notes.push("virtual points reloaded online".to_string());
            Some(new.virtual_points.clone().unwrap_or_default())
        } else {
            None
        };
        // 上报策略引擎：全局默认策略或上报周期变化时热更新
        let policy_config = if old.reporting != new.reporting
            || old.mqtt.publish_interval != new.mqtt.publish_interval
        {
            Some((
                new.reporting.default_policy.clone(),
                new.mqtt.publish_interval,
            ))
        } else {
            None
        };

        Ok(ReloadPlan {
            _lock: lock,
            notes,
            buses,
            points,
            mqtt,
            webhook,
            webhook_payload_meta,
            alarm_topic,
            custom_alarm_topic,
            ntp,
            virtual_points,
            payload_meta,
            policy_config,
        })
    }

    /// 阶段 3：提交热重载（调用方必须已完成落盘）。
    ///
    /// 唯一可能失败的环节是**串口重新打开**：失败时恢复旧口与旧 collector，
    /// 并按旧点位重建受影响采集组，运行态回到本次提交前。
    pub async fn commit_reload(&self, plan: ReloadPlan) -> GatewayResult<Vec<String>> {
        let ReloadPlan {
            _lock,
            notes,
            buses,
            points,
            mqtt,
            webhook,
            webhook_payload_meta,
            alarm_topic,
            custom_alarm_topic,
            ntp,
            virtual_points,
            payload_meta,
            policy_config,
        } = plan;

        let mut points = points;
        if let Some(bus_plan) = buses {
            self.apply_bus_plan(bus_plan, &mut points).await?;
        }
        // 报警主题属于本次提交的一部分：必须在唯一可能失败的串口交接成功后再生效，
        // 否则 commit 失败回滚后运行态会残留新主题。
        if let Some(custom) = custom_alarm_topic {
            if let Some(state) = &self.alarm_state {
                state.set_alarm_topic(custom);
            }
        }
        if let Some(points_plan) = points.take() {
            if let Some(state) = &self.alarm_state {
                state.update_points(points_plan.alarm_points().to_vec());
            }
            self.scheduler.commit_points_reload(points_plan).await;
        }
        let mut alarm_publisher_dirty = false;
        if let Some(mut prepared) = mqtt {
            alarm_publisher_dirty = true;
            if prepared.disable {
                tracing::info!("mqtt disabled by config");
                let old = self.mqtt.lock().take();
                if let Some(old) = old {
                    old.stop().await;
                }
            } else if let Some(client) = prepared.client.take() {
                // 连接由新客户端的事件循环在后台异步建立并自动重连；
                // 此处启动发布循环并原子替换，旧客户端异步停。
                client.start();
                let old = self.mqtt.lock().replace(client);
                if let Some(old) = old {
                    old.stop().await;
                    tracing::info!("old mqtt client stopped after replacement");
                }
                tracing::info!(
                    "mqtt client reloaded (background connection; unreachable broker will auto-retry)"
                );
            }
        }
        if let Some(prepared_webhook) = webhook {
            alarm_publisher_dirty = true;
            if let Some(runtime) = &self.webhook_runtime {
                if prepared_webhook.disable {
                    tracing::info!("webhook disabled by config");
                } else {
                    tracing::info!("webhook client reloaded online");
                }
                runtime.replace(prepared_webhook.client).await;
            } else if prepared_webhook.disable {
                tracing::info!("webhook disabled by config (runtime not initialized)");
            } else {
                tracing::warn!(
                    "webhook runtime not initialized; prepared webhook client dropped without applying"
                );
            }
        }
        if alarm_publisher_dirty {
            self.refresh_alarm_publisher(alarm_topic.as_deref());
        }
        // 点位/设备/格式变化但 MQTT 客户端未重建（或重建后同批刷新）时，
        // 把最新报文字段开关与名称/单位快照同步到当前客户端。
        if let Some(meta) = payload_meta {
            if let Some(state) = &self.alarm_state {
                state.set_gateway_id(&meta.gateway_id);
            }
            if let Some(client) = self.mqtt.lock().as_ref() {
                client.set_payload_meta(meta);
            }
        }
        if let Some(meta) = webhook_payload_meta {
            if let Some(client) = self
                .webhook_runtime
                .as_ref()
                .and_then(|rt| rt.current_client())
            {
                client.set_payload_meta(meta);
            }
        }
        if let Some(config) = ntp {
            self.ntp.update_config(config);
        }
        if let Some(rules) = virtual_points {
            self.virtual_points.update_rules(rules);
        }
        if let Some((default_policy, publish_interval)) = policy_config {
            self.scheduler
                .configure_policy(default_policy, publish_interval);
        }

        // guard 在函数结束时释放。
        drop(_lock);
        Ok(notes)
    }

    /// 按当前实时 MQTT / Webhook 客户端重新组合报警扇出，并同步主题前缀。
    fn refresh_alarm_publisher(&self, topic: Option<&str>) {
        let Some(state) = &self.alarm_state else {
            return;
        };
        let mut publishers: Vec<Arc<dyn crate::engine::ports::AlarmPublisher>> = Vec::new();
        if let Some(mqtt) = self.mqtt.lock().as_ref() {
            publishers.push(mqtt.clone() as Arc<dyn crate::engine::ports::AlarmPublisher>);
        }
        if let Some(webhook) = self
            .webhook_runtime
            .as_ref()
            .and_then(|rt| rt.current_client())
        {
            publishers.push(webhook as Arc<dyn crate::engine::ports::AlarmPublisher>);
        }
        state.update_publisher(
            crate::north::alarm_fanout::FanoutAlarmPublisher::compose(publishers),
            topic,
        );
    }

    /// 构建总线重载计划：TCP 总线直接建好 manager/collector，串口只登记待 commit 交接。
    pub(super) fn prepare_buses(
        &self,
        old_buses: &[BusConfig],
        new_buses: &[BusConfig],
    ) -> GatewayResult<BusReloadPlan> {
        let old_bus_map: HashMap<&str, &BusConfig> = old_buses
            .iter()
            .map(|b| (b.port_name.as_str(), b))
            .collect();
        let old_collectors = self.scheduler.collectors();
        let old_managers = self.bus_managers.lock().clone();

        let mut new_managers: HashMap<String, Arc<BusManager>> = HashMap::new();
        let mut new_collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
        let mut serial: Vec<SerialReopen> = Vec::new();
        let mut changed: HashSet<String> = HashSet::new();

        for bus_cfg in new_buses {
            let name = bus_cfg.port_name.clone();
            let old_cfg = old_bus_map.get(name.as_str()).copied();
            let is_changed = old_cfg.map(|old| old != bus_cfg).unwrap_or(true);

            if !is_changed {
                if let Some(mgr) = old_managers.get(&name) {
                    new_managers.insert(name.clone(), mgr.clone());
                }
                if let Some(col) = old_collectors.get(&name) {
                    new_collectors.insert(name, col.clone());
                }
                continue;
            }

            // 协议必须已注册：否则点位组会因缺 collector 而静默消失。
            if !self.protocol_registry.supports(&bus_cfg.protocol) {
                return Err(GatewayError::Config(format!(
                    "bus {} 建链失败：{}",
                    name,
                    crate::domain::protocol_error_message(&bus_cfg.protocol)
                )));
            }

            if bus_cfg.tcp_addr.is_some() {
                // TCP 不占独占资源，prepare 阶段即可建好（未上岗不产生业务流量）。
                let bus = Arc::new(BusManager::spawn(bus_cfg, None, self.metrics.clone()));
                let collector = self
                    .protocol_registry
                    .create(&bus_cfg.protocol, &name, bus.clone(), self.metrics.clone())
                    .ok_or_else(|| {
                        GatewayError::Config(format!("bus {} 建链失败：collector 未创建", name))
                    })?;
                new_managers.insert(name.clone(), bus);
                new_collectors.insert(name.clone(), collector);
            } else {
                serial.push(SerialReopen {
                    cfg: bus_cfg.clone(),
                    old_cfg: old_cfg.cloned(),
                });
            }
            changed.insert(name);
        }

        Ok(BusReloadPlan {
            new_managers,
            new_collectors,
            serial,
            changed,
        })
    }

    /// 提交总线计划：串口先关旧口再开新口（失败恢复旧口），最后原子交换 manager/collector。
    pub(super) async fn apply_bus_plan(
        &self,
        plan: BusReloadPlan,
        points_plan: &mut Option<crate::south::scheduler::PointsReloadPlan>,
    ) -> GatewayResult<()> {
        let BusReloadPlan {
            mut new_managers,
            mut new_collectors,
            serial,
            changed,
        } = plan;

        let mut closed: Vec<(String, BusConfig)> = Vec::new();
        let mut opened: Vec<(String, Arc<BusManager>, Arc<dyn Collector>)> = Vec::new();

        for item in serial {
            let name = item.cfg.port_name.clone();
            // 串口独占：必须等旧 task 真正退出（端口释放）后再开新口。
            // 先把 Arc 从锁里取出并释放 guard，再 await —— 避免 MutexGuard 跨 await 点。
            let old = { self.bus_managers.lock().get(&name).cloned() };
            if let Some(old) = old {
                old.close_task(std::time::Duration::from_millis(300)).await;
            }
            if let Some(old_cfg) = &item.old_cfg {
                closed.push((name.clone(), old_cfg.clone()));
            }
            match self.serial_mgr.open_bus(&item.cfg) {
                Ok(handle) => {
                    let bus = Arc::new(BusManager::spawn(
                        &item.cfg,
                        Some(handle),
                        self.metrics.clone(),
                    ));
                    let Some(collector) = self.protocol_registry.create(
                        &item.cfg.protocol,
                        &name,
                        bus.clone(),
                        self.metrics.clone(),
                    ) else {
                        // collector 创建失败：与打开失败走同一回滚路径，先释放本次及之前
                        // 已打开的新串口任务，再按旧配置恢复，避免已关旧口的总线彻底失联。
                        tracing::error!(
                            "commit_reload: failed to create collector for bus {} ({}), restoring previous config",
                            name,
                            item.cfg.protocol
                        );
                        bus.close_task(std::time::Duration::from_millis(300)).await;
                        for (_, b, _) in opened.drain(..) {
                            b.close_task(std::time::Duration::from_millis(300)).await;
                        }
                        if let Some(p) = points_plan.as_mut() {
                            p.release_permit();
                        }
                        self.restore_serial_buses(&closed).await;
                        return Err(GatewayError::Config(format!(
                            "bus {} 建链失败：collector 未创建，配置未生效（运行态已恢复原配置）",
                            name
                        )));
                    };
                    opened.push((name, bus, collector));
                }
                Err(e) => {
                    tracing::error!(
                        "commit_reload: failed to open bus {} ({}), restoring previous config",
                        name,
                        e
                    );
                    // 之前已打开的新串口总线仍占着独占端口，必须先停掉并释放，
                    // 否则 restore_serial_buses 按旧配置重开这些总线时会在 Windows 上抢口失败。
                    for (_, bus, _) in opened.drain(..) {
                        bus.close_task(std::time::Duration::from_millis(300)).await;
                    }
                    // 回滚：重建入口要申请调度器 reload 信号量，先释放点位计划持有的 permit。
                    if let Some(p) = points_plan.as_mut() {
                        p.release_permit();
                    }
                    self.restore_serial_buses(&closed).await;
                    return Err(GatewayError::Config(format!(
                        "bus {} 打开失败，配置未生效（运行态已恢复原配置）：{}",
                        name, e
                    )));
                }
            }
        }

        for (name, bus, collector) in opened {
            new_managers.insert(name.clone(), bus);
            new_collectors.insert(name, collector);
        }

        // 原子交换：先换 manager 表，再换 collector 表（两者都由新集合完整覆盖）。
        let old_managers = {
            let mut guard = self.bus_managers.lock();
            std::mem::replace(&mut *guard, new_managers)
        };
        drop(old_managers);
        *self.scheduler.collectors_lock() = new_collectors;
        tracing::info!("commit_reload: {} changed buses applied", changed.len());
        Ok(())
    }

    /// 串口交接失败后的自愈：按旧配置重开总线、重建 collector，并重建受影响采集组。
    pub(super) async fn restore_serial_buses(&self, closed: &[(String, BusConfig)]) {
        for (name, cfg) in closed {
            match self.serial_mgr.open_bus(cfg) {
                Ok(handle) => {
                    let bus = Arc::new(BusManager::spawn(cfg, Some(handle), self.metrics.clone()));
                    if let Some(collector) = self.protocol_registry.create(
                        &cfg.protocol,
                        name,
                        bus.clone(),
                        self.metrics.clone(),
                    ) {
                        self.scheduler
                            .collectors_lock()
                            .insert(name.clone(), collector);
                    }
                    self.bus_managers.lock().insert(name.clone(), bus);
                }
                Err(e) => tracing::error!(
                    "restore_serial_buses: failed to reopen bus {} with previous config: {}",
                    name,
                    e
                ),
            }
        }
        // 旧采集组仍持有已关闭的旧 collector，按当前点位强制重建这些总线的组。
        let force: HashSet<String> = closed.iter().map(|(name, _)| name.clone()).collect();
        if !force.is_empty() {
            let points = self.scheduler.points();
            if let Err(e) = self
                .scheduler
                .reload_points_incremental(points, &force)
                .await
            {
                tracing::error!("restore_serial_buses: rebuild groups failed: {}", e);
            }
        }
    }

    /// 强制重建串口总线（供自愈 `ResetSerial` 动作复用，不新增旁路恢复逻辑）。
    ///
    /// 与配置热重载共用 [`GatewayRuntime::reload_buses`] 的重建路径：重新打开**串口**
    /// 总线（`tcp_addr` 为空）、替换 BusManager 与 collector，并重建受影响采集组；
    /// TCP 总线不受影响。走 `reload_lock` 串行化，避免与并发配置重载冲突。
    ///
    /// `only` 为 `Some(port_name)` 时**只重建该总线**（自愈按异常总线定向恢复，
    /// 避免一条总线异常时把所有正常串口总线一并重开）；`None` 重建全部串口总线。
    ///
    /// 返回实际重建的串口总线数量。`buses`/`points` 由调用方传入当前生效配置，
    /// 使 `GatewayRuntime` 无需反向依赖 `AppState`。
    /// 采集组重建失败时返回 `Err`（manager/collector 已部分替换，需由调用方上报）。
    pub async fn reset_serial_buses(
        &self,
        buses: &[BusConfig],
        points: &[PointConfig],
        only: Option<&str>,
    ) -> GatewayResult<usize> {
        let _guard = self.reload_lock.lock().await;
        self.reload_buses(buses, buses, points, true, only).await
    }

    /// 重建总线：先构建新 managers/collectors，再原子替换旧的。
    ///
    /// `force_serial` 为真时，**串口**总线（无论配置是否变化）都被强制重建
    /// （自愈 `ResetSerial` 用）；为假时仅重建配置发生变化的 bus（配置热重载用）。
    /// `force_only` 进一步限定强制重建的总线名（`None` = 全部串口总线）。
    /// 构建过程中即使部分 bus 打开失败，已打开的 bus 仍会被采用；
    /// 旧 managers 在新的构建完成后才 drop，保证采集不中断。返回被重建的 bus 数量。
    /// 采集组重建失败时返回 `Err`（managers 已替换完成，数量信息不再可靠）。
    async fn reload_buses(
        &self,
        old_buses: &[BusConfig],
        new_buses: &[BusConfig],
        points: &[PointConfig],
        force_serial: bool,
        force_only: Option<&str>,
    ) -> GatewayResult<usize> {
        use std::collections::HashSet;

        let old_bus_map: HashMap<&str, &BusConfig> = old_buses
            .iter()
            .map(|b| (b.port_name.as_str(), b))
            .collect();
        let old_collectors = self.scheduler.collectors();
        let old_managers = self.bus_managers.lock().clone();

        let mut new_managers: HashMap<String, Arc<BusManager>> = HashMap::new();
        let mut all_collectors: HashMap<String, Arc<dyn Collector>> = HashMap::new();
        let mut changed_buses: HashSet<String> = HashSet::new();

        for bus_cfg in new_buses {
            let name = &bus_cfg.port_name;
            // 强制重建仅作用于串口总线（tcp_addr 为空），TCP 总线不因 ResetSerial 被无谓重启；
            // force_only 进一步把强制重建限定到自愈判定的那条异常总线。
            let forced = should_force_rebuild(bus_cfg, force_serial, force_only);
            let changed = forced
                || old_bus_map
                    .get(name.as_str())
                    .map(|old| **old != *bus_cfg)
                    .unwrap_or(true);

            if changed {
                let serial_opt = if bus_cfg.tcp_addr.is_some() {
                    None
                } else {
                    // P0-8：串口是独占资源，必须先关闭旧 BusManager task 并等待端口释放，
                    // 再打开新口（与 apply_bus_plan 同一交接口径）。旧实现直接 open_bus
                    // 会让旧 task 继续占口：Windows 下必然失败（自愈 ResetSerial 恒失败），
                    // Linux 下新旧任务短暂并行收发。
                    if let Some(old) = old_managers.get(name) {
                        old.close_task(std::time::Duration::from_millis(300)).await;
                    }
                    match self.serial_mgr.open_bus(bus_cfg) {
                        Ok(s) => Some(s),
                        Err(e) => {
                            tracing::error!(
                                "reload_buses: failed to open bus {} ({}); attempting rollback to previous config",
                                bus_cfg.port_name,
                                e
                            );
                            // 旧口已被关闭：先尝试按旧配置重新打开并重建 collector，
                            // 避免「重建失败 + 旧口已关」把该总线彻底打瘫。
                            if let Some(old_cfg) = old_bus_map.get(name.as_str()).copied() {
                                if let Ok(handle) = self.serial_mgr.open_bus(old_cfg) {
                                    let bus = Arc::new(BusManager::spawn(
                                        old_cfg,
                                        Some(handle),
                                        self.metrics.clone(),
                                    ));
                                    if let Some(collector) = self.protocol_registry.create(
                                        &old_cfg.protocol,
                                        name,
                                        bus.clone(),
                                        self.metrics.clone(),
                                    ) {
                                        new_managers.insert(name.clone(), bus);
                                        all_collectors.insert(name.clone(), collector);
                                        // 回滚重建了 BusManager/collector，必须重建采集组，
                                        // 否则组内仍持有已 close_task 的旧 manager，总线永久 BusClosed。
                                        changed_buses.insert(name.clone());
                                        continue;
                                    }
                                }
                            }
                            // 回滚也失败：保留旧 manager/collector 引用（等价本次重建未生效），
                            // 并跳过 changed_buses 计数，避免误报已重建。
                            if let Some(mgr) = old_managers.get(name) {
                                new_managers.insert(name.clone(), mgr.clone());
                            }
                            if let Some(col) = old_collectors.get(name) {
                                all_collectors.insert(name.clone(), col.clone());
                            }
                            continue;
                        }
                    }
                };
                let bus = Arc::new(BusManager::spawn(bus_cfg, serial_opt, self.metrics.clone()));
                new_managers.insert(bus.name().to_string(), bus.clone());

                if let Some(collector) = self.protocol_registry.create(
                    &bus_cfg.protocol,
                    &bus_cfg.port_name,
                    bus,
                    self.metrics.clone(),
                ) {
                    all_collectors.insert(bus_cfg.port_name.clone(), collector);
                } else {
                    // P0-2：registry 返回 None 既可能是协议拼错，也可能是该协议已被
                    // 当前发行 SKU 裁剪（含退役观察）。给出可操作的统一错误信息，
                    // 避免现场把「裁剪」误判为「网关不支持」。
                    tracing::error!(
                        "bus {} 建链失败：{}",
                        bus_cfg.port_name,
                        crate::domain::protocol_error_message(&bus_cfg.protocol)
                    );
                }
                changed_buses.insert(name.clone());
            } else {
                if let Some(mgr) = old_managers.get(name) {
                    new_managers.insert(name.clone(), mgr.clone());
                }
                if let Some(col) = old_collectors.get(name) {
                    all_collectors.insert(name.clone(), col.clone());
                }
            }
        }

        let old_managers = {
            let mut guard = self.bus_managers.lock();
            std::mem::replace(&mut *guard, new_managers)
        };
        drop(old_managers);
        tracing::info!(
            "reload_buses: {} changed, {} unchanged, managers swapped",
            changed_buses.len(),
            new_buses.len().saturating_sub(changed_buses.len())
        );

        *self.scheduler.collectors_lock() = all_collectors;

        self.scheduler
            .reload_points_incremental(points.to_vec(), &changed_buses)
            .await
            .map_err(GatewayError::Config)?;

        Ok(changed_buses.len())
    }

    /// 准备 MQTT 客户端：创建新客户端，连接由事件循环在后台异步建立并自动重连。
    ///
    /// 方案 2：保存时不再强制等待 Broker 可达（也不因暂不可达拒绝保存）；
    /// 配置字段与 broker 地址合法性仍由 `MqttClient::new` 校验。新客户端**不 start**，
    /// 由 commit 原子替换后再启动发布循环；连接状态与最近错误由运行态接口上报。
    async fn prepare_mqtt(
        &self,
        mqtt_config: MqttConfig,
        payload_meta: Option<crate::north::payload::PayloadMeta>,
    ) -> GatewayResult<PreparedMqtt> {
        if !mqtt_config.enabled {
            return Ok(PreparedMqtt {
                client: None,
                disable: true,
            });
        }

        // S1: 加载设备证书（与启动时同一路径，跨平台化避免硬编码 Linux 路径）
        let cert_dir = std::path::Path::new(crate::shared::default_cert_dir());
        let reload_cert = {
            // Bug r11-CERT8 (fix): 注入 metrics 用于 Windows ACL 加固失败计数。
            // 非 Windows 平台该指标永远为 0（仅 error 路径递增），保留无害。
            let cm = crate::crypto::cert::CertManager::new(
                cert_dir.join("gateway.pem").as_path(),
                cert_dir.join("gateway_key.pem").as_path(),
            )
            .with_metrics(self.metrics.clone());
            cm.get_or_create().ok()
        };

        // MqttClient::new() 已校验 broker 地址/传输配置并 spawn 事件循环；
        // 连接失败会在事件循环内退避重试，不再阻塞保存请求等待 ConnAck。
        let new_client = MqttClient::new(
            mqtt_config,
            self.queue.clone(),
            Some(crate::shared::default_outbox_db()),
            reload_cert,
            self.metrics.clone(),
        )?;
        let new_client = Arc::new(new_client);
        // 批次 B：MQTT 热重载重建客户端后必须重新注入转换引擎，
        // 否则新客户端 payload 丢失 enum 标签（value_text）。
        // 注入最新报文元数据（网关标识 / 可选字段开关 / 名称与单位）
        if let Some(meta) = payload_meta {
            new_client.set_payload_meta(meta);
        }
        // 热重载重建客户端时沿用已注入的反向控制写执行器（启动期由 bootstrap 注入）
        new_client.set_command_executor(self.mqtt_command_executor.read().clone());

        tracing::info!(
            "mqtt client prepared (broker={}); connection will be established in background",
            new_client.config().broker
        );

        Ok(PreparedMqtt {
            client: Some(new_client),
            disable: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// N14：Webhook 配置在线热重载——启用、替换、停用全链路；
    /// 验证 connector 注册、客户端/run 替换、旧客户端停止与报警扇出同步。
    #[tokio::test]
    async fn webhook_config_hot_reload_enables_replaces_and_disables() {
        use crate::config::WebhookConfig;
        use crate::engine::alarm::AlarmRuntimeState;
        use crate::north::webhook::WebhookRuntime;
        use crate::north::{NorthDispatcher, NorthFeed};

        let (tx, rx) = NorthFeed::channel(8);
        let dispatcher = NorthDispatcher::new(rx);
        let dir = tempfile::tempdir().expect("tempdir");
        let runtime = WebhookRuntime::new(dispatcher.clone(), dir.path().join("outbox.db"));
        let alarm_state = Arc::new(AlarmRuntimeState::new(
            Vec::new(),
            None,
            "gw/data",
            "gateway",
        ));
        let gateway = crate::runtime::gateway::test_support::gateway_runtime_with_webhook_for_test(
            alarm_state.clone(),
            runtime.clone(),
        );

        let old = GatewayConfig::default();
        let make = |url: &str, method: &str| GatewayConfig {
            webhook: Some(WebhookConfig {
                enabled: true,
                url: url.to_string(),
                method: method.to_string(),
                interval_ms: 20,
                timeout_secs: 1,
                ..Default::default()
            }),
            ..Default::default()
        };
        let first = make("http://127.0.0.1:9/hook-a", "POST");
        gateway
            .apply_config_transaction(&old, &first, Vec::new(), Box::new(|| Ok(())))
            .await
            .expect("enable webhook");
        let c1 = runtime.current_client().expect("client after enable");
        assert!(
            dispatcher
                .connector_status()
                .iter()
                .any(|c| c.name == "webhook" && c.enabled && c.connected),
            "启用后 dispatcher 应注册 webhook connector"
        );
        assert!(alarm_state.publisher().is_some(), "报警扇出应包含 webhook");

        let second = make("http://127.0.0.1:9/hook-b", "PUT");
        gateway
            .apply_config_transaction(&first, &second, Vec::new(), Box::new(|| Ok(())))
            .await
            .expect("replace webhook");
        let c2 = runtime.current_client().expect("client after replace");
        assert!(!Arc::ptr_eq(&c1, &c2), "应替换为新客户端");
        assert!(c1.is_stopping_set(), "旧客户端应停止");
        assert_eq!(
            dispatcher
                .connector_status()
                .iter()
                .filter(|c| c.name == "webhook")
                .count(),
            1,
            "同名 connector 应原地替换而非重复注册"
        );
        assert!(alarm_state.publisher().is_some());

        let mut disabled = second.clone();
        disabled.webhook = None;
        gateway
            .apply_config_transaction(&second, &disabled, Vec::new(), Box::new(|| Ok(())))
            .await
            .expect("disable webhook");
        assert!(runtime.current_client().is_none(), "停用后应无当前客户端");
        assert!(c2.is_stopping_set(), "停用后旧客户端应停止");
        assert!(
            !dispatcher
                .connector_status()
                .iter()
                .any(|c| c.name == "webhook"),
            "停用后应移除 connector"
        );
        assert!(
            alarm_state.publisher().is_none(),
            "无 MQTT 时报警扇出应清空"
        );

        runtime.shutdown().await;
        drop(tx);
    }

    /// 模板刷新/点位重载后必须同步更新报警引擎共享点位阈值，
    /// 否则告警引擎仍按启动期快照判断阈值。
    #[tokio::test]
    async fn reload_expanded_points_updates_alarm_state() {
        let alarm_state = Arc::new(crate::engine::alarm::AlarmRuntimeState::new(
            Vec::new(),
            None,
            "test/topic",
            "gateway",
        ));
        let runtime = crate::runtime::gateway::test_support::gateway_runtime_with_fake_bus_and_alarm_state_for_test(
            alarm_state.clone(),
        );
        let point = crate::config::PointConfig {
            id: "p1".into(),
            bus: "b1".into(),
            alarm_high: Some(42.0),
            ..Default::default()
        };
        runtime
            .reload_expanded_points(vec![point])
            .await
            .expect("points reload should succeed");
        let stored = alarm_state
            .point("p1")
            .expect("alarm state must be updated");
        assert_eq!(stored.alarm_high, Some(42.0));
    }

    /// 契约（跨层）：暂停总线期间执行全量配置重载 / 模板点位刷新时，
    /// 调度点位集继续排除暂停总线，但报警阈值快照必须保留暂停总线点位的最新阈值。
    ///
    /// 若全量重载误把过滤后的调度点位交给报警引擎，暂停总线点位会被清空，
    /// 恢复总线后报警阈值永久失效（历史缺陷回归钉子）。
    #[tokio::test]
    async fn full_reload_and_expanded_points_keep_paused_bus_alarm_thresholds() {
        let alarm_state = Arc::new(crate::engine::alarm::AlarmRuntimeState::new(
            Vec::new(),
            None,
            "test/topic",
            "gateway",
        ));
        let runtime = crate::runtime::gateway::test_support::gateway_runtime_with_fake_bus_and_alarm_state_for_test(
            alarm_state.clone(),
        );
        runtime.scheduler.start();
        let initial = runtime.scheduler.points();
        runtime
            .scheduler
            .pause_bus("b1", initial)
            .await
            .expect("pause b1");

        let old_point = crate::config::PointConfig {
            id: "p1".into(),
            bus: "b1".into(),
            protocol: "fake".into(),
            alarm_high: Some(10.0),
            ..Default::default()
        };
        let new_point = crate::config::PointConfig {
            alarm_high: Some(99.0),
            ..old_point.clone()
        };
        let old = GatewayConfig {
            points: vec![old_point],
            ..GatewayConfig::default()
        };
        let new = GatewayConfig {
            points: vec![new_point.clone()],
            ..GatewayConfig::default()
        };

        let notes = runtime
            .reload_config(&old, &new, vec![new_point.clone()])
            .await
            .expect("full reload should succeed");
        assert!(
            notes.iter().any(|n| n.contains("points reloaded online")),
            "全量重载应返回点位在线应用说明，实际: {notes:?}"
        );
        assert!(
            runtime.scheduler.is_bus_paused("b1"),
            "全量配置重载不得解除暂停总线"
        );
        assert!(
            runtime.scheduler.points().is_empty(),
            "暂停总线的点位不得重新进入调度"
        );
        assert_eq!(
            alarm_state
                .point("p1")
                .expect("alarm state must keep paused bus point")
                .alarm_high,
            Some(99.0),
            "报警阈值快照必须使用含暂停总线点位的 alarm_points()"
        );

        let refreshed = crate::config::PointConfig {
            alarm_high: Some(123.0),
            ..new_point
        };
        runtime
            .reload_expanded_points(vec![refreshed])
            .await
            .expect("expanded points reload should succeed");
        assert!(runtime.scheduler.is_bus_paused("b1"));
        assert!(runtime.scheduler.points().is_empty());
        assert_eq!(
            alarm_state
                .point("p1")
                .expect("alarm state must keep paused bus point after template reload")
                .alarm_high,
            Some(123.0)
        );

        runtime.scheduler.stop().await;
    }

    /// 方案 2：保存 MQTT 配置时不再强制等待 Broker 可达；Broker 不可达也要保存成功，
    /// 新客户端在后台自动重连，并把明确的连接失败原因记录到运行态。
    #[tokio::test]
    async fn mqtt_reload_accepts_unreachable_broker_and_records_last_error() {
        let runtime =
            crate::runtime::gateway::test_support::gateway_runtime_without_buses_for_test();
        let old = GatewayConfig::default();
        let new = GatewayConfig {
            mqtt: MqttConfig {
                enabled: true,
                broker: "tcp://127.0.0.1:1".into(),
                outbox_enabled: false,
                ..Default::default()
            },
            ..Default::default()
        };

        let started = std::time::Instant::now();
        let notes = runtime
            .apply_config_transaction(&old, &new, Vec::new(), Box::new(|| Ok(())))
            .await
            .expect("Broker 暂不可达时保存仍应成功");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "保存不应等待连接超时，实际耗时 {:?}",
            started.elapsed()
        );
        assert!(
            notes.iter().any(|n| n.contains("mqtt reloaded online")),
            "应返回 MQTT 在线重载说明，实际: {notes:?}"
        );

        let client = runtime.mqtt().expect("提交后应存在当前 MQTT 客户端");
        assert!(!client.is_connected(), "Broker 不可达时不应误报已连接");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while client.last_error().is_none() && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let err = client.last_error().expect("事件循环应记录连接失败原因");
        assert!(err.contains("MQTT 连接失败"), "错误原因应可读，实际: {err}");
        assert!(
            err.contains("127.0.0.1")
                || err.contains("10061")
                || err.contains("refused")
                || err.contains("拒绝"),
            "错误原因应包含具体失败信息，实际: {err}"
        );

        client.stop().await;
    }
}
