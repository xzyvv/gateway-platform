# 数据流

> Gateway Platform 文档子页：原 [architecture.md](../architecture.md) 第 7 节独立成页，便于按主题检索与维护。

---

## 7. 数据流

```
设备(Modbus/DLT645/...)
    │  串口/TCP 原始字节
    ▼
BusManager → FrameBuffer 帧提取
    │
    ▼
Collector 协议解析 → DataPoint
    │  其中 decode.rs::convert_value 完成工程量换算：
    │    raw →(formula 或 scale/offset)→ 二次侧 →(×CT×PT，按单位门控)→ 一次侧
    ▼  (mpsc 通道，背压)
ProcessingPipeline
    ├─→ EdgeProcessor (死区/变化/聚合)
    ├─→ 虚拟点位求值
    │
    ├─→ DataQueue (SQLite WAL) ──MQTT QoS1 ACK──> broker
    ├─→ RealtimeBus (broadcast) ──WS──> 前端实时页
    └─→ NorthDispatcher ──> Webhook (HTTP)

MQTT 仅作为 `NorthStatusSource` 注册健康状态，不参与 NorthFeed fan-out；
其数据面始终由 DataQueue 的 publish_loop 独立驱动。
```

> **工程量换算在采集侧，不在管道**：`convert_value()`（`south/protocol/common/decode.rs`）在协议解码时完成
> `raw →(公式或 scale/offset)→ 工程量 →(×CT×PT，按单位门控)→ 一次侧`，公式求值复用 `engine/formula.rs` 的 evalexpr。
> 协议转换模板（原 `ConvertEngine` / `convert_rules`）与嵌入式北向 Server 已下线。
> 顺序、单位门控表与写路径反算规则见 [`../点位配置与换算.md`](../点位配置与换算.md)。

### 7.1 点位归属（`DataPoint.device_id`）

`DataPoint` 携带 `device_id`，表示该点位属于哪台设备，用于下游按**设备**聚合（设备级上送报文、
Web「按设备统计通信质量 / 最后成功采集」），而不是退化成按**总线名**归类。

- **直配点位**：取 `PointConfig.device_id`；设备未配置 `id` 时为空。
- **模板展开点位**：`config/template.rs::expand_devices()` 展开时写入所属设备 ID
  （早期实现固定为 `None`，导致模板化配置下全部点位丢失归属）。
- **为空时的回退**：南向上报按 `point.device_id.as_deref().unwrap_or(&point.bus)` 归类。
- **真值源**：`Scheduler::device_status()` 的快照包含展开点位及其 `device_id`；`cfg.points`
  只有直配点位，**不能**用来反查模板化配置的点位归属（Web API 一律优先读快照，配置仅作兜底）。

### 7.2 内置模拟消费者（已下线）

原 `sim_consumer` 内置模拟消费者（配置节、指标与 `gateway-core/src/north/sim_consumer.rs`）已下线；
无 MQTT 时队列仅作为本地历史库按留存策略工作，消费者判定收敛为仅 MQTT。

---

## 7.3 数据留存与恢复边界

> 本节是**产品边界声明**，不是实现说明。交付前必须让客户知道本节内容，
> 否则「我以为数据有备份」会成为最贵的一类现场纠纷。

### 7.3.1 唯一副本

本产品形态为**单机边缘网关**（无云平台、无双机热备），因此：

- 历史数据的**唯一副本**在本机 `data_queue.db`（路径见 `gateway-core/src/shared/paths.rs`
  的 `default_db_path`，默认 `/var/lib/gateway/data_queue.db`，可由 `GATEWAY_DB_PATH` 覆盖）。
- **不存在异地副本**，也不存在集群副本。设备磁盘或整机损坏时，
  该时段的历史数据**不可恢复**。
- 交付检查单会打印本节结论（见 `deploy/verify-deploy.sh` 的 `[1g] 数据留存`），
  并写入导出的 Markdown 检查单，供客户签字留档。

### 7.3.2 已有的数据保护（及其边界）

网关已实现下列保护，覆盖**逻辑损坏**与**进程级故障**，但**不覆盖物理损坏**：

| 保护机制 | 覆盖场景 | 实现位置 |
|---|---|---|
| `synchronous=FULL` | 断电后不丢已提交数据 | `queue/storage/sqlite/db_init.rs` |
| 启动时 `PRAGMA integrity_check` + 自动从备份恢复 | SQLite 文件逻辑损坏 | `queue/storage/sqlite/db_init.rs` |
| 备份一致性（SQLite 在线备份 API + 临时文件原子 rename） | 跨 WAL 一致快照，自动纳入 `-wal` 中已提交未 checkpoint 的行；避免旧「checkpoint 在锁内、copy 在锁外」的撕裂与非原子覆盖 | `queue/storage/sqlite/wal.rs::backup_db_online`（定时备份与启动备份共用） |
| `disk_full` 标志 + 退避 | 磁盘满时退避，避免 CPU 空转 | 队列写入路径 |
| 看门狗超时前冲刷 | 重启时未持久化数据 | `platform/watchdog_flush.rs` |
| 按配置的原始/聚合保留天数清理 | 超出原始保留期的已送达数据按最旧优先丢弃；聚合表按聚合保留天数清理 | 队列保留策略（`queue.raw_retention_days` / `queue.aggregated_retention_days`，默认分别 7 天 / 30 天，可在系统设置调整，与授权无关） |

> **关键区分**：备份文件 `data_queue.db.bak` 与主库**位于同一块盘**。
> 它能救回「SQLite 文件逻辑损坏」，救不回「磁盘物理损坏」或「整机丢失」。
> 交付时必须向客户讲清这个区别。

### 7.3.3 需要审计留存时的唯一出路

客户合同若含数据留存 SLA / 审计要求，**正确的做法是定期导出**，而不是指望本地冗余：

- 导出入口：`GET /api/history/export`（见 `gateway-api/src/web/api/history/routes.rs`，
  handler 为 `history_export_csv`），前端对应 `gateway-web/js/history.js` 的导出实现。
- 导出结果应落到**网关之外**的介质（客户侧 NAS / 人工归档），
  落回本机不构成任何冗余。
- 长周期查询走降采样表 `data_queue_aggregated`（分钟桶 avg/min/max），
  导出长区间时不必逐行扫原始数据。

### 7.3.4 明确不做

- 不做本地多副本（RAID / 双盘镜像）——目标设备为低成本工控板，无冗余存储硬件。
- 不做自动异地备份推送——无云平台即无备份通道；如需自动备份，
  需客户侧提供接收端（当前形态下尚未支持自动推送，见 `docs/architecture/constraints.md` 的非目标声明）。

---
