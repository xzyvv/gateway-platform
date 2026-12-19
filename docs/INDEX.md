# Gateway Platform 文档索引

本仓库文档统一入口，仅列出**当前有效**的架构、接口与运维文档；历史评审/审计记录集中列在末尾「历史归档」，不再维护。

## 顶层文档

| 文档 | 说明 |
|---|---|
| [`README.md`](../README.md) | 仓库总览、快速开始、仓库约定 |
| [`docs/architecture.md`](architecture.md) | 系统架构总览（整体架构图 + 文档导航） |
| [`PROTOCOL_FEATURE_GATES.md`](../PROTOCOL_FEATURE_GATES.md) | 协议 / SKU / 非协议 feature 门控与发行裁剪说明 |
| [`CONTRIBUTING.md`](../CONTRIBUTING.md) | 贡献指南与提交前门禁 |

## 架构文档（`docs/architecture/`）

| 主题 | 文档 | 内容 |
|---|---|---|
| 前端架构（现行） | [`frontend.md`](architecture/frontend.md) | 原生 HTML/CSS/JS 工作台结构、mock/live 双模式、live 适配桥、页面收敛与回归口径 |
| 前后端集成 | [`frontend-integration.md`](frontend-integration.md) | 字段映射、写链路、页面能力矩阵、部署、mock 回退与回归脚本 |
| 后端技术栈 | [`backend.md`](architecture/backend.md) | Rust + Tokio + Axum + rusqlite + 北向上报技术栈与目录结构 |
| 通信协议 | [`protocols.md`](architecture/protocols.md) | REST/WS 前后端通信 + 南向采集协议 + 北向上报通道 |
| 核心模块说明 | [`modules.md`](architecture/modules.md) | 启动流程 / config / south / pipeline / queue / north / Web API / platform / engine / 目录约定 |
| 数据流 | [`data-flow.md`](architecture/data-flow.md) | 设备→采集→处理→队列→分发完整链路与数据留存边界 |
| 部署架构 | [`deployment.md`](architecture/deployment.md) | 目录布局 / 进程模型 / 开发联调 / 静态托管与反代 |
| 现场 TLS 决策 | [`tls-decision.md`](architecture/tls-decision.md) | 各链路加密现状 / 现场必答 / 分场景配置 / 排障速查 |
| 关键设计约束 | [`constraints.md`](architecture/constraints.md) | 稳定性 / 安全 / 资源占用约束与非目标声明 |
| 重载并发语义 | [`reload-inflight-semantics.md`](architecture/reload-inflight-semantics.md) | 热重载与在途写事务并发语义（含 ROI-12 结果与未收敛项） |
| 数据链路不变量 | [`data-pipeline-invariants.md`](architecture/data-pipeline-invariants.md) | 采集 → 质量规则 → 虚拟点 → 队列 → 北向可判定不变量清单 |
| 协议族不变量 | [`protocol-family-invariants.md`](architecture/protocol-family-invariants.md) | MC / S7Comm / OPC UA / IEC101 读写不变量、错误映射与测试守护 |
| 读写不变量 | [`read-write-invariants.md`](architecture/read-write-invariants.md) | 总线层与跨协议写语义不变量（W-01 ~ W-16 等） |

## 开发指南

| 文档 | 说明 |
|---|---|
| [`adding-a-protocol.md`](adding-a-protocol.md) | 新增南向采集协议的分步指南 + 可复制模板（注册、帧提取器、feature gate、测试清单） |

## API 契约

| 文档 | 说明 |
|---|---|
| [`api-surface.md`](api-surface.md) | **全量端点清单**（REST + WebSocket，含鉴权层级与 handler）：由 `scripts/gen_api_surface.py` 从 `gateway-api/src/web/**/routes.rs` 生成，CI `--check` 校验，禁止手改 |
| [`api-access.md`](api-access.md) | 访问控制域（`/api/access/*`）：限流规则 / 访问日志 / 统计 |
| [`api-devices.md`](api-devices.md) | 设备域通用响应约定与已下线端点说明 |
| [`api-protocol-tools.md`](api-protocol-tools.md) | 协议工具域（`/api/protocol-tools/*`、`/api/protocols/*`）：发帧 / 抓包 / 探测 / 扫描 / 从站模拟与临时态口径 |
| [`api-error-codes.md`](api-error-codes.md) | 业务错误码表与 HTTP 映射 |

## 现场运维

