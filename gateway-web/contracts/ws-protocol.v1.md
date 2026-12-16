# WebSocket 协议 v1.0

机器定义：[ws-protocol.v1.schema.json](ws-protocol.v1.schema.json)
端点：`GET /api/v1/stream`（同源部署复用 `sid` Cookie；跨源使用 `/api/v1/auth/ws-ticket` 一次性 ticket）。

## 1. Envelope

服务端帧：

```json
{ "v": 1, "seq": 1024, "ts": 1797226489613, "type": "point", "data": { } }
```

- `v` 固定 `1`；`seq` 服务端单调递增，用于丢帧检测；`ts` 为 Unix 毫秒。
- 首条必须是 `hello`，包含 `serverTimeMs / revision / heartbeatSec`。
- 客户端发现 `seq` 跳号 → 发送 `resync { sinceSeq }`；服务端无法补发时回一帧完整 `snapshot`。
- 服务端发 `heartbeat`；客户端超过 `heartbeatSec * 2` 未收到任何帧即重连（指数退避 1s→30s）。

## 2. 服务端 → 客户端

| type | data | 语义 |
|---|---|---|
| `hello` | `{serverTimeMs, revision, heartbeatSec}` | 建连后首帧 |
| `snapshot` | `{channels, devices, values}` | 全量运行态，后续只推增量 |
| `point` | `{devId, values:[{pid,value,quality,reason?,sampleTsMs}]}` | 按设备打包的测点值增量 |
| `device` | `{id, online}` | 设备在线变化 |
| `channel` | `{id, connected}` | 通道连接变化 |
| `alarm` | `{ruleId, active, level, hits, atMs}` | 报警触发 / 清除 |
| `forward` | `{targetId, state, successRate?, queue?, retries?}` | 北向目标运行状态 |
| `config` | `{revision}` | 其他会话改了配置；不自动覆盖当前草稿 |
| `time` | `{timeTrusted, lastSyncAtMs, lastSyncOffsetMs, lastSyncSource}` | RTC / NTP 状态 |
| `writeResult` | `WriteResult` | 异步点位写回执 |
| `heartbeat` | `{serverTimeMs}` | 心跳 |

## 3. 客户端 → 服务端

| type | data | 语义 |
|---|---|---|
| `sub` | `{topics:[...]}` | 订阅当前可见主题 |
| `unsub` | `{topics:[...]}` | 取消订阅 |
| `resync` | `{sinceSeq}` | 丢帧后请求补发 / 快照 |
| `ping` | `{}` | 客户端主动探活 |

## 4. 迁移要求

- 运行值只按 `devId + pid` 键控更新单元格，禁止为每个 `point` 帧重建整表。
- 值、质量、原因、采样时间必须同帧到达，避免“值新 / 质量旧”错位。
- 页面隐藏时只保留必要订阅；日志详情 / 历史走 REST 分页，避免 WebSocket 推全量。
- mock 模式的 `GwRealtime` 必须与 live 的 `hello / snapshot` 结构一致，便于页面无改切换。
