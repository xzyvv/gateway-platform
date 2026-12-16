# Gateway 前后端契约 v1.0（冻结 · 目标设计）

> 冻结日期：2026-12-16（GMT+8）
> **状态注记（合并 Step 7）**：本目录是 **v1.0 目标设计契约**，不是当前合并实现的接口标准。
> 当前实际运行实现为：`/api` 前缀（无 `/api/v1`）、Bearer token（无 cookie/CSRF/ws-ticket）、
> 后端信封 `{code,message,data}`、snake_case 字段、无 `If-Match` 乐观锁、无 alarm-rules / forward-targets CRUD、
> 历史为单点位 `/api/history`、WS 推原始数组批次。现行实现与能力矩阵见
> [`docs/frontend-integration.md`](../../docs/frontend-integration.md)；接口以 `docs/api-surface.md` + 后端源码为准。
>
> 适用：目标设计参考与后续升级评审。
> 机器可读契约优先于任何文档段落；字段推导与当前实现口径见本目录说明与 [`docs/frontend-integration.md`](../../docs/frontend-integration.md)。

## 1. 冻结文件

| 文件 | 作用 |
|---|---|
| [`domain-model.v1.schema.json`](domain-model.v1.schema.json) | 领域模型 v1 的 JSON Schema 2020-12 定义，包含配置聚合、运行时值、错误、写回执 |
| [`openapi.v1.json`](openapi.v1.json) | OpenAPI 3.1 REST 契约：29 个路径、认证、ETag / `If-Match`、分页与错误响应 |
| [`ws-protocol.v1.schema.json`](ws-protocol.v1.schema.json) | WebSocket v1 帧 envelope、服务端 / 客户端帧的 JSON Schema |
| [`domain-model.v1.md`](domain-model.v1.md) | 领域字段说明、当前前端 → v1 的迁移映射、不变量 |
| [`ws-protocol.v1.md`](ws-protocol.v1.md) | WebSocket 帧说明、序号 / 重连 / 心跳 / 订阅语义 |
| [`examples/gateway-config.example.json`](examples/gateway-config.example.json) | 由前端 mock 适配器生成的 v1 配置样例，可直接作为 Rust `serde` 反序列化 fixture |
| [`examples/ws-frames.example.jsonl`](examples/ws-frames.example.jsonl) | WebSocket 服务端 / 客户端帧样例 |

前端实现入口：`js/05-api-client.js`（请求通道 / repository / realtime 适配层，默认 mock 模式）。**现状说明**：live 模式已改为访问后端真实 `/api/*` 与 `/api/realtime`、`/api/diagnostics/logs`（由 `js/06-live-bridge.js` 桥接），不再按本契约访问 `/api/v1` 与 `/api/v1/stream`；本契约仅作为目标设计留档。

## 2. 冻结原则

1. **配置与运行时分离**：配置（驱动 / 通道 / 设备 / 点位 / 报警规则 / 北向目标 / 系统 / 模板 / 场景预设）走 REST；点位值、通道连接、报警触发、日志流等运行态走 WebSocket。
2. **Rust 是唯一事实来源**：后端结构体是 eDSL；前端 `js/05-api-client.js` 的 mock 映射只是过渡层。禁止前端单方面新增或改名契约字段。
3. **字段命名 camelCase**，枚举值保持小写 / 固定字符串；时间统一 Unix 毫秒整数（`*Ms`），地址统一字符串（保留前导零和进制语义）。
4. **写操作带版本**：`GET /config` 返回 `revision`，`PUT/PATCH/DELETE` 必须带 `If-Match: <revision>`；冲突 `409 E_REVISION_CONFLICT`。
5. **凭据只写不读**：北向 `opts` 里的 `pass / token / clientKey` 等在 GET 响应中返回 `null` 或省略；前端不得把凭据写入日志、导出文件或 localStorage。
6. **配置导入导出是迁移文档，不是内部存储模型**：当前浏览器 `gateway-config` JSON 由前端 mock 适配器映射为 v1 领域模型；保留 `schema/version` 仅用于文件兼容。

## 3. 版本与变更规则

- 本文冻结的是 **v1.0**；`/api/v1` 路径、WebSocket `v:1` 帧版本、JSON Schema `$id` 中的 `v1` 固定。
- v1.x 只允许**向后兼容的增量字段**（新增可选字段 / 新端点 / 新帧类型），必须同时更新：
  1. `domain-model.v1.schema.json` / `openapi.v1.json` / `ws-protocol.v1.schema.json`
  2. 本目录说明文档（`README.md` / `domain-model.v1.md` / `ws-protocol.v1.md`）
  3. `js/05-api-client.js` 的 mock / live 映射
  4. 应用 smoke 断言与字段映射测试
- 删除字段、改字段类型、改语义、改枚举值、改路径前缀 = **v2 破坏性变更**，不能在本 v1 契约里悄悄做。
- 变更流程：先改契约文件和迁移说明 → 更新 Rust `serde` / `ts-rs` 模型 → 跑契约 fixture 回归 → 再改前端页面。**前端页面不得先改。**

## 4. 当前前端与 v1 的边界

当前原型仍是纯前端本地模型，页面直接读写 `driverConfigs / channelConfigs / deviceMeta / devicePoints / alarmRules / fwTargets / fwPresets / sysState / pointTemplates`，见：

- [10-model.js:24](<../js/10-model.js#L24>) — 驱动、设备、点位
- [30-workbench.js:553](<../js/30-workbench.js#L553>) — 通道
- [42-forward.js:374](<../js/42-forward.js#L374>) — 北向目标与规则
- [42-forward.js:145](<../js/42-forward.js#L145>) — 场景预设
- [44-alarm-data.js:119](<../js/44-alarm-data.js#L119>) — 报警规则
- [46-system.js:44](<../js/46-system.js#L44>) — 系统配置
- [47-tpl.js:17](<../js/47-tpl.js#L17>) — 点位模板

v1.0 的纪律是：

- 页面迁移前，页面继续读现有全局模型；
- 新写业务代码必须优先走 `GwRepo` / `GwApi` / `GwRealtime`，不再新增直接 `fetch` 或 `localStorage` 业务状态；
- `?api=mock` 默认不发起网络请求，保持双击 `workbench-ui.html` 可运行；`?api=live` 由后续分页迁移逐步启用；
- `localStorage` 仅保留布局 / 密度 / 上次设备等 UI 偏好；业务配置、用户、审计、凭据迁移到 Rust。

本轮适配层实际覆盖（`js/05-api-client.js`）：

- mock 已有：`getConfig / getStatus / getSystem / patchSystem / getDevices / getPoints / putPoints / getAlarmRules / getForwardTargets / getTemplates / getLogs / getSystemInfo / writePoint / connectStream / publish`。
- mock 尚为占位（明确返回 `E_NOT_IMPLEMENTED`）：`putConfig / getHistory`；Rust live 客户端方法已全部预置。
- 页面尚未迁移：当前 UI 仍直接使用旧全局模型；后续升级评审以本目录契约与 [`docs/frontend-integration.md`](../../docs/frontend-integration.md) 为准。

## 5. 验证

- 机器文件：`node scripts/contract-check.mjs`（JSON 语法、`$ref` 目标、OpenAPI 最小结构、WebSocket 帧版本）。
- 适配层：无头 Chrome 断言 `GwRepo.mode === 'mock'`、`GwRepo.getConfig()` 返回 v1 结构、mock 写回执 / realtime mock 可调用。
- 每次改契约必须更新本目录说明文档，并记录是否有新增 fixture / 断言。
