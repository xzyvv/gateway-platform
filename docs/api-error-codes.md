# API 错误码表

本文是网关 HTTP API 业务码的唯一对外文档。代码侧唯一来源是
`gateway-api/src/web/error_codes.rs`（常量 + `ALL_CODES`），前端文案表是
`gateway-web/src/utils/error/errorCodes.ts`。三者由
`gateway-web/src/utils/error/errorCodes.spec.ts` 的跨语言守卫强制同步
（含本文件 §3 码表），不要在任何一侧手工「补一个码」。

## 1. 响应信封

```json
{ "code": 4002, "message": "不支持的协议: foo", "data": null,
  "retryable": false, "category": "client" }
```

- `code == 0` 是唯一成功码；非 0 一律失败，`message` 是给人看的现场文案。
- HTTP 状态由 `code` 的号段推导（见 §2），唯一例外见 §4。
- `data` 在失败时恒为 `null`，不要依赖其中字段。
- 失败响应额外带两个机器可读字段（成功响应不出现）：
  - `retryable: bool` —— 同请求原样重发是否可能成功；`WRITE_UNCERTAIN(5102)` 恒为
    `false`，`4xxx` 段（除 4090/4503/4290）恒为 `false`；
  - `category: string` —— `client`（改参数）/ `device`（查现场）/ `auth`（换凭证）/ `server`（联系维护方）。

客户端不必再自己维护「哪些码能重试」的硬编码表。

## 2. 号段与 HTTP 映射

| 段 | 语义 | HTTP |
|---|---|---|
| `0` | 成功 | 200 |
| `1xxx` | 配置 / 序列化 | 400 |
| `2xxx` | 本地 IO | 500 |
| `3xxx` | 协议 / 对端无应答 | 500；3001 → 504 |
| `4xxx` | 客户端可纠正 | 400；4004 → 404；4010 → 409；4290 → 429 |
| `5xxx` | 服务端执行失败 | 500；5003 → 503 |
| `6xxx` | 业务校验（设备分组） | 400 |
| `7xxx` | 授权 | 403 |
| `8xxx` | 鉴权 | 8000-8002 → 401；8003-8099 → 403；8101 → 503 |
| `9999` | 内部错误 | 500 |

`9xxx` 段已废弃（原 9000「资源不存在」与 4004 重复）。

## 3. 码表

| code | 常量 | 含义 | HTTP |
|---|---|---|---|
| 0 | OK | 成功 | 200 |
| 1000 | CONFIG_OR_JSON | 配置错误或请求体 JSON 解析失败 | 400 |
| 2000 | IO | 本地 IO 失败 | 500 |
| 3000 | PROTOCOL | 协议层错误（帧非法 / CRC / 编解码） | 500 |
| 3001 | NO_REPLY | 设备或总线在超时内没有应答 | 504 |
| 4000 | BAD_REQUEST | 参数非法（通用兜底） | 400 |
| 4001 | BUS_MISSING | 未指定总线 / 必填字段为空 / 总线不存在 | 400 |
| 4002 | INVALID_PARAM | 参数校验未通过（点位字段、协议不在白名单、模板协议不一致） | 400 |
| 4003 | CONFIG_APPLY_FAILED | 配置应用失败（prepare 校验被拒 / 落盘失败 / commit 串口交接失败已回滚，整次保存不生效） | 400 |
| 4004 | NOT_FOUND | 资源不存在（设备 / 总线 / 点位 / 模板 / 版本） | 404 |
| 4005 | USER_INVALID | 用户名或显示名不合法（保留） | 400 |
| 4006 | USER_NOT_FOUND | 用户不存在（保留） | 400 |
| 4007 | ROLE_INVALID | 角色不合法（保留） | 400 |
| 4008 | FORMULA_INVALID | 公式求值失败（用户配置的公式非法） | 400 |
| 4009 | DUPLICATE_ID | id 冲突（新建/恢复时目标 id 已存在） | 400 |
| 4010 | STATE_CONFLICT | 资源状态冲突（消费者运行中、MQTT 已启用、死信待处理等） | 409 |
| 4011 | WRITE_OUT_OF_RANGE | 写入值超出点位允许范围（`write_min` / `write_max`），**不下发到设备** | 400 |
| 4021 | QUOTA_EXCEEDED | 授权档位配额不足 | 400 |
| 4090 | BUS_BUSY | 总线忙（协议工具会话租约冲突） | 200※ |
| 4150 | UNSUPPORTED_MEDIA_TYPE | Content-Type 不受支持 | 400 |
| 4220 | UNPROCESSABLE | 请求体结构不合法 | 400 |
| 4290 | RATE_LIMITED | 请求过于频繁（带 `Retry-After`） | 429 |
| 4503 | BUS_OFFLINE | 总线离线（协议工具会话） | 200※ |
| 5000 | MQTT | MQTT 北向发布失败 | 500 |
| 5001 | CERT_PARSE_FAILED | 上传的证书无法解析 | 500 |
| 5002 | QUEUE_ERROR | 本地队列 / 存储故障（SQLite 读写失败、数据库被锁） | 500 |
| 5003 | SERVICE_UNAVAILABLE | 依赖能力暂不可用 | 503 |
| 5101 | WRITE_FAILED | 点位写入明确失败（能证明未生效，**可安全重试**） | 500 |
| 5102 | WRITE_UNCERTAIN | 点位写入结果未知（设备可能已执行，**禁止自动重试**，先读回） | 500 |
| 6001 | GROUP_INVALID | 设备分组名称非法或重复 | 400 |
| 6002 | GROUP_NOT_FOUND | 设备分组不存在 | 400 |
| 7001 | LICENSE_REQUIRED | 尚未导入授权 | 403 |
| 7003 | LICENSE_INVALID | 授权失效（过期 / 设备码不符 / 篡改 / 验签失败） | 403 |
| 8000 | UNAUTHORIZED | 未认证 / token 失效 | 401 |
| 8003 | API_KEY_NO_WRITE | API 密钥缺少写权限 | 403 |
| 8004 | API_KEY_SCOPE | API 密钥缺少所需 scope（如 `diagnostics:exec`） | 403 |
| 8005 | SENSITIVE_FIELD_DENIED | 拒绝通过普通配置写修改 web 凭据等敏感字段 | 403 |
| 8101 | REALTIME_LIMIT | 实时 WebSocket 连接数超限 | 503 |
| 9999 | INTERNAL | 网关内部错误 | 500 |

