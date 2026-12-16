//! 设备 API handler 聚合
//!
//! 数据结构统一放在 `super::model`。
//!
//! DD-44：NTP handler 已迁至 `system/handlers/ota_ntp.rs`（网关自身能力，
//! 路由 `/api/ntp/*` 由系统域注册），设备域不再持有。
//!
//! 第 3 批冗余收口：原 control / topology / point-quality / backoff handler 已删除
//! （均为配置+调度快照的派生只读接口，或与审计/健康/配置重复），本模块只保留模板 handler。

mod templates;

pub(crate) use templates::*;
