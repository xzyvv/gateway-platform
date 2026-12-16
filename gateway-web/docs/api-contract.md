# 网关前后端接口契约（设计说明 · 目标设计，对应冻结 v1.0）

> **状态注记（合并 Step 7）**：本文为 **v1.0 目标设计参考**，与当前合并实现存在差异（当前实现使用 `/api` 前缀、
> Bearer token、后端信封、snake_case、无 `/api/v1` / If-Match / alarm-rules / forward-targets CRUD 等）。
> 现行实现与能力矩阵见 [`docs/frontend-integration.md`](../../docs/frontend-integration.md)，接口以 `docs/api-surface.md` + 后端源码为准。
>
> 目标：给 Rust 后端与现有前端原型定一份**可直接落地**的契约，作为替换「全局变量 + 手工重绘」的起点。
> 范围：配置模型、REST 端点、WebSocket 实时通道、错误与并发语义。**本文不改动现有页面代码。**
>
> **状态（2026-12-16）**：v1.0 领域模型、OpenAPI 与 WebSocket 已冻结为机器可读文件：
> [`contracts/domain-model.v1.schema.json`](../contracts/domain-model.v1.schema.json)、
> [`contracts/openapi.v1.json`](../contracts/openapi.v1.json)、
> [`contracts/ws-protocol.v1.schema.json`](../contracts/ws-protocol.v1.schema.json)。
> 本文保留设计推导、错误码、并发 / 认证和逐页迁移步骤；若本文片段与冻结 schema 有字段差异，以 `contracts/` 为准。

---

## 1. 设计原则

| 原则 | 说明 |
|---|---|
| Rust 是唯一事实来源 | 配置结构体写在 Rust 侧，前端 TS 类型由 `ts-rs` / `typeshare` 生成，禁止手抄字段名 |
| 配置与运行时分离 | 测点的**配置**（寄存器地址、倍率、权限）与**运行值**（数值、质量戳、时间戳）拆成两个模型：前者走 REST 读写，后者走 WS 推送 |
| 时间统一毫秒整数 | 全部 `*TsMs: i64`，禁止混用 ISO 字符串（前端展示时再本地化） |
| 地址统一字符串 | Modbus 地址 `"000AH"`（4 位大写十六进制 + `H`），CJ/T 188 与 DL/T 645 的 `di: "00001000H"`；不要用 `u16`，否则前导零与「按数据类型分区」的语义会丢 |
| 数值精度不丢 | `scale`（倍率）保留为字符串 `"0.001"`；测量值用 `f64` 且**已按倍率换算**，前端不再二次乘 |
| 字段命名 | Rust 侧 `#[serde(rename_all = "camelCase")]`，与现有前端字段（`chId` / `devId` / `meterType` / `sampleTsMs`）保持一致，减少迁移摩擦 |
| 一切写操作带版本 | 所有 `PUT/PATCH/DELETE` 带 `If-Match: <revision>`，冲突返回 `409` |

---

## 2. 配置模型（Rust）

