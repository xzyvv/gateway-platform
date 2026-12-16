# 访问控制 API 契约（/api/access/*）

覆盖限流规则、访问日志与统计三组接口。本文档字段名与
`gateway-api/src/web/api/access/`（handlers / routes / executor）、
`gateway-core/src/config/store/`（rate_rules）一致，
请求/响应示例取自 `gateway-api/tests/access_api.rs`。

所有 JSON 字段均为 **camelCase**。时间戳除特别说明外均为 **epoch 毫秒**。

## 1. 通用约定

### 1.1 响应信封

成功（HTTP 200）：

```json
{ "code": 0, "message": "success", "data": { } }
```

失败（HTTP 非 200）：

```json
{ "code": 8000, "message": "invalid api token", "error": "invalid api token" }
```

失败响应同时带 `error` 与 `message`（内容相同，`error` 用于向后兼容），`data` 字段不存在。

### 1.2 鉴权

凭证按优先级从两处提取：`Authorization: Bearer <token>`，或 `X-API-Token: <token>`。
唯一有效凭证是主 API token（`web.api_token`，等同管理员）。

| 分层 | 中间件 | 语义 |
|---|---|---|
| 读接口（GET） | `require_auth_if_anon_disabled` | `web.allow_anon_read=true` 时匿名可读（敏感读路径仍强制鉴权）；否则要求主 token |
| 写接口（POST/PUT/PATCH/DELETE） | `require_auth` | 要求主 token |

错误 token 与未携带凭证均返回 401，不对外区分（防枚举）。

### 1.3 错误码

| HTTP | code | 含义 |
|---|---|---|
| 200 | 0 | 成功 |
| 400 | 4000 | 参数校验失败（`message` 含具体原因） |
| 401 | 8000 | 未携带凭证 / token 无效 |
| 404 | 4004 | 目标对象不存在 |
| 429 | — | 触发限流，响应头固定带 `Retry-After: 1`（秒），无 JSON 信封 |

完整码表（37 个业务码、分段规则、HTTP 映射与特例）见
[API 错误码表](api-error-codes.md)。

