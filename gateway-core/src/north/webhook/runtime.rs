//! Webhook 运行通道管理器：统一管理当前客户端、run 循环句柄与 connector 注册。
//!
//! N14：Webhook 支持配置在线热重载——新客户端在 prepare 阶段创建（不启动 run），
//! commit 时先替换 NorthDispatcher 中的 connector，再停旧客户端并等待旧 run 退出，
//! 最后启动新 run 循环。这样新旧 run 不会并发 flush 同一 outbox，避免重复投递；
//! 停用/删除目标时移除 connector 并停掉当前 run。

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::{Mutex, RwLock};

use crate::config::WebhookConfig;
use crate::engine::error::{GatewayError, GatewayResult};
use crate::engine::metrics::Metrics;
use crate::engine::supervision::spawn_catch_unwind;
use crate::north::mqtt::outbox::OutboxStore;
use crate::north::payload::PayloadMeta;
use crate::north::{NorthConnector, NorthDispatcher};

use super::WebhookClient;

/// 热重载等待旧 run 循环退出的上限（其退出前 final flush 最多等 5s）。
const OLD_RUN_EXIT_WAIT: Duration = Duration::from_secs(10);

pub struct WebhookRuntime {
    dispatcher: Arc<NorthDispatcher>,
    outbox_path: PathBuf,
    /// 串行化 replace / shutdown，避免并发替换导致 run 句柄丢失或重复 flush。
    op_lock: tokio::sync::Mutex<()>,
    client: RwLock<Option<Arc<WebhookClient>>>,
    run: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl WebhookRuntime {
    pub fn new(dispatcher: Arc<NorthDispatcher>, outbox_path: impl Into<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            dispatcher,
            outbox_path: outbox_path.into(),
            op_lock: tokio::sync::Mutex::new(()),
            client: RwLock::new(None),
            run: Mutex::new(None),
        })
    }

    /// 构建 Webhook 客户端（打开 outbox、注入报文元数据），不启动 run 循环。
    ///
    /// 供 prepare_reload 预建新客户端；失败时运行态零改动。
    pub fn prepare_client(
        &self,
        config: &WebhookConfig,
        metrics: Arc<Metrics>,
        payload_meta: PayloadMeta,
    ) -> GatewayResult<Arc<WebhookClient>> {
        let outbox = OutboxStore::open(Path::new(&self.outbox_path)).map_err(|e| {
            GatewayError::Config(format!(
                "webhook outbox 打开失败 ({}): {}",
                self.outbox_path.display(),
                e
            ))
        })?;
        if outbox.is_degraded() {
            metrics
                .queue_persist
                .outbox_degraded
                .fetch_add(1, Ordering::Relaxed);
            tracing::warn!(
                "webhook outbox 持久化模式 open 失败，已降级到内存模式 — 数据上报在本进程内可用，重启后丢失"
            );
        }
        let client = Arc::new(WebhookClient::new(config.clone(), outbox, metrics));
        client.set_payload_meta(payload_meta);
        Ok(client)
    }

    /// 当前运行中的 Webhook 客户端（未启用时为 None）。
    pub fn current_client(&self) -> Option<Arc<WebhookClient>> {
        self.client.read().clone()
    }

    /// 原子替换当前 Webhook 客户端；`None` 表示停用/删除。
    ///
    /// 顺序：先更新 dispatcher connector（新数据立刻转向新客户端或停止接收），
    /// 再停旧客户端并等待旧 run 退出，最后启动新 run——避免新旧循环并发 flush。
    pub async fn replace(&self, new_client: Option<Arc<WebhookClient>>) {
        let _guard = self.op_lock.lock().await;
        match &new_client {
            Some(client) => {
                self.dispatcher
                    .replace_connector(client.clone() as Arc<dyn NorthConnector>);
            }
            None => {
                self.dispatcher.remove_connector("webhook");
            }
        }
        let old_client = self.client.write().take();
        let old_run = self.run.lock().take();
        if let Some(old) = old_client {
            old.stop().await;
        }
        if let Some(handle) = old_run {
            if tokio::time::timeout(OLD_RUN_EXIT_WAIT, handle)
                .await
                .is_err()
            {
                tracing::warn!(
                    "webhook reload: old run loop did not exit within {:?}; continuing with replacement",
                    OLD_RUN_EXIT_WAIT
                );
            }
        }
        if let Some(client) = new_client {
            let run_client = client.clone();
            let handle = spawn_catch_unwind("webhook", async move {
                run_client.run().await;
            });
            *self.client.write() = Some(client);
            *self.run.lock() = Some(handle);
        }
    }

    /// 优雅停机：停止当前客户端并等待 run 循环退出。
    pub async fn shutdown(&self) {
        let _guard = self.op_lock.lock().await;
        self.dispatcher.remove_connector("webhook");
        let old_client = self.client.write().take();
        let old_run = self.run.lock().take();
        if let Some(old) = old_client {
            old.stop().await;
        }
        if let Some(handle) = old_run {
            if tokio::time::timeout(OLD_RUN_EXIT_WAIT, handle)
                .await
                .is_err()
            {
                tracing::warn!(
                    "webhook shutdown: run loop did not exit within {:?}; continuing shutdown",
                    OLD_RUN_EXIT_WAIT
                );
            }
        }
    }
}