```rust
// ---------- 枚举 ----------
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Perm { R, Rw, W }                       // 只读 / 读写 / 只写

#[derive(Serialize, Deserialize, Clone, Copy)]
pub enum Quality { Good, Uncertain, Bad }        // 与北向报文 pointStatus 1/2/0 一一对应

#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum QReason { Ok, Stale, Retry, OverRange, Substituted, Simulated,
                   Initial, Timeout, Crc, Offline, NoRegister }

#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum ChannelMode { Serial, Network }

// ---------- 通道 ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: String,                  // "com1" / "eth0"
    pub name: String,                // 显示名："C1"
    pub proto: String,               // "Modbus RTU" / "CJ/T 188-2018" ...
    pub mode: ChannelMode,
    pub enabled: bool,
    pub serial: Option<SerialParams>,
    pub network: Option<NetworkParams>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SerialParams {
    pub port: String,                // "COM1"
    pub baud: u32,                   // 9600
    pub data_bits: u8,               // 8
    pub parity: Parity,              // None / Even / Odd
    pub stop_bits: u8,               // 1
    pub flow: FlowControl,           // None / RtsCts / XonXoff
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NetworkParams {
    pub ip: String,                  // "192.168.1.100"
    pub port: u16,                   // 502
    pub timeout_ms: u32,             // 1000
    pub redundancy: Option<Redundancy>,  // 双网冗余（原型里的 redIp / redPort）
}

// ---------- 驱动实例（一个协议可有多个实例） ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Driver {
    pub id: String,                  // 实例 id，前端 driverConfigs 的 key
    pub name: String,
    pub proto: String,               // 实际协议
    pub enabled: bool,
    pub acq: AcqParams,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AcqParams {
    pub cycle_ms: u32,               // 采集周期
    pub timeout_ms: u32,
    pub retry: u8,
    pub gap_ms: u32,                 // 帧间隔
}

// ---------- 设备（纯配置；ch / chMode 由 chId + Channel 派生，不落库） ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,                  // "heat" / "sim"（前端 deviceMeta 的 key）
    pub dev_id: String,              // 上报用的设备编号 "D001"
    pub name: String,
    pub ch_id: String,               // 所属通道
    pub drv_id: String,              // 所属驱动实例
    pub addr: String,                // 从站地址 / 表号
    pub meter_type: MeterType,        // 电表 / 水表 / 热量表 / 气表 / 其它
    pub pt: String,                  // 电压互感器变比（字符串，缺省 "1"）
    pub ct: String,                  // 电流互感器变比
}

// ---------- 测点（配置）----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    pub pid: String,                 // "P01"，设备内唯一、不复用
    pub name: String,
    pub unit: String,
    pub data_type: DataType,         // Boolean / Short / Word / Float / String
    pub scale: String,               // "0.001"
    pub perm: Perm,
    pub desc: String,
    pub enabled: bool,
    pub addr: Option<String>,        // Modbus："000AH"
    pub di: Option<String>,          // CJ/T 188 & DL/T 645："00001000H"
    pub byte_order: Option<ByteOrder>,   // 大端 / 小端
    pub word_order: Option<WordOrder>,   // 高字在前 / 低字在前
}

// ---------- 报警规则 ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AlarmRule {
    pub id: String,                  // "ar1"
    pub name: String,
    pub level: AlarmLevel,           // error / warn / info
    pub dev_id: String,
    pub pid: String,
    pub cond: AlarmCond,             // gt / lt / out / change / offline
    pub hi: String,
    pub lo: String,
    pub hold: u32,                   // 持续次数
    pub action: AlarmAction,         // log / log+ui（只描述本地处理；是否上送由北向「报警事件」规则决定）
    pub enabled: bool,
}

// ---------- 北向目标 ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ForwardTarget {
    pub id: String,
    pub name: String,
    pub proto: ForwardProto,         // Mqtt / Webhook
    pub host: String,
    pub port: u16,
    pub enabled: bool,
    pub mqtt: Option<MqttOpts>,
    pub webhook: Option<WebhookOpts>,
    pub send: ForwardSend,
    pub rules: Vec<ForwardRule>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MqttOpts {
    pub client_id: String,
    pub topic: String,
    pub qos: u8,
    pub user: Option<String>,
    pub pass: Option<String>,        // 只写不读：GET 时返回 null
    pub keepalive_s: u32,
    pub will: Option<String>,
    pub resume: ResumePolicy,        // disabled / enabled
    pub resume_topic: Option<String>,
    pub cache_limit: u32,
    pub opt_fields: OptFields,       // 与报文可选字段勾选一一对应
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OptFields {
    pub dev_name: bool, pub latest: bool, pub send_ts: bool,
    pub point_name: bool, pub unit: bool, pub sample_ts: bool, pub quality: bool,
}

// ---------- 系统配置 ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SystemConfig {
    pub net: NetConfig,              // ip / mask / gw / dns / 各服务端口
    pub time: TimeConfig,            // tz / ntp1 / ntp2 / periodMin / priority
    pub log: LogConfig,              // level / keepDays / fileSizeMb / roll / storageMb / cache
}

// ---------- 点位模板 ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PointTemplate {
    pub id: String,
    pub name: String,                // "安科瑞 DTSD1352"
    pub brand: String,
    pub proto: String,
    pub pt: String, pub ct: String,
    pub points: Vec<Point>,
}

// ---------- 聚合根 ----------
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConfig {
    pub revision: u64,               // 单调递增，写操作以此为并发基准
    pub drivers: Vec<Driver>,
    pub channels: Vec<Channel>,
    pub devices: Vec<Device>,
    pub points: HashMap<String, Vec<Point>>,   // devId -> points
    pub alarm_rules: Vec<AlarmRule>,
    pub forward_targets: Vec<ForwardTarget>,
    pub system: SystemConfig,
    pub templates: Vec<PointTemplate>,
}
```

