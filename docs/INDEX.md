# 文档索引

Gateway Platform 仓库所有文档的统一入口。按主题分类，便于快速定位。

## 顶层文档

| 文档 | 说明 |
|---|---|
| [`README.md`](../README.md) | 仓库总览、快速开始、仓库约定 |
| [`docs/architecture.md`](architecture.md) | 系统架构总览（项目概述 + 整体架构图 + 文档目录） |

## 架构文档（`docs/architecture/`）

`architecture.md` 按主题拆分到子目录，按需检索：

| 主题 | 文档 | 内容 |
|---|---|---|
| 前端架构（现行） | [`architecture/frontend.md`](architecture/frontend.md) | 原生 HTML/CSS/JS 工作台结构、mock/live 双模式、live 适配桥与回归口径 |
| 前后端合并集成 | [`frontend-integration.md`](frontend-integration.md) | 字段映射表、写链路、页面能力矩阵、部署（GATEWAY_WEB_DIR）、mock 回退与回归脚本 |
| 前端状态管理（旧 Vue 设计参考） | [`architecture/frontend-state.md`](architecture/frontend-state.md) | Pinia store 设计、composable 职责边界与测试策略 |
| 前端命名规范（旧 Vue 设计参考） | [`architecture/frontend-naming.md`](architecture/frontend-naming.md) | 组件 / 文件 / Hub 页签 / 侧栏搜索索引命名与路由约定 |
| 前端配置数据流（旧 Vue 设计参考） | [`architecture/frontend-config-dataflow.md`](architecture/frontend-config-dataflow.md) | 总线→设备→点位三条写入口、唯一事实源表（ID 派生 / 默认值 / 校验 / 错误码 / 脏守卫）、仍存在的分叉与改动检查清单 |
| 前端协议名与能力（旧 Vue 设计参考） | [`architecture/frontend-protocol-names.md`](architecture/frontend-protocol-names.md) | 设备域 vs 协议工具域两套词汇与映射表、协议元数据与能力门控的唯一来源 |
| 前端 URL 参数契约（旧 Vue 设计参考） | [`architecture/frontend-url-params.md`](architecture/frontend-url-params.md) | 全量查询键归属表（导航 / 会话 / 筛选 / 表格 / 动作）、同名冲突清单与命名规则 |
| 后端技术栈 | [`architecture/backend.md`](architecture/backend.md) | Rust + Tokio + Axum + rusqlite + 北向上报技术栈与目录结构 |
| 通信协议 | [`architecture/protocols.md`](architecture/protocols.md) | REST/WS 前后端通信 + 南向采集协议 + 北向上报通道 |
| 核心模块说明 | [`architecture/modules.md`](architecture/modules.md) | 启动流程 / config / south / pipeline / queue / north / Web API / platform / engine / 目录约定 |
| 数据流 | [`architecture/data-flow.md`](architecture/data-flow.md) | 设备→采集→处理→队列→分发 完整链路 |
| 部署架构 | [`architecture/deployment.md`](architecture/deployment.md) | 目录布局 / 进程模型 / 开发联调 / ServeDir 静态托管 |
| 现场 TLS 决策 | [`architecture/tls-decision.md`](architecture/tls-decision.md) | 各链路加密现状 / 现场必答 4 问 / 分场景配置 / 已知不一致与排障速查 |
| 关键设计约束 | [`architecture/constraints.md`](architecture/constraints.md) | 稳定性 / 安全 / 资源占用 相关硬性约束 |
| 重载并发语义 | [`architecture/reload-inflight-semantics.md`](architecture/reload-inflight-semantics.md) | 热重载与在途写事务并发语义审计（ROI-18）：锁粒度、`abort_all` 实际调用点、串口/TCP 在途写结局、未验证边界；§9 记录 ROI-12 实施结果与未收敛项 |
| 数据链路不变量 | [`architecture/data-pipeline-invariants.md`](architecture/data-pipeline-invariants.md) | 数据处理链路不变量清单（ROI-17）：采集 → 换算/质量 → 虚拟点 → 队列 → 北向，58 条可判定不变量与测试缺口汇总 |
| 协议族不变量 | [`architecture/protocol-family-invariants.md`](architecture/protocol-family-invariants.md) | 次要协议族不变量清单（ROI-16）：MC / FINS / S7Comm / OPC UA / MSTP / IEC101 的读写不变量、错误映射、测试缺口与优先补测建议 |

