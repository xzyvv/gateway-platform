# 后端技术栈（gateway-core / gateway-api / gatewayd）

> Gateway Platform 文档子页：原 [architecture.md](../architecture.md) 第 4 节独立成页，便于按主题检索与维护。
>
> 三个 Rust crate：引擎库 `gateway-core`（配置 / 采集 / 北向 / 队列 / 平台）、Web API 面 `gateway-api`（axum + tower，原 `gateway-core/src/web`）、可执行 `gatewayd`（启动编排 + `main` 入口）。

---

## 4. 后端技术栈（gateway-core / gateway-api / gatewayd）

### 4.1 运行时与基础

| 技术 | 版本 | 用途 |
|---|---|---|
| **Rust** | edition 2021 | 主语言，强调内存安全与零成本抽象 |
| **Tokio** | ^1 (full) | 异步运行时，驱动串口采集、网络 IO、定时调度、Web 服务 |
| **Serde / serde_json** | ^1 | 配置与 API 响应的序列化/反序列化 |
| **anyhow / thiserror** | ^1 / ^1 | 错误处理（可传播错误 + 自定义错误类型） |
| **parking_lot** | ^0.12 | 高性能锁（Mutex/RwLock） |
| **once_cell** | ^1 | 全局单例 / 延迟初始化 |
| **chrono** | ^0.4 | 时间处理 |
| **tracing / tracing-subscriber / tracing-appender** | ^0.1 / ^0.3 / ^0.2 | 结构化日志（JSON + env-filter + 文件滚动） |

### 4.2 Web 服务

| 技术 | 版本 | 用途 |
|---|---|---|
| **Axum** | ^0.7 | Web 框架（REST + WebSocket），`gateway-api/src/web/mod.rs` 注册全部路由 |
| **Tower** | ^0.4 | `ConcurrencyLimitLayer` 并发限流（64） |
| **tower-http** | ^0.5 | `CompressionLayer`(gzip)、`CorsLayer`(跨域)、`CatchPanicLayer`(防 panic 泄漏) |

### 4.3 存储

| 技术 | 版本 | 用途 |
|---|---|---|
| **rusqlite** | ^0.31 (bundled) | SQLite 数据库（WAL 模式），存历史缓冲 `data_queue.db`、MQTT outbox `mqtt_outbox.db`、配置域共享库 `config_versions.db` |

### 4.4 北向上报

| 技术 | 版本 | 用途 |
|---|---|---|
| **rumqttc** | ^0.24 | MQTT 客户端（rustls TLS + WebSocket），QoS1 ACK 确认 + 离线 outbox |
| **reqwest** | ^0.12 | Webhook HTTP 上报（rustls TLS，`default-features = false`） |
| **async-opcua** | ^0.19 | OPC UA Client（南向采集）；server 组件仅用于测试桩（北向 Server 已下线） |

### 4.5 数据处理

| 技术 | 版本 | 用途 |
|---|---|---|
| **evalexpr** | ^11 | 公式表达式求值，点位级工程量换算公式（`engine/formula.rs`，由南向 `decode.rs::convert_value()` 调用） |

### 4.6 南向采集

| 技术 | 版本 | 用途 |
|---|---|---|
| **tokio-serial** | ^5 | 串口通信，Modbus RTU / DLT645 / CJT188 / IEC101 总线 |
| 自研协议栈 | — | Modbus RTU/TCP/ASCII、DLT645、CJT188、IEC 101/104、BACnet/IP、S7comm、三菱 MC（默认发行集 9 协议） |

### 4.7 安全与平台

| 技术 | 版本 | 用途 |
|---|---|---|
| **ring** | ^0.17 | 密码学原语（签名、哈希） |
| **rcgen / pem / x509-parser** | ^0.13 / ^3 / ^0.16 | X.509 自签名证书生成、PEM/DER 编解码、证书字段解析 |
| **validator** | ^0.18 | 配置合法性校验 |
| **arc-swap** | ^1 | 配置热加载的原子无锁替换 |
| **rsntp** | ^3 | NTP 时间同步 |
| **gpiod** | ^0.2 (Linux only) | Linux GPIO 底层访问（仅用于 RS485 DE/RE 方向控制） |
| **flate2** | ^1.0 | 数据压缩 |

### 4.8 后端目录结构

```
gateway-core/src/      # 引擎库（lib）
├── config/          # 配置模型 + 加载/校验/迁移 + 模板；SQLite 运行时存储见 config/store/
├── crypto/          # 证书 / 密码 / 密钥 / base64 / sha256
├── domain/          # 中立领域常量（VALID_PROTOCOLS）
├── engine/          # 引擎基础设施：日志/指标/事件总线/健康监控/告警/审计/优雅停机
│   ├── codec/       # crc.rs 校验 + encoding.rs 二进制编解码
│   ├── formula.rs   # 点位级工程量换算公式（evalexpr；原在 pipeline::formula，上提至中立 engine 层）
│   └── model.rs     # 公共领域模型（DataPoint 等）
├── north/           # 北向：MQTT / webhook/（HTTP 回调，已拆目录）/ dispatch.rs（NorthFeed 分发）/ payload（报文构建）
├── pipeline/        # 处理管道：边缘过滤 → 质量规则/虚拟点位 → 入队 → 实时广播
│                    # 注：工程量换算（CT/PT/scale+offset）在南向 decode.rs，不在此层
├── platform/        # 平台/系统集成层：NTP 客户端 / GPIO（RS485 DE/RE）/ 看门狗（含 watchdog_flush.rs 队列落盘冲刷）
├── queue/           # 断点续传队列（SQLite WAL）
├── south/           # 南向：总线管理 / 协议栈 / 调度器
│   ├── bus/         # 串口/TCP 总线 + 帧缓冲（frame_extract.rs 仅做分发，实现归各协议 frames.rs）
│   ├── protocol/    # 默认协议采集器（modbus/dlt645/cjt188/iec101/iec104/bacnet/s7comm/mc/opcua）
│   │   └── common/  # 协议通用工具（codec/decode/model/frame_extract）
│   └── scheduler/   # 按协议+总线分组的定时调度
├── runtime/         # 运行时组件聚合（GatewayRuntime 热更新入口）
└── shared/          # 跨层共享工具：clock / cron / paths / sqlite_maintenance

gateway-api/src/web/   # Web API 面（axum + tower，原 gateway-core/src/web）：types.rs / error.rs / middleware/（鉴权/限流/请求ID/信封，已拆目录）/ api/
gatewayd/src/          # bin：main.rs 入口（#[tokio::main]）+ bootstrap/ 13 步启动流程
```

当前网关默认发行集含 9 个协议（Modbus / DLT645 / CJT188 / IEC101 / IEC104 / BACnet/IP / S7comm / 三菱 MC / OPC UA Client）。
**能力边界**：FINS 与 BACnet MS/TP 已下线删除；嵌入式北向 Server、协议转换规则、Cellular 4G、远程只读 Shell、GPIO 点位协议、北向透传/桥接与内置模拟消费者已下线。
构建期 feature 与裁剪方式见 [协议 Feature Gate 使用说明](../../PROTOCOL_FEATURE_GATES.md) 与
[协议族构建门控](protocol-family-invariants.md#0-协议族与构建门控)。

---