### 2.1 前端类型（由 `ts-rs` 生成，勿手写）

```ts
export type Perm = 'r' | 'rw' | 'w';
export type Quality = 'good' | 'uncertain' | 'bad';

export interface Point {
  pid: string; name: string; unit: string;
  dataType: 'Boolean' | 'Short' | 'Word' | 'Float' | 'String';
  scale: string; perm: Perm; desc: string; enabled: boolean;
  addr?: string; di?: string;
  byteOrder?: 'big' | 'little';
  wordOrder?: 'highFirst' | 'lowFirst';
}

export interface GatewayConfig {
  revision: number;
  drivers: Driver[]; channels: Channel[]; devices: Device[];
  points: Record<string, Point[]>;
  alarmRules: AlarmRule[]; forwardTargets: ForwardTarget[];
  system: SystemConfig; templates: PointTemplate[];
}

/** 运行时值：独立于配置，由 WS 推送 */
export interface PointValue {
  devId: string; pid: string;
  value: number | string | null;   // BAD 时 null，不用旧值或 0 冒充
  quality: Quality;
  reason?: QReason;
  sampleTsMs: number;
}
```

### 2.2 现有前端模型 → 接口字段

| 现有（`js/*.js`） | 接口 | 备注 |
|---|---|---|
| `channelConfigs[chId]` | `Channel` | `label` 改名 `name`；`devices` 计数改为派生 |
| `driverConfigs[id]` | `Driver` | `acq.cycle` → `acq.cycleMs`（显式单位） |
| `deviceMeta[devId]` | `Device` | `ch` / `chMode` / `proto` 全部改为派生字段，不入库 |
| `devicePoints[devId][]` | `GatewayConfig.points[devId]` | `val` / `q` / `qr` 拆去运行时 `PointValue` |
| `alarmRules[]` | `AlarmRule` | `dev` / `pt` → `devId` / `pid`（统一 ID 口径） |
| `fwTargets[]` | `ForwardTarget` | `opts.MQTT` / `opts.Webhook` 拍平成 `mqtt` / `webhook` |
| `sysState` | `SystemConfig` | 分组结构保持 `net` / `time` / `log` |
| `pointTemplates[]` | `PointTemplate` | `tplSavedAt` 由 `updatedAt` 取代 |
| `cfgSnapshot()` | `GET /api/v1/config` | 现有导出 JSON 可作为迁移期的对照基线 |

---

## 3. REST 端点

统一前缀 `/api/v1`。请求/响应 `application/json`；写操作需 `If-Match: <revision>`。

> **保存粒度**：日常保存一律走分资源 `PATCH`（只提交变更字段），`PUT /config` 只用于导入 / 恢复默认。这样两个会话改不同分组或不同设备时不会互相冲突，冲突面被压到「同一个字段」。

### 3.1 配置

