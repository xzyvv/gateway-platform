# 设备域 API 契约（已下线说明 / 通用约定）

> 原「设备运维」域（设备健康、设备影子、拓扑、质量/退避、控制列表、资产台账、设备分组）
> 已全部作为低价值/派生/纯元数据接口删除，后端不再注册对应路由；设备配置 CRUD 属配置域
> （`docs/api-surface.md` 的 `devices` 路由组），本文仅保留通用响应约定并登记已下线端点。

## 1. 通用约定

### 1.1 响应包装

成功返回统一信封：

```json
{ "code": 0, "message": "success", "data": <T> }
```

`ApiError` 返回 `{ "code": <数字>, "message": "...", "error": "..." }`，无 `data` 字段。
业务错误区间映射见 `gateway-api/src/web/error.rs` / `error_codes.rs`。

### 1.2 鉴权

- `Authorization: Bearer <token>`（或 `X-API-Token`）；
- `web.allow_anon_read=false` 时读接口也要求 token；写接口始终要求 token（登录 `POST /api/auth/login` 豁免）。

### 1.3 数据来源

- 运行时真值源：`Scheduler::device_status()` 快照（含模板展开点位）；
- 时间戳统一毫秒（`i64`），`0` 表示「从未发生」；
- 对外质量码：`good` / `uncertain` / `bad` / `unknown`（口径函数 `gateway_core::engine::model::view_quality_code`）。

## 2. 已下线端点

下列端点已删除（路由不再注册，GET 返回 404/405），请改用主链路数据源：

| 已下线端点 | 替代数据源 |
|---|---|
| `GET /api/devices` | `GET /api/config` 的 `devices`（设备展开点位走 `GET /api/devices/{id}/points`） |
| `GET /api/devices/control/writable` | `GET /api/config` 点位 `writable` 字段 |
| `GET /api/devices/control/commands` | `GET /api/audit/logs?action=point.write` |
| `GET /api/devices/point-quality`、`/point-quality/stats` | `GET /api/diagnostics/stats`、`/api/health/report`、实时点位质量 |
| `GET /api/devices/backoff`、`/api/devices/shadows`、`/api/devices/topology` | `GET /api/config` + `GET /api/status` / 实时数据 |
| `GET /api/devices/health` | `GET /api/health/report`、`GET /api/diagnostics/stats` |
| `GET /api/devices/assets`、`GET/PUT /api/devices/{id}/asset` | 已删除（`GatewayConfig.device_assets` 字段同步移除） |
| `GET/POST /api/device-groups`、`PUT/DELETE /api/device-groups/{id}`、`POST/DELETE .../devices` | 已删除（`GatewayConfig.device_groups` 字段同步移除） |
| `POST /api/diagnostics/task-diag/{point_id}` | 已删除（请用 `/api/points/{id}/read`、健康报告与日志排查） |
| `GET /api/diagnostics/schedule-optimize`、`/schedule-timeline` | 已删除（调度器运行时自动合并） |
| `POST /api/access/scheduled-tasks*`（含 `/:id/run`） | 已删除（计划任务子系统整体下线） |
| `/api/access/*`（限流规则 / 访问统计 / 访问日志） | 已删除（访问控制整条链路下线，改由后端内置被动速率限流） |

> 原 `POST /api/discover` 已统一为 `POST /api/protocol-tools/slave-scan`，
> 契约见 [api-protocol-tools.md](api-protocol-tools.md)。

## 3. 相关文档

- 全量端点：[api-surface.md](api-surface.md)
- 协议工具域：[api-protocol-tools.md](api-protocol-tools.md)