429 由全局限速（`web.rate_limit_per_sec`）或限流规则触发，按客户端 IP 分桶计数。
`X-Forwarded-For` 仅在 TCP 对端为回环地址时采纳首跳，详见
[部署架构 §8.5](architecture/deployment.md#85-反向代理与限流)。

## 2. 限流规则

规则匹配语义：`path` 为精确路径（`/api/devices`）或以 `*` 结尾的前缀（`/api/points*`）；
`method` 为 `GET/POST/PUT/DELETE/PATCH` 或 `*`（全部，大小写不敏感，入库统一归一化为大写）。
限流窗口语义：分钟窗口允许 `limitPerMinute + burst` 次，小时窗口允许 `limitPerHour` 次；
多条规则命中同一请求时任一超限即拒（最严生效）。

### 2.1 规则对象（RateRule）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | string | 规则 ID，`rr_` 前缀 |
| name | string | 名称 |
| path | string | 匹配路径 |
| method | string | `GET/POST/PUT/DELETE/PATCH/*` |
| limitPerMinute | u32 | 每分钟限额 |
| limitPerHour | u32 | 每小时限额 |
| burst | u32 | 分钟窗口内额外允许的突发数 |
| enabled | bool | 是否启用 |
| createdAt | i64 | 创建时间（毫秒） |
| updatedAt | i64 | 更新时间（毫秒） |

### 2.2 GET /api/access/rate-rules（读）

返回全部规则（按创建时间升序）。

```json
{
  "code": 0,
  "message": "success",
  "data": [
    {
      "id": "rr_18f3c2a1b0001",
      "name": "点位读取",
      "path": "/api/points",
      "method": "GET",
      "limitPerMinute": 30,
      "limitPerHour": 1000,
      "burst": 0,
      "enabled": true,
      "createdAt": 1729900000000,
      "updatedAt": 1729900000000
    }
  ]
}
```

```bash
curl http://127.0.0.1:8080/api/access/rate-rules \
  -H "Authorization: Bearer <token>"
```

### 2.3 POST /api/access/rate-rules（写）

请求体：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| name | string | 是 | 非空且 ≤ 64 字符 |
| path | string | 是 | 以 `/` 开头且 ≤ 256 字符 |
| method | string | 是 | `GET/POST/PUT/DELETE/PATCH/*`，小写自动转大写 |
| limitPerMinute | u32 | 是 | ≥ 1 且 ≤ 1 000 000 |
| limitPerHour | u32 | 是 | ≥ 1 且 ≤ 100 000 000 |
| burst | u32 | 否 | 默认 0 |
| enabled | bool | 否 | 默认 true |

附加约束：**规则 path 不允许覆盖 `/api/access/*` 管理入口**（如 `/api/access*`、
`/api/*`、`/*`），否则误配后无法进入面板解除限流，服务端返回 400
（`限流规则不能覆盖 /api/access/*（限流/任务管理入口）…`）。

响应：`data` 为创建后的完整规则对象（见 2.1），HTTP 200。

```bash
curl -X POST http://127.0.0.1:8080/api/access/rate-rules \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"name":"点位读取","path":"/api/points","method":"GET","limitPerMinute":30,"limitPerHour":1000,"burst":0,"enabled":true}'
```

### 2.4 PUT /api/access/rate-rules/{id}（写）

请求体同 2.3（全量替换可变字段，更新 `updatedAt`）。规则不存在返回 404/4004。
响应 `data` 为更新后的规则对象。

### 2.5 DELETE /api/access/rate-rules/{id}（写）

响应 `data: true`；规则不存在返回 404/4004。

```bash
curl -X DELETE http://127.0.0.1:8080/api/access/rate-rules/rr_18f3c2a1b0001 \
  -H "Authorization: Bearer <token>"
```

## 3. 访问日志

### GET /api/access/rate-logs（读）

返回最近的 API 访问日志，最新在前。日志由限流中间件对 `/api/*` 请求旁路写入，
库内仅保留最近 5000 行。

查询参数：

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| limit | usize | 100 | 返回条数，服务端钳制到 1..=500 |

日志条目（ApiAccessLog）：

| 字段 | 类型 | 说明 |
|---|---|---|
| id | i64 | 自增 ID |
| ts | i64 | 请求时间（毫秒） |
| method | string | HTTP 方法 |
| path | string | 请求路径 |
| status | u16 | HTTP 状态码 |
| latencyMs | u64 | 处理耗时（毫秒） |
| clientIp | string | 客户端 IP（无法确定时为 `-`） |
| limited | bool | 是否被限流拒绝（HTTP 429） |

```json
{
  "code": 0,
  "message": "success",
  "data": [
    {
      "id": 102,
      "ts": 1729900000123,
      "method": "GET",
      "path": "/api/points",
      "status": 429,
      "latencyMs": 0,
      "clientIp": "192.168.1.10",
      "limited": true
    }
  ]
}
```

```bash
curl "http://127.0.0.1:8080/api/access/rate-logs?limit=50" \
  -H "Authorization: Bearer <token>"
```

## 4. 统计

### GET /api/access/rate-stats（读）

基于当前保留窗口（最近 5000 行访问日志）聚合：

| 字段 | 类型 | 说明 |
|---|---|---|
| totalRequests | u64 | 总请求数（含被限流的） |
| limitedRequests | u64 | 被限流拒绝的请求数（totalRequests 的子集） |
| avgLatencyMs | u64 | 平均延迟（毫秒）；**只统计未被限流的请求**，429 请求不过 handler、延迟≈0，混入会拉低均值 |

```json
{ "code": 0, "message": "success", "data": { "totalRequests": 10, "limitedRequests": 1, "avgLatencyMs": 14 } }
```

```bash
curl http://127.0.0.1:8080/api/access/rate-stats \
  -H "Authorization: Bearer <token>"
```