| 方法 | 路径 | 说明 | 返回 |
|---|---|---|---|
| `GET` | `/config` | 取全量配置 | `GatewayConfig` + 响应头 `ETag: <revision>` |
| `PUT` | `/config` | 整包替换（导入配置 / 恢复默认用） | 新 `GatewayConfig`；冲突 `409` |
| `GET` | `/channels` | 通道列表 | `Channel[]` |
| `POST` | `/channels` | 新建通道 | `Channel` |
| `PATCH` | `/channels/{id}` | 改通道参数 | `Channel` |
| `DELETE` | `/channels/{id}` | 删通道（有设备时 `409 E_CHANNEL_NOT_EMPTY`） | `204` |
| `GET` | `/drivers` · `POST` / `PATCH` / `DELETE` | 驱动实例 CRUD | 同上模式 |
| `GET` | `/devices` | 设备列表（含 `chId` / `drvId`） | `Device[]` |
| `POST` | `/devices` · `PATCH` / `DELETE` `/devices/{id}` | 设备 CRUD | 删设备级联删测点，需 `?force=true` |
| `GET` | `/devices/{id}/points` | 设备测点 | `Point[]` |
| `PUT` | `/devices/{id}/points` | 整表替换（表格批量编辑后一次提交） | `Point[]` |
| `POST` | `/devices/{id}/points` | 追加测点（自动分配 `pid`） | `Point` |
| `PATCH` / `DELETE` | `/devices/{id}/points/{pid}` | 单点改 / 删（`pid` 不回收） | `Point` / `204` |
| `GET` | `/alarm-rules` · `POST` / `PATCH` / `DELETE` | 报警规则 CRUD | `AlarmRule[]` |
| `GET` | `/forward-targets` · `POST` / `PATCH` / `DELETE` | 北向目标 CRUD（`pass` 只写不读） | `ForwardTarget[]` |
| `GET` | `/system` · `PATCH` | 系统配置读 / 写（分组级 PATCH 也行） | `SystemConfig` |
| `GET` | `/templates` · `POST` / `PATCH` / `DELETE` | 点位模板 CRUD | `PointTemplate[]` |

### 3.2 运行态与操作

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/status` | 概览页聚合：通道在线数、设备在线数、测点总数、质量分布、告警触发数、各通道负载、转发成功率、积压与重试数 |
| `POST` | `/points/{devId}/{pid}/write` | 写点位：`{ "value": 1 }` → 返回 `{ ok, pointValue }` |
| `GET` | `/history/points?ids=sim:P05,meter:P10&from=&to=&step=` | 历史序列，返回 `{ step, series: [{ devId, pid, points: [[tsMs, value\|null, quality]], gaps: [[fromMs,toMs]] }] }`；**聚合在后端**，单次 ≤ 2000 点，超出自动加大 `step` 并在 `step` 里回传实际值 |
| `GET` | `/system/info` | 型号 / 序列号 / 固件 / 运行时间 / 硬件读数（CPU、内存、分区） |
| `POST` | `/system/time/sync` | 手动触发一次 NTP 校时（返回偏差 ms） |
| `GET` | `/logs?level=&from=&to=&cursor=` | 日志分页（游标式，避免 offset 漂移） |
| `GET` | `/export` | 导出配置 JSON（等同 `GET /config` 去掉 `revision`） |
| `POST` | `/import` | 导入配置 JSON（服务端校验后整包替换） |

> `/status` 是关键点：概览页的 KPI 现在由前端自己数 DOM 和全局模型拼出来（`renderOverview()`），后端有全量数据，应该由后端算好直接给，前端不再重复统计口径。

---

## 4. WebSocket 实时通道

`GET /api/v1/stream`（协议 `v1.json`，需登录态；连接后服务端先发 `hello`）

### 4.1 帧格式

```jsonc
{ "v": 1, "seq": 1024, "ts": 1797226489613, "type": "point", "data": { /* ... */ } }
```

`seq` 服务端单调递增，客户端发现跳号即说明丢帧（应主动 `resync`）。

### 4.2 服务端 → 客户端

```jsonc
// 连接建立
{ "type": "hello", "data": { "serverTimeMs": 1797226489613, "revision": 42, "heartbeatSec": 20 } }

// 首帧全量运行态快照（之后只推增量）
{ "type": "snapshot", "data": {
    "channels": [{ "id": "com1", "connected": true, "loadPct": 45 }],
    "devices":  [{ "id": "sim", "online": true }],
    "values":   [{ "devId": "sim", "pid": "P05", "value": 36.5, "quality": "uncertain",
                   "reason": "stale", "sampleTsMs": 1797226489349 }]
} }

// 点位值增量（按设备打包，跟北向报文同构）
{ "type": "point", "data": {
    "devId": "sim",
    "values": [
      { "pid": "P01", "value": 1, "quality": "good", "sampleTsMs": 1797226489613 },
      { "pid": "P07", "value": null, "quality": "bad", "reason": "timeout", "sampleTsMs": 1797226489613 }
    ]
} }

