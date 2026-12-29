//! MQTT 反向控制写执行器适配。
//!
//! gateway-core 的 MQTT 命令管线只依赖 `PointWriteExecutor` 端口；这里把端口
//! 适配到与 HTTP 写相同的统一写服务（`execute_point_writes`）：同一可写白名单、
//! 同一 write_min/write_max、同一三态语义、同一审计与指标。
//!
//! 用 `Weak<AppState>` 避免 AppState → GatewayRuntime → executor → AppState 循环引用。

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Weak};

use gateway_core::engine::write::{PointWriteResult, WriteContext, WriteMode, WriteRequest};
use gateway_core::north::mqtt::PointWriteExecutor;

use crate::web::types::AppState;

pub struct MqttCommandExecutor {
    state: Weak<AppState>,
}

impl MqttCommandExecutor {
    pub fn new(state: &Arc<AppState>) -> Self {
        Self {
            state: Arc::downgrade(state),
        }
    }
}

impl PointWriteExecutor for MqttCommandExecutor {
    fn execute_writes<'a>(
        &'a self,
        writes: Vec<WriteRequest>,
        operator: Option<String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<PointWriteResult>, String>> + Send + 'a>> {
        Box::pin(async move {
            let Some(state) = self.state.upgrade() else {
                return Err("网关运行态已释放".to_string());
            };
            let config = state.config.load_full();
            let points = crate::web::config_apply::expand_points(&state, &config);
            let collectors = state.south.scheduler.collectors();
            let ctx = WriteContext::new("mqtt")
                .with_operator(operator)
                .with_config_generation(Some(state.config.generation()));
            let env = crate::web::traits::WriteEnv {
                points: &points,
                collectors: &collectors,
                metrics: state.platform.metrics.as_ref(),
                audit: state.platform.audit.as_ref(),
            };
            let results = state
                .north
                .gateway
                .execute_point_writes(env, writes, WriteMode::Batch, ctx)
                .await;
            Ok(results)
        })
    }
}