## 4. 特例：协议工具端点的「HTTP 200 + 非零 code」

`/api/protocol-tools/*` 的帧级失败刻意分离两层语义：

- **HTTP 状态**回答「接口通不通」——调用链路正常即 200；
- **业务码**回答「设备通不通」——失败给出 3000 / 3001 / 4090 / 4503。

这类响应体额外带 `"frame_error": true`（与 HTTP 200 严格等价）。**只按 HTTP 判定的
调用方会把这些失败当成功**；请用 `code != 0` 或 `frame_error` 判定。请求参数类错误
（4000 / 4001 / 4002 / 4004）不受此特例影响，仍按 §2 返回 400 / 404，`frame_error=false`。

详见 [协议工具 API](api-protocol-tools.md)。

## 5. 统计指标标签 ↔ 业务码

`/api/diagnostics` 的 `last_error_code` 是**统计层标签**（给 Prometheus 分组用），
与本文的业务码不是同一套。映射由 `gateway-api/src/web/collect_error_map.rs` 固化：

| 统计标签 `last_error_code` | 业务码 | 含义 |
|---|---|---|
| `TIMEOUT` / `NO_REPLY` | 3001 | 设备或总线在超时内没有应答 |
| `IO` | 2000 | 本地 IO 失败 |
| `CRC` / `DECODE` / `EXC_xx` | 3000 | 帧校验失败 / 解码失败 / 从站异常（`EXC_02` 等） |
| `BUS_CLOSED` | 4503 | 总线已关闭 |
| `BUSY` | 4090 | 总线忙 |
| `CONFIG` | 1000 | 配置错误 |
| `OTHER` | 9999 | 未分类 |

多个标签合并到同一业务码是刻意的：客户端处置动作相同（如 CRC 与解码失败都要查现场干扰）。

## 6. 客户端处置建议

| 场景 | 处置 |
|---|---|
| 4001 / 4002 / 4004 / 4009 / 4010 / 4011 / 6001 / 6002 | 提示用户改输入或换名字；不要自动重试 |
| 4290 | 按 `Retry-After` 退避重试 |
| 5101 | 可安全重试 |
| 5102 | **禁止自动重试**：先调用读接口核实设备实际值，再决定是否重发 |
| 3001 / 4090 / 4503 | 检查总线与设备状态（暂停采集、检查接线、确认从站地址） |
| 8003 / 8004 / 8005 | 提示权限不足，需换主 token 或调整 API 密钥 scope |
| 7001 / 7003 | 引导导入 / 更新授权 |
| 2000 / 5000 / 5002 / 5003 / 9999 | 服务端故障：记录 `message` 与时间，联系维护方 |

## 7. 变更记录

| 版本 | 变更 |
|---|---|
| 2026-11（R3） | `Queue 4000 → 5002`、`Formula 7000 → 4008`（HTTP 500 → 400）、`NotFound 9000 → 4004`；废弃 9xxx 段 |
| 2026-11（B2） | 新增 `STATE_CONFLICT 4010`（409），`ApiError::conflict` 不再复用 4009 |
| 2026-11（B1/B3） | 协议工具帧级失败补 3000 / 3001，前端补齐 1000 / 2000 / 3000 / 3001 / 5000 文案 |
| 2026-11（C1） | 协议工具响应新增 `frame_error` |
| 2026-11（C2） | 设备接口拆分 4001 宽语义：id 冲突 → 4009、模板不存在 → 4004、协议不支持 → 4002 |
| 2026-11（O2） | 失败响应新增 `retryable` / `category`，客户端无需自维护重试表 |
| 2026-11（C5） | 补统计标签 ↔ 业务码映射（`collect_error_map.rs`） |
| 2026-11（ROI-06） | 新增 `WRITE_OUT_OF_RANGE 4011`（400）：写入值越界时拒绝下发 |