// 其余增量（都只带变更部分）
{ "type": "device",   "data": { "id": "terminal", "online": false } }
{ "type": "channel",  "data": { "id": "com2", "connected": false } }
{ "type": "alarm",    "data": { "ruleId": "ar1", "active": true, "level": "error", "hits": 3, "atMs": 1797226489613 } }
{ "type": "forward",  "data": { "targetId": "t1", "state": "connected", "successRate": 99.2, "queue": 0, "retries": 12 } }
{ "type": "config",   "data": { "revision": 43 } }     // 配置被别处改动：前端提示或拉全量
{ "type": "time",     "data": { "timeTrusted": false, "lastSyncAtMs": null,
                                "lastSyncOffsetMs": null, "lastSyncSource": "rtc" } }
{ "type": "writeResult", "data": { "requestId": "w-8821", "devId": "sim", "pid": "P01",
                                   "ok": false, "error": "E_DEVICE_OFFLINE", "atMs": 1797226489613 } }
{ "type": "heartbeat","data": { "serverTimeMs": 1797226509613 } }
```

### 4.3 客户端 → 服务端

```jsonc
{ "type": "sub",   "data": { "topics": ["point", "alarm", "forward"] } }   // 也可只订阅当前可见设备
{ "type": "unsub", "data": { "topics": ["forward"] } }
{ "type": "resync","data": { "sinceSeq": 1000 } }
{ "type": "ping",  "data": {} }
```

### 4.4 前端消费方式（迁移要点）

- `snapshot` 建表，`point` 只按 `devId + pid` **键控更新单元格**，不再整表 `innerHTML` —— 这是原生写法最先崩的地方，也是上框架收益最大的地方；
- 值更新与「质量戳/时间戳」同帧到达，避免出现「值新、时间旧」的错位；
- 断线重连后先 `resync`，服务端若无法补齐就回一帧 `snapshot`。

---

## 5. 错误模型

```jsonc
{ "code": "E_VALIDATION", "message": "Web 管理端口必须在 1 ~ 65535 之间",
  "field": "system.net.webPort", "detail": { "value": "99999" } }