## 开发指南

| 文档 | 说明 |
|---|---|
| [`docs/adding-a-protocol.md`](adding-a-protocol.md) | 新增南向采集协议的分步指南 + 可复制模板（注册、帧提取器、feature gate、测试清单） |

## API 契约

| 文档 | 说明 |
|---|---|
| [`docs/api-surface.md`](api-surface.md) | **全量端点清单**（REST + WebSocket，含鉴权层级与 handler）：由 `scripts/gen_api_surface.py` 从 `gateway-api/src/web/**/routes.rs` 生成，CI `--check` 校验，禁止手改 |
| [`docs/api-access.md`](api-access.md) | 访问控制域（`/api/access/*`）REST 契约：限流规则 / 计划任务 / 访问日志 / 统计 |
| [`docs/api-devices.md`](api-devices.md) | 设备运维域（`/api/devices/*`、`/api/device-groups/*`）REST 契约：通信质量 / 退避 / 健康分 / 影子 / 拓扑 / 资产 / 控制 / 分组，含已知偏差清单（原 `/api/discover` 已下线，等价能力见协议工具域 `POST /api/protocol-tools/slave-scan`） |
| [`docs/api-protocol-tools.md`](api-protocol-tools.md) | 协议工具域（`/api/protocol-tools/*`、`/api/protocols/*`）REST 契约：发帧 / 抓包 / 回放 / 探测 / 扫描 / 从站模拟 / 转换规则；**§3 明确 4 处进程内临时态及留证据方式** |

## 现场运维

