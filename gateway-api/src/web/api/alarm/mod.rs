//! 报警规则域：`/api/alarm-rules*` 与 `/api/alarm-events`
//!
//! - 规则持久化在 `GatewayConfig.alarm_rules`，所有写操作走 `ConfigWrite` 事务
//!   （校验 → 落盘 → 热重载 → 审计），热更后由 `config_apply` 重新编译规则并注入
//!   `gateway_core::engine::alarm_rules` 引擎；
//! - `/api/alarm-events` 返回当前触发中的报警与最近事件（查询前按调度器设备状态
//!   推进离线规则）。

mod handlers;
mod routes;

pub(crate) use routes::alarm_routes;