```

| HTTP | code | 场景 |
|---|---|---|
| `400` | `E_BAD_REQUEST` | 报文结构不合法 |
| `401` | `E_UNAUTHORIZED` | 未登录 / 会话过期 |
| `403` | `E_FORBIDDEN` | 角色权限不足（只读观察员改配置） |
| `404` | `E_NOT_FOUND` | 资源不存在（含已删除的 `pid`） |
| `409` | `E_REVISION_CONFLICT` | `If-Match` 与当前 `revision` 不一致 |
| `409` | `E_CHANNEL_NOT_EMPTY` | 通道下还有设备就删通道 |
| `409` | `E_DEVICE_OFFLINE` | 设备离线时下发写点位 |
| `422` | `E_VALIDATION` | 字段级校验失败，`field` 直接对应前端 `data-k` |
| `429` | `E_RATE_LIMITED` | 写点位 / 校时等操作过频 |
| `500` | `E_INTERNAL` | 兜底，不返回内部堆栈 |

**校验前移**：现有 `SYS_RULES` / `sysCheckField` 那套规则（IPv4、掩码、端口、枚举白名单）建议直接搬进 Rust 的 `validator` 派生，前端只保留「即时反馈」，最终判定以后端 `422` 为准，避免两套口径漂移。

---

## 6. 并发与保存语义

1. `GET /config` 返回 `revision`，前端保存时回传 `If-Match`；
2. 后端比对不一致 → `409 E_REVISION_CONFLICT`，响应体带最新 `revision`；
3. 前端策略：提示「配置已被其他会话修改」，提供「重新加载」/「覆盖提交（带 force）」两个选择；
4. `WS` 的 `config` 帧用于主动通知其他会话已变更，**不自动覆盖**正在编辑的草稿（现有 `sysDraft` 的草稿语义可以原样保留）。

---

## 7. 认证

- 登录：`POST /api/v1/auth/login` → `Set-Cookie: sid=...; HttpOnly; SameSite=Strict; Path=/`；
- 写操作额外校验 `X-CSRF-Token`（跟 `sid` 同源下发，双提交 Cookie）；
- WebSocket 复用同一会话 Cookie（同源部署时最简单），跨源场景改为 `GET /auth/ws-ticket` 换一次性 ticket 拼在 URL；
- 角色：`admin` / `engineer` / `viewer`，`viewer` 对所有写端点返回 `403`。

---

## 8. 部署与体积

- Rust 直接托管前端产物：`tower_http::services::ServeDir` + SPA fallback（`index.html`）；
- 前端构建产物目标：**gzip 后 < 200 KB**（网关多为 ARM + 局域网）；
- 图表：继续用现有纯 SVG 实现，或引 ECharts 时按需 `import { LineChart }` 并关掉未用组件，不要整包；
- 静态资源加 `Cache-Control: max-age=31536000, immutable`（文件名带 hash），`index.html` 用 `no-cache`。

---

## 9. 前端与后端对接的具体步骤

前提：**不引入构建、不换框架**。前端仍是 `workbench-ui.html` + `js/*.js`，只新增两层——`js/05-api-client.js`（唯一数据出入口，已包含 `GwApi / GwRepo / GwRealtime`）与后续由 Rust 模型生成的类型声明。全部接完、真要迁框架时再引 Vite。

### 阶段 0 · 环境与联调方式
| 项 | 做法 |
|---|---|
| 后端 dev server | `cargo run` 监听 `:8080` 并托管 `ui/` → 前端地址 `http://localhost:8080/`（同源，无 CORS、无 Cookie 问题） |
| 前端调试 | 直接改 `ui/js/*.js`，刷新即生效；**不要再**用 `python -m http.server` 联调 |
| 契约 fixture | 后端先放 `fixtures/config.json`、`fixtures/status.json`，前端 mock 模式直接读它 |
| 模式开关 | `localStorage.gwApiMode = 'mock' \| 'live'`，URL 加 `?api=live` 可临时覆盖 |

### 阶段 1 · 冻结 schema + 生成类型
- 后端：`backend/src/api/model.rs` 落第 2 节的结构体，`#[ts(export, export_to = "../../ui/js/types/api.d.ts")]`；
- 后端测试：`snapshot_config_json` 把序列化结果与前端 `cfgSnapshot()` 的导出逐字段比对（字段名、单位、地址格式、时间戳单位）；
- 前端：新增 `js/types/api.d.ts`（生成物，提交仓库），`js/*.js` 顶部用 JSDoc 引用做提示，不影响运行。

**验收**：`cfgSnapshot()` 的 JSON 后端 `serde` 反序列化零报错；`revision` 字段存在。

### 阶段 2 · `js/05-api-client.js` 适配层（页面一行不改）
```js
// 前端唯一的数据出入口：页面不再直接 fetch，mock 与 live 返回同一结构
const Api = (() => {
  const BASE = '/api/v1';
  let revision = 0;                                   // 来自 GET /config
  const mode = new URLSearchParams(location.search).get('api')
            || localStorage.getItem('gwApiMode') || 'mock';

  class ApiError extends Error {
    constructor(status, body){
      super(body.message || '请求失败');
      this.status = status; this.code = body.code; this.field = body.field;
    }
  }

  async function req(method, path, body, opt = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if(opt.revision !== undefined) headers['If-Match'] = String(opt.revision);
    const csrf = document.cookie.match(/(?:^|;\s*)csrf=([^;]+)/);
    if(csrf) headers['X-CSRF-Token'] = csrf[1];
    const r = await fetch(BASE + path, {method, headers, body: body ? JSON.stringify(body) : undefined});
    const data = r.status === 204 ? null : await r.json().catch(() => null);
    if(r.status === 401){ location.href = '/login'; throw new ApiError(401, {message:'未登录'}); }
    if(!r.ok) throw new ApiError(r.status, data || {});
    if(data && typeof data.revision === 'number') revision = data.revision;
    return data;
  }

  return {
    mode,
    getConfig:   () => mode === 'mock' ? Mock.getConfig()  : req('GET', '/config'),
    getStatus:   () => mode === 'mock' ? Mock.getStatus()  : req('GET', '/status'),
    patchSystem: (patch, rev) => mode === 'mock' ? Mock.ok(patch)
                 : req('PATCH', '/system', patch, {revision: rev}),
    putPoints:   (devId, points, rev) => mode === 'mock' ? Mock.ok(points)
                 : req('PUT', `/devices/${devId}/points`, points, {revision: rev}),
    writePoint:  (devId, pid, value) => mode === 'mock' ? Mock.write(devId, pid, value)
                 : req('POST', `/points/${devId}/${pid}/write`, {value}),
    connectStream: handlers => mode === 'mock' ? Mock.stream(handlers) : WsClient.connect(handlers),
    get revision(){ return revision; },
  };
})();
```
- `Mock.*` 包住现有全局模型与 `renderOverview()` 里那套统计，**保证 mock / live 结构一致**（否则页面要写两套取值逻辑）；
- `WsClient.connect()` 负责指数退避重连、`resync`、`heartbeatSec` 超时判定；
- `err.field` 原样透出，页面直接映射到 `[data-k="..."]`。

**验收**：控制台 `await Api.getStatus()` 在 mock / live 下结构一致；把后端停掉，页面只提示离线、不报 JS 错。

### 阶段 3 · 概览页（只读，最先接）
| 改动 | 内容 |
|---|---|
| `js/41-overview.js` `renderOverview()` | 入参从「读 DOM + 全局模型」改为 `await Api.getStatus()`；KPI 数值全部取接口字段 |
| 趋势图 `renderOvTrend()` | 数据来自 `/status` 的 `trend` 或 `/history/points?step=`，缺数据段用接口给的 gap 区间着色 |
| `ovLive` / 转发卡片 | 订阅 WS `point` / `forward` / `channel` 帧，只更新对应数字 |
| 失败态 | `#ovStamp` 显示「离线 · 显示最后已知数据」，恢复后自动重连刷新 |

**验收**：WS 断线 30 秒内自动重连并补数据；质量戳与北向 `pointStatus` 三态一致（GOOD/UNCERTAIN/BAD ↔ 1/2/0）。

### 阶段 4 · 系统配置（纯表单，校验最清晰）
| 改动 | 内容 |
|---|---|
| `js/46-system.js` `sysSaveConfig()` | 改为 `Api.patchSystem(diff, Api.revision)`，`diff` 只含改动分组（不再整包提交） |
| `sysValidate()` | 保留即时反馈，最终判定以后端 `422` 为准；`err.field` → `sysShowError({key: err.field})` |
| 冲突处理 | `409 E_REVISION_CONFLICT` → 弹「已被其他会话修改」，提供「重新加载 / 覆盖提交」 |
| 草稿语义 | `sysDraft` 原样保留：冲突重载时不清未保存的其他分组 |

**验收**：两个窗口同时改不同分组 → 都能保存成功；改同一字段 → 后保存方看到冲突提示，重载后草稿仍在。

### 阶段 5 · 报警规则
| 改动 | 内容 |
|---|---|
| `js/44-alarm-page.js` 规则增删改 | 走 `/alarm-rules` CRUD；删除用乐观更新（先移除条目，失败回滚并 toast） |
| 规则列表排序/筛选 | 仍在前端做（数据量小），接口只提供全量 |

**验收**：新建 → 刷新仍在；断网删除 → 条目回滚且提示失败。

### 阶段 6 · 转发目标
| 改动 | 内容 |
|---|---|
| `js/42-forward.js` 目标编辑保存 | `PATCH /forward-targets/{id}`，`opts.MQTT` / `opts.Webhook` 拍平成 `mqtt` / `webhook` |
| MQTT 密码 | `GET` 返回 `null` → 表单显示「已设置」占位；未改动就不提交该字段 |
| 可选字段勾选 | `optFields` 随目标一起 PATCH，字段名与报文示例严格一致 |

**验收**：保存后重进页面，密码位显示「已设置」；把 `unit` 取消勾选再保存，重进仍为取消。

### 阶段 7 · 工作台点位表（最后接，耦合最深）
| 改动 | 内容 |
|---|---|
| `js/30-workbench.js` 树与表格 | 设备列表 `GET /devices`，点位按设备懒加载 `GET /devices/{id}/points`（避免一次拉全量） |
| 表格编辑 | 仍本地编辑，点「保存」走 `PUT /devices/{id}/points`（整表替换 + `revision`） |
| 写点位 | 调 `Api.writePoint()` → WS `writeResult` 帧回执（`202 + requestId`，带 `waitMs` 可在 1s 内同步返回） |
| 运行值 | 由 WS `point` 帧按 `devId + pid` 键控更新单元格，**不整表重建**；倍率由后端算好，前端只做显示 |

**验收**：500 行点位表 + 30 秒 WS 值更新不掉帧、不丢选中行；写点位 1 秒内拿到回执或「总线忙」提示。

### 阶段 8 · 历史数据
- `js/45-history.js` 查询改为 `/history/points?ids=&from=&to=&step=`，**降采样由后端做**；
- 返回里带「实际使用的 step」与 gap 区间，前端据此画缺数据色带；
- 分页：日志/事件用游标式 `cursor`，不用 offset。

**验收**：查 30 天 × 10 个点位，响应体 ≤ 2000 点、首屏 < 1s。

### 阶段 9 · 认证与部署
- 登录页 + `POST /auth/login`；`401` 由 `api-client` 统一拦截跳登录；
- CSRF header 双提交（`X-CSRF-Token` ↔ `csrf` cookie）；
- Rust 侧 `ServeDir` + SPA fallback；`index.html` `no-cache`，静态资源 `immutable`；
- `viewer` 角色：写端点 `403` → 前端禁用对应按钮并提示。

**验收**：会话过期后任意操作跳登录，回来后恢复原页面；`viewer` 看不到可点的「保存」。

### 每阶段的 Definition of Done
1. 页面在 `mock` / `live` 两种模式下都能跑，`?api=mock` 可一键回落（演示不受后端进度影响）；
2. 一条 headless 断言脚本（沿用现有 `_tmp_*.js` 的写法）覆盖该阶段关键路径，跑完即删；
3. 失败路径至少覆盖：断网、`401`、`409`、`422`；
4. 在 `docs/api-contract.md` 记录该阶段实际用到的端点与字段偏差。

### 契约变更流程
改字段 → 改 `model.rs` → `cargo test`（重新生成 `api.d.ts`）→ 前端 `node --check` + 控制台类型提示 → 更新本文对应小节。**不允许**前端单方面新增字段名。

---

## 10. 已定的架构决策（原「待确认」，本轮已拍板）

| # | 问题 | 结论 |
|---|---|---|
| 1 | 配置落盘 | 单文件 `config.json` + 原子写（临时文件 → `fsync` → `rename`）+ 2~3 份轮转备份；不用 SQLite（`rusqlite` 的 ARM 交叉编译与锁成本不划算）。`revision` 存在文件内，内存态 `Arc<RwLock<GatewayConfig>>`，单写者 |
| 2 | 历史数据 | 降采样**在后端**做，前端只传 `from/to/step` 并拿回已聚合数组（单次 ≤ 2000 点、回传实际 step 与 gap）；网关本地按天分片保留 7 天，已有 TDengine 时转发入库、本地仅留 1~2 天缓冲 |
| 3 | 写点位 | 默认异步：`202 + requestId`，结果走 WS `writeResult`；另支持 `?waitMs=800` 短等待快速路径，兼顾单点写的即时反馈 |
| 4 | 多会话 | 允许并发编辑，乐观锁 `revision`；日常保存用**资源级 PATCH**（冲突面从整包缩到字段），整包 `PUT /config` 只留给导入 / 恢复默认。冲突提示带 diff，便于判断谁覆盖了谁 |
| 5 | RTC | 按「有 RTC 但不可信」处理：配置里不加字段，运行时给出 `timeTrusted` / `lastSyncAtMs` / `lastSyncOffsetMs` / `lastSyncSource`；未校时或偏差 > 5 分钟时，UI 标「未校准」，历史与告警时间打标 |

由此已同步到正文的三处：第 3 节「日常保存走分资源 PATCH」；第 4 节补充 `writeResult` 与 `time` 两类 WS 帧；第 3.2 节 `/history/points` 增加最大点数与 step 回传。