| 文档 | 说明 |
|---|---|
| [`docs/点位配置与换算.md`](点位配置与换算.md) | **点位换算与协议配置参考**：读/写换算管线（scale/offset/formula + CT/PT 变比）、变比单位门控表、各协议地址与 data_type 语义、字节序、读写对称性矩阵、模板换算字段、常见误配速查 |
| [`docs/硬件规格书.md`](硬件规格书.md) | **硬件选型建议书**：选型硬约束（musl 静态链接 / 看门狗 / gpiochip0 / 串口 / RTC）、算力与内存从压测反推、**RAM/存储各档位的价值与升级判据**、3 套**固化**推荐配置（RK3568 / T527 / i.MX93，x86 已排除）的性能·型号·价格·功能·**逐件购买链接**、底板电气规格、到货验收清单、待验证项 |
| [`docs/装机前准备清单.md`](装机前准备清单.md) | **面向现场工程师**的装机前准备清单：软件产物 / 系统前置 / 硬件接法（串口驱动、稳定名、DeviceAllow）/ 完整配置 / fail-closed 安全顺序 / 许可证前置，附「看着正常其实没生效」速查表 |
| [`docs/真机验收前准备清单.md`](真机验收前准备清单.md) | **真机验收前的准备与判定单**：G 硬件接线 / H 故障注入能力 / I 判定与留档 / J 人员窗口 / K 出发前门禁五组，附 16 项验收「准备物 → 判据」对照、现场执行顺序、首跑归档步骤与「准备不足导致的表观失败」速查 |
| [`docs/真机验收checklist.md`](真机验收checklist.md) | **现场逐项打勾的执行单**：装机配置 → 硬件通路 → 重启自启与启动基线 → 物理断电续传 → 断网死信 → 其余判定项，A–H 八阶段、每项「通过/未验/失败」三态勾选与备注栏，末尾汇总签字栏与保密红线（签字件/诊断包不入 public 仓库） |
| [`docs/容量规划.md`](容量规划.md) | **点位规模 → 磁盘占用换算参考表**：点位 × 采集周期 → 每天行数 → `queue.max_rows` 建议值 → eMMC/SD 卡选型；含原始队列/聚合表/备份/WAL/journald 五项占用总账、磁盘水位四档、现场自查命令与常见误配 |
| [`docs/config-reload-matrix.md`](config-reload-matrix.md) | **配置生效矩阵**：每个配置分节保存后是热更、需重启还是纯元数据；含持久化/落盘失败语义与「新增分节必须做的 4 步」 |
| [`docs/license-签发流程.md`](license-签发流程.md) | **许可证签发的顺序依赖**：公钥落地 → 装机取码 → 签发 → 校时 → 导入 → 配点，共 8 条「必须先于否则」依赖，逐条给出代码依据与现场可见现象 |
| [`docs/故障处置卡.md`](故障处置卡.md) | 现场 6 类常见故障（证书过期 / License 到期 / NTP 失步 / 看门狗触发 / 网络切换 / 南向长时无响应）的判定入口、处置步骤与数据完整性核对口径 |
| [`deploy/monitoring/prometheus-alerts.yaml`](../deploy/monitoring/prometheus-alerts.yaml) | **数据丢弃 / 静默降级告警规则**（Prometheus，6 条）：outbox 降级内存 / 队列淘汰 / 死信增长 / 持久化丢弃 / 进程失联；**抓取鉴权与部署步骤见 [deployment.md §8.9](architecture/deployment.md#89-监控抓取与告警)**（默认 `allow_anon_read=false`，必须配 Bearer token） |
| [`docs/linux-branch-review.md`](linux-branch-review.md) | **Linux 专属分支审查报告**（部署前风险排除）：14 处 `cfg(target_os="linux")` 代码块清单、已修 **19 项** P0/P1 缺陷（两轮：看门狗 / GPIO EBUSY / failover 静默断网 / 密钥权限竞态 / 优雅停机误复位 / 北向静默无数据 / 心跳僵死检测失效 / 许可证指纹漂移；其中涉及固件分区的条目已随该能力删除失效，见文首说明）、跨平台纯函数化验证手段、长周期 soak 回归验证（3h 基线 + 2h post-fix，判定两次均通过）、真机验收清单 |

## 性能基线报告

`gateway-core/scripts/perf_baseline.py` 压测脚本产出的基线报告。解读 RSS / 队列
深度 / 吞吐数据前，**必读** [`docs/perf-rss-explanation.md`](perf-rss-explanation.md)，
否则易把「未配置北向消费 + page cache 持有」误判为泄漏。

| 文档 | 内容 |
|---|---|
| [`docs/perf-baseline.md`](perf-baseline.md) | 13 个场景的**汇总基线**（50 ~ 20 000 点）：参数与结果总表、分场景结论、读数口径（队列上限截断 / p99 饱和 / 整轮失败） |
| [`docs/perf-baseline-ci.md`](perf-baseline-ci.md) | **CI 性能基线**（GitHub Actions / Linux 4 vCPU）：固定规格 / 固定参数的 4 场景压测（s800 ~ soak2000）的产生方式与判定口径；与开发机基线不可互比 |
| [`docs/perf-knee.md`](perf-knee.md) | 150 000 点**拐点**压测：总线数 × tcp 并发矩阵；结论「吞吐 ≥ 150k 点/秒，瓶颈在测试机 CPU」 |
| [`docs/perf-rss-explanation.md`](perf-rss-explanation.md) | RSS 增长**归因**：未配置北向消费 → SQLite page cache 持有，附运维判据与复现命令 |
| [`docs/bench-baseline.md`](bench-baseline.md) | **微基准基线**（criterion 0.5）：CRC / Modbus 帧构建与校验 / 内存队列 / SQLite 周期 / DataQueue 往返的单点成本与回归判定口径 |

## 功能盘点与路线图

现行路线图与待办状态**只有一份**：[`audit-2026-11/05-剩余项ROI推荐清单.md`](audit-2026-11/05-剩余项ROI推荐清单.md)（见下节「审计与债务」）。
以下历史评审文件已归档到 `docs/archive/2026-11/`，只读追溯、不再维护状态：

| 文档 | 说明 |
|---|---|
| [`docs/archive/2026-11/functional-review-and-next-phase.md`](archive/2026-11/functional-review-and-next-phase.md) | 2026-11-03 第一版功能盘点（历史） |
| [`docs/archive/2026-11/functional-inventory-and-next-roadmap.md`](archive/2026-11/functional-inventory-and-next-roadmap.md) | 2026-11-03/04 第二版全量复核与主线 C 路线（历史） |
| [`docs/archive/2026-11/remaining-roi-backlog-2026-11.md`](archive/2026-11/remaining-roi-backlog-2026-11.md) | 2026-11-21 的 18 项 ROI 清单（历史，已被 05 取代） |
| [`docs/core-function-design-review-2026-11.md`](core-function-design-review-2026-11.md) | **核心功能设计级复核清单**（2026-11-20）：10 个核心功能域 + 15 项设计级缺口（读/写/配置/诊断，按 ROI 排序）+ 根因复盘（非路线图，仍保留） |

## 审计与债务（`docs/audit-2026-11/`）

2026-11 全量功能摸底与多轮债务治理的**现行台账**。排期、验收与遗留项一律以本目录为准：

| 文档 | 说明 |
|---|---|
| [`audit-2026-11/05-剩余项ROI推荐清单.md`](audit-2026-11/05-剩余项ROI推荐清单.md) | **现行待办总表**（2026-11-28 刷新）：全量待办合并后的 3 项剩余（ROI-14 / NB-06 / ROI-13），含工作量、价值、ROI 档与阻塞点 |
| [`audit-2026-11/02-技术债务清单.md`](audit-2026-11/02-技术债务清单.md) | 债务登记册：63 条（P0 4 / P1 38 / P2 19 / P3 2），每条含现象、现场表现、file:line 证据、定级与建议动作 |
| [`audit-2026-11/03-门禁基线与补强建议.md`](audit-2026-11/03-门禁基线与补强建议.md) | 门禁实测基线与补强方向（clippy / vue-tsc / chaos / 跨语言绑定 / 行数预算等） |
| [`audit-2026-11/04-ROI推荐清单.md`](audit-2026-11/04-ROI推荐清单.md) | 后端第 1~7 批 ROI 清单与落地记录（已完成批次保留备查） |
| [`audit-2026-11/17-前端第五轮技术债务摸底.md`](audit-2026-11/17-前端第五轮技术债务摸底.md) | 前端第五轮摸底报告：架构 / 结构 / 语义 / 文档四类发现与 file:line 证据（18 号 ROI 清单的来源） |
| [`audit-2026-11/18-前端第五轮债务ROI推荐清单.md`](audit-2026-11/18-前端第五轮债务ROI推荐清单.md) | 前端第五轮债务清单（当前剩余 0 项，A/B/C/D 档全部清零） |
| [`audit-2026-11/01-功能摸底台账.md`](audit-2026-11/01-功能摸底台账.md) | 功能摸底台账：后端路由组 / 前端 Hub / 能力矩阵的实测基线 |
| [`audit-2026-11/07-guard-check/`](audit-2026-11/07-guard-check/) | 数据链路 / 协议族 / 读写 / 重载四份守护缺口核对表 + `G-T0决议表`（16 条待定口径的定稿） |
| [`audit-2026-11/08-守护缺口总表.md`](audit-2026-11/08-守护缺口总表.md) | 93 条「没有测试盯着」的地方，归并为 9 批的补测计划与状态 |

## 审计与债务（`docs/audit-2026-12/`）

2026-12 前端体验优化评审的**现行台账**：

| 文档 | 说明 |
|---|---|
| [`audit-2026-12/01-前端体验优化评审与ROI清单.md`](audit-2026-12/01-前端体验优化评审与ROI清单.md) | **现行待办总表**：产品定位复核、现状评估（已落地项 / 6 处链路断点 / 4 处双真相 / 5 处低价值）、A/B/C/D 四批 ROI 清单（工作量·价值·风险）、明确不做项与收尾门禁 |

## 设计文档（`docs/design/`）

未实施或实施中的功能设计方案，实施完成后请更新文档内状态标注：

| 文档 | 说明 |
|---|---|
| [`docs/design/license-v2-quota.md`](design/license-v2-quota.md) | **现行模型** v2.0：license 仅约束 4 类产能配额（点数/协议数/存储天数/北向通道），调试分析功能全部免费 |
| [`docs/design/product-feature-rationalization.md`](design/product-feature-rationalization.md) | **已实施第 1–3 批与 P0 整合**：产品定位、功能 S/A/B/C/D 分级，下线 6 项 + 合并 15 项（页签 57→36，Hub 10→9） |
| [`docs/design/snapshot-upload.md`](design/snapshot-upload.md) | **已实施**：MQTT 上报模式 `stream`（默认，逐样本）/ `snapshot`（每周期每点位只发最新值），出队侧折叠方案 |
| [`tools/license-issuer/README.md`](../tools/license-issuer/README.md) | 离线授权签发工具（Ed25519）：keygen / issue 用法、私钥红线、自签发自用说明 |

## 后端（Rust：gateway-core / gateway-api / gatewayd）

| 文档 | 说明 |
|---|---|
| [`gateway-core/README.md`](../gateway-core/README.md) | Rust 引擎细节、配置说明、编译产物 |
| [`gateway-core/scripts/README.md`](../gateway-core/scripts/README.md) | CI 脚本、性能基线脚本说明 |
| [`gateway-core/tests/chaos/README.md`](../gateway-core/tests/chaos/README.md) | 混沌测试说明 |

## 前端（gateway-web，原生 HTML/CSS/JS）

> `gateway-web/` 已并入仓库并由 `gatewayd` 同源静态托管（零构建）；旧 Vue 3 前端已删除，仅留档于 tag `frontend-legacy-final` 与 `docs/legacy-frontend/`。

| 文档 | 说明 |
|---|---|
| [`../gateway-web/README.md`](../gateway-web/README.md) | 工作台交接说明、页面规格与运行方式 |
| [`frontend-integration.md`](frontend-integration.md) | 前后端合并集成说明（字段映射 / 写链路 / 能力矩阵 / 部署 / mock 回退 / 回归） |
| [`legacy-frontend/VISUAL_SPEC.md`](legacy-frontend/VISUAL_SPEC.md) | 旧 Vue 前端视觉规范（历史参考） |
| [`legacy-frontend/README.md`](legacy-frontend/README.md) | 旧 Vue 前端结构与命令说明（历史参考） |

## 桌面端（gateway-desktop）

**已冻结（2026-11）**：桌面端不再构建 / 打包 / 发布，代码保留供历史分支合并。

| 文档 | 说明 |
|---|---|
| [`gateway-desktop/README.md`](../gateway-desktop/README.md) | Tauri 桌面端结构说明与冻结声明（构建与打包流程已停用） |

## 目录命名约定

为避免混淆，仓库中与「web」相关的目录含义如下：

| 路径 | 含义 | 是否进 git |
|---|---|---|
| `gateway-web/` | 原生 HTML/CSS/JS 调试工作台（现行前端，零构建，由 gatewayd 静态托管） | 是 |
| `gateway-api/src/web/` | Rust Web API **源码模块** | 是 |
| `gateway-api/src/web/builtin_ui.html` | 编译进二进制的**兜底 UI**（静态目录缺失时的兜底页） | 是 |
| `gateway-core/ui-dist/` | 前端发布部署目录约定（gatewayd 默认 `./ui-dist`，可用 `GATEWAY_WEB_DIR` 覆盖为 `./gateway-web`）；二选一 | 否（gitignore） |