| 文档 | 说明 |
|---|---|
| [`点位配置与换算.md`](点位配置与换算.md) | 读/写换算管线（scale/offset/formula + CT/PT 变比）、单位门控、各协议地址与 data_type、字节序、读写对称性、模板字段与误配速查 |
| [`硬件规格书.md`](硬件规格书.md) | 硬件选型建议书：选型约束、算力/内存/存储配置、底板电气规格、到货验收与待验证项 |
| [`装机前准备清单.md`](装机前准备清单.md) | 面向现场工程师的装机前准备清单：软件产物 / 系统前置 / 硬件接法 / fail-closed 安全顺序 / 速查表 |
| [`真机验收前准备清单.md`](真机验收前准备清单.md) | 真机验收前的准备与判定单：硬件接线 / 故障注入 / 判据 / 人员窗口 / 出发前门禁 |
| [`真机验收checklist.md`](真机验收checklist.md) | 现场逐项执行单：装机配置 → 硬件通路 → 重启自启 → 断电续传 → 断网与数据可靠性 |
| [`容量规划.md`](容量规划.md) | 点位规模 → 磁盘占用换算、队列上限建议、eMMC/SD 卡选型与现场自查 |
| [`config-reload-matrix.md`](config-reload-matrix.md) | 配置生效矩阵：每个配置分节保存后是热更、需重启还是纯元数据 |
| [`故障处置卡.md`](故障处置卡.md) | 现场常见故障（证书 / NTP / 看门狗 / 网络切换 / 南向无响应 / 磁盘损坏）处置口径 |
| [`deploy/monitoring/prometheus-alerts.yaml`](../deploy/monitoring/prometheus-alerts.yaml) | Prometheus 告警规则（队列淘汰 / 持久化丢弃 / outbox 降级 / 进程失联） |

## 性能基线

`gateway-core/scripts/perf_baseline.py` 压测脚本产出的基线报告；解读 RSS / 队列深度 / 吞吐前先读 [`perf-rss-explanation.md`](perf-rss-explanation.md)。

| 文档 | 内容 |
|---|---|
| [`perf-baseline.md`](perf-baseline.md) | 13 个场景汇总基线（50 ~ 20 000 点）：参数、结果、读数口径 |
| [`perf-baseline-ci.md`](perf-baseline-ci.md) | CI 性能基线（Linux 4 vCPU 固定规格）产生方式与判定口径 |
| [`perf-knee.md`](perf-knee.md) | 150 000 点拐点压测：总线数 × tcp 并发矩阵 |
| [`perf-rss-explanation.md`](perf-rss-explanation.md) | RSS 增长归因：未配置北向消费 → SQLite page cache 持有 |
| [`bench-baseline.md`](bench-baseline.md) | 微基准基线（criterion 0.5）：CRC / Modbus 帧 / 队列 / SQLite 往返 |

## 实施设计说明

| 文档 | 说明 |
|---|---|
| [`design/snapshot-upload.md`](design/snapshot-upload.md) | **已实施**：MQTT 上报模式 `stream`（逐样本）/ `snapshot`（每周期每点位只发最新值）与出队折叠方案 |

## 前端与后端子文档

| 文档 | 说明 |
|---|---|
| [`gateway-web/README.md`](../gateway-web/README.md) | 前端工作台运行模式、目录结构、契约文件与校验命令 |
| [`gateway-core/README.md`](../gateway-core/README.md) | Rust 引擎细节、配置说明、编译产物 |
| [`gateway-core/scripts/README.md`](../gateway-core/scripts/README.md) | CI 脚本、性能基线脚本说明 |
| [`gateway-core/tests/chaos/README.md`](../gateway-core/tests/chaos/README.md) | 混沌测试说明 |
| [`gateway-desktop/README.md`](../gateway-desktop/README.md) | 已冻结的 Tauri 桌面端说明（不参与构建/发布） |

## 历史归档（不反映现状，不再维护）

以下文档为历史审计/评审记录，其中引用的旧 Vue 前端、已删除功能与文件行号仅供追溯：

- 2026-11 审计与债务台账：`docs/audit-2026-11/`（功能摸底、技术债务、ROI 与守护缺口）
- 2026-12 旧 Vue 前端体验评审：`docs/audit-2026-12/`
- 更早功能盘点归档：`docs/archive/2026-11/`
- 历史专项记录：[`linux-branch-review.md`](linux-branch-review.md)、[`core-function-design-review-2026-11.md`](core-function-design-review-2026-11.md)
