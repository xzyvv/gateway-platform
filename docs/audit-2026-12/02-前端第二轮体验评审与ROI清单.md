# 前端第二轮体验评审与 ROI 推荐清单（2026-12）

> 评审范围：`gateway-web` 最新代码状态（第一轮批次 A/B/C/D 与 6 项遗留决策已全部落地，见 [`01-前端体验优化评审与ROI清单.md`](./01-前端体验优化评审与ROI清单.md)）。
> 评审目标：在「不新增功能、只做搬运 / 收敛 / 断点补齐 / 冗余删除」前提下，重新评估前端功能与页面布局是否仍有优化空间，并给出按 ROI 排序的可执行清单。
> 本轮不重复第一轮已做项。

---

## 1. 产品定位（沿用，不重开）

来源：[`docs/design/product-feature-rationalization.md`](../design/product-feature-rationalization.md) §1。

> **面向工业现场的单机协议网关控制台**：把南向设备数据稳定采上来、缓存住、转出去，让现场人员在一条动线上完成「建站 → 验证 → 排障 → 变更回滚」。

四条任务链：建站（发现/建设备 → 配点位 → 验证采集 → 配上行）、运维（巡检 → 定位 → 处置）、技术支持（抓包 / 日志 / 诊断报告）、管理（固件 / 证书 / 密钥 / 审计）。

判定原则：**P1 任务相关性**、**P2 入口唯一**、**P3 现场可用**、**P4 维护克制**。

---

## 2. 现状核对（按代码实测）

- **9 个 Hub / 30 个页签**：概览 2、设备 4、点位 2、采集调试 4、数据流水 3、上行转发 2、运维监控 4、系统 6、配置管理 3（`router/routes/index.ts:24-177` + 各 `*Hub.vue` 的 `tabs`）。
  > 第一轮文档记「33 页签」，与当前代码不一致，属文档债（见批次 F）。
- **已落地、本轮不动**：三栏弹性结构 + `EditSurface` 宽屏检查器 / 窄屏弹窗回退；全局会话条按页面语义裁剪与读写模式（`views/layout/sessionVisibility.ts:47-102`）；告警与日志合并为「系统 › 日志与审计」三分段；接入工作台一屏三段（`views/devices/Wizard.vue:22-238`）；总线高级参数与设备级字节序就地可写、配置页只读 + 深链。

**结论：用户提出的四个优化方向中，「功能整合」「布局调整」「告警与日志合并」「总线→设备→点位连续配置」均已落地。** 本轮剩余空间集中在**假成功 / 假功能**、**陈旧引用**、**建站链路最后一个跳出点**与**物理归位**。

---

## 3. 剩余优化空间（4 类）

### 3.1 假成功与假功能（第一轮漏网，优先级最高）

| 问题 | 现象 | 证据 |
|---|---|---|
| 质量规则写路径静默降级 | `create/update/delete` 在远端失败时写浏览器 localStorage 并**返回成功**；删除规则后网关仍在执行旧规则，UI 只挂「规则仅本机」徽章 | `src/api/acquisition/dataQuality.ts:138-188` |
| 登录会话管理是纯前端模拟 | 网关单 token，会话列表存 localStorage；**「强制下线」对其他会话只删本地一条记录**，不会让任何真实访问失效；`touch()` / `isLoggedIn()` 自述无生产调用方 | `src/stores/loginSessions.ts:116-170`、`src/views/system/overview/SystemOverview.vue:160-167` |
| 网关信息页「运行指标」原始 `<pre>` | 把 `/api/metrics` 解析结果渲染成 JSON 文本，与「运维监控 › 运行观测 › 运行指标」的结构化视图同源重复 | `src/views/system/overview/SystemOverview.vue:93-98`、`src/composables/system/useSystem.ts:128-141`、`src/views/ops/performance/RunObserve.vue:30` |
| 网关信息页「操作审计日志」表 | 与「系统 › 日志与审计 › 配置审计」读同一 `listAuditLogs`，双渲染双入口 | `src/views/system/overview/SystemOverview.vue:170-185` |
| 网关信息页「上行转发监控」纯指针卡 | 整卡只有一个跳转按钮，且同页上方「队列积压 › 查看断连续传」已指向同一页；文案仍写已改名的「上行服务状态」 | `src/views/system/overview/SystemOverview.vue:142-158` |

> 「系统 › 网关信息」是系统域杂物间：3 个页内 tab / 10 个区块，其中 3 块与其他页重复、1 块假功能、1 块纯指针。

### 3.2 陈旧引用（按文案找不到页面）

| 问题 | 证据 |
|---|---|
| 文案与按钮仍写「上行转发 › 上行服务状态」，实际页签为「上行状态」 | `src/views/system/overview/SystemOverview.vue:147-156` |
| 引用已下线的「拓扑图」「设备排行」 | `src/views/data/quality/DataQuality.vue:18-24` |
| 仍称「运维监控 › 队列排障」，实际已并入「上行转发 › 上行状态」 | `src/views/ops/queue/QueueTriage.vue:128`、`src/views/ops/performance/RunObserve.vue:14`、`src/views/system/SystemHub.vue:21` |
| 文档 / 注释与代码不一致（33 页签 vs 30；`navTargets.spec.ts` 注释称「19 个 Hub」） | `docs/audit-2026-12/01-*.md`、`src/router/routes/navTargets.spec.ts:99-105` |

### 3.3 建站链路剩余跳出点

| 问题 | 现象 | 证据 |
|---|---|---|
| 协议切换仍在「运行参数 › 总线」 | 切换会清空 `variant` / `tcp_addr` / `opcua`，这些字段在工作台只读 → 协议选错必须离开建站动线（第一轮决策④） | `src/views/system/config/tabs/BusConfigTab.vue`、`src/views/system/config/RuntimeConfig.vue:336-345` |
| 总线参数保存无影响范围确认 | 保存即热重载并重建该总线采集器，在采设备会短暂中断；页面有文案但无二次确认（第一轮 C 批遗留③） | `src/views/devices/wizard/WizardStepBus.vue:42-99` |
| 设备级字节序整批不覆盖模板展开点位 | 只覆盖 `config.points`，模板展开点位需逐点改（第一轮决策⑤，已知限制） | `src/views/devices/Wizard.vue:586-658` |

### 3.4 物理归位

| 问题 | 证据 |
|---|---|
| `QueueTriage.vue` 唯一宿主是「上行状态」，却仍在 `views/ops/queue/`（同 D5 口径） | `src/views/uplink/UplinkNorthStatus.vue:200-249` |
| `SlaveScan.vue` 唯一宿主是「连通与探测」，却仍在 `views/acquisition/scan/` | `src/views/acquisition/scan/SlaveScan.vue`、`src/views/ops/connection/ConnectivityBoard.vue` |
| 「设备编辑」三处宿主表现不一致（设备清单抽屉 / 工作台页内 / 点位页抽屉） | `src/views/devices/dialogs/DeviceEditDrawer.vue`、`src/views/devices/Wizard.vue:98-99` |

---

## 4. ROI 推荐清单

价值：高 / 中 / 低；工作量：人日（0.5 粒度）；风险：低 / 中 / 高。排序依据 ROI = 价值 ÷ 工作量，并优先零风险项。

### 批次 E — 消除假成功与假功能（3.5 人日，ROI 最高）

| # | 事项 | 现状证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| E1 | 质量规则**写路径禁止静默降级**：远端失败即抛错、不写本地；localStorage 只保留只读「最近一次已知规则」缓存，来源为 local 时禁用新建 / 删除 / 开关 | `api/acquisition/dataQuality.ts:138-188` | 高 | 1 | 低 | ✅ 已完成 |
| E2 | 删「登录会话管理」卡片与 `stores/loginSessions.ts`（含死代码 `touch` / `isLoggedIn`），改为指向真实手段（改密 / 轮换 API Token） | `stores/loginSessions.ts:116-170` | 高 | 1 | 低 | ✅ 已完成 |
| E3 | 删网关信息页「运行指标」原始 `<pre>`，改深链到「运维监控 › 运行观测 › 运行指标」 | `views/system/overview/SystemOverview.vue:93-98` | 中高 | 0.5 | 低 | ✅ 已完成 |
| E4 | 删网关信息页「操作审计日志」表，改深链到「系统 › 日志与审计 › 配置审计」 | `views/system/overview/SystemOverview.vue:170-185` | 中高 | 0.5 | 低 | ✅ 已完成 |
| E5 | 删「上行转发监控」纯指针卡（同页已有「查看断连续传」深链），并修正陈旧页名 | `views/system/overview/SystemOverview.vue:142-158` | 中 | 0.5 | 低 | ✅ 已完成 |

### 批次 F — 陈旧引用清零（1.5 人日）

| # | 事项 | 证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| F1 | 「上行服务状态」→「上行状态」（文案 + 按钮） | `views/system/overview/SystemOverview.vue:147-156` | 中 | 0.5 | 低 | ✅ 已完成 |
| F2 | 删已下线的「拓扑图 / 设备排行」引用 | `views/data/quality/DataQuality.vue:18-24` | 中 | 0.5 | 低 | ✅ 已完成 |
| F3 | 「运维监控 › 队列排障」统一改为「上行转发 › 上行状态」 | `views/ops/queue/QueueTriage.vue:128`、`views/ops/performance/RunObserve.vue:14` | 中 | 0.5 | 低 | ✅ 已完成 |

### 批次 G — 建站链路跳出点（4 人日）

| # | 事项 | 证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| G1 | 总线参数保存补「影响范围确认」（将重建该总线采集器、在采设备短暂中断） | `views/devices/wizard/WizardStepBus.vue:42-99` | 中高 | 0.5 | 低 | ✅ 已完成 |
| G2 | **协议切换收敛到接入工作台**（抽 `onBusProtocolChange` 共享实现，配置页改只读 + 深链） | `views/system/config/RuntimeConfig.vue:336-345` | 高 | 2.5 | 中高（会清空 variant/tcp_addr/opcua，须保留清空提示与二次确认） | ✅ 已完成 |
| G3 | 设备级字节序整批覆盖模板展开点位（需后端按模板批量覆盖） | `views/devices/Wizard.vue:586-658` | 中 | 2（含后端 1.5） | 中（**先做需求确认，否则维持已知限制**） | ✅ 已完成（语义与预览口径已确认） |

### 批次 H — 结构归位与编辑面一致性（3 人日）

| # | 事项 | 证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| H1 | `QueueTriage.vue` → `views/uplink/` | `views/uplink/UplinkNorthStatus.vue:200-249` | 低中 | 0.5 | 低 | ✅ 已完成 |
| H2 | `SlaveScan.vue` → `views/ops/connection/` | `views/acquisition/scan/SlaveScan.vue` | 低 | 0.5 | 低 | ✅ 已完成 |
| H3 | 「设备编辑」三处宿主统一到同一编辑壳 | `views/devices/dialogs/DeviceEditDrawer.vue`、`views/devices/Wizard.vue:98-99` | 中 | 2 | 中 | ✅ 已完成 |

### 批次 I — 需现场确认后执行（2 人日）

| # | 事项 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|
| I1 | 「本机浏览器通知（Webhook）」是否下线（localStorage-only，与运行参数 Webhook 同名不同物，第一轮 A6 已改名消歧） | 中 | 0.5 | 低 | ✅ 已完成（确认下线） |
| I2 | 「密钥脱敏状态」只读 4 行表是否保留 | 低 | 0.5 | 低 | ✅ 已完成（确认删除） |
| I3 | 网关信息页删完重复块后重排为 2 个页内 tab | 中 | 1 | 低 | ✅ 已完成 |

**合计约 14 人日**（不含 G3 约 12）。建议执行顺序：**E → F → G1 → H1/H2 → G2 → H3 → I → G3**。

---

## 5. 明确不做

- 不加回放 / 快照（配置版本历史已有回滚与对比，历史数据已有降采样）。
- 不再合并 Hub / 页签（9 Hub / 30 页签已收敛）。
- 不合并运行指标 / 采集统计 / 磁盘健康（第一轮 D3 已逐字段核验为同名不同源）。
- 不动三栏布局与 `EditSurface` 宽窄断点。
- 不恢复配置页的总线参数 / 设备级字节序可写（单写入口原则）。
- 不给接入工作台加回滚（每段是独立真实写入，避免误删现场刚配好的设备）。

---

## 6. 前置确认项

1. **E2**：`markLogin()` 由 `views/auth/Login.vue` 调用，`stores/auth.ts` 仅留注释；删除 store 前需一并清理调用点，避免登录流程断裂。
2. **E1**：现场是否依赖「离线编辑质量规则」——若依赖，本轮按「离线只读」口径落地（不提供写入）。
3. **E3**：实施前确认 `useSystem.metricsText` 与「运行观测 › 运行指标」读同一 `/api/metrics` 端点（已核验：`getMetrics()` + `parsePrometheusText`）。
4. **I1 / G3**：现场确认。

---

## 7. 每批收尾门禁

沿用第一轮门禁：Hub tabs 同步、侧栏搜索索引（`views/layout/menu/navIndex.ts`）、旧 URL redirect / aliases、`router/routes/navTargets.spec.ts`、`e2e/hub-tabs.spec.ts`、`router/__snapshots__/routes.spec.ts.snap`、`VISUAL_SPEC.md`、`npm run lint` / `type-check` / `test` / `e2e` / `build`、`npm run deploy:gateway`。

---

## 8. 执行记录

### 批次 E（2026-12-08，已完成）

**E1 质量规则写路径禁止静默降级**
- `src/api/acquisition/dataQuality.ts`：`createQualityRule` / `updateQualityRule` / `deleteQualityRule` 改为**只走网关**，远端失败（含响应契约不合法）直接抛错，不再回退写 localStorage；`listQualityRules` 的本地回退保留为**只读缓存**（最近一次成功读取的快照）。
- `src/views/data/quality/DataQuality.vue`：新增 `canWriteRules`（来源为 remote 才可写），来源为 local 时禁用「新建」「删除」与启用开关，并给出一行说明「当前展示的是本机缓存的规则快照，网关不执行」；徽章 tip 同步改为只读口径。
- 用例同步：`api/acquisition/dataQuality.spec.ts` 三条写回退用例改为「远端失败抛错且不写本地」；`views/data/quality/DataQuality.spec.ts` 默认来源改为 remote，新增「远端不可用时禁用写入口」用例。

**E2 删登录会话管理（假功能）**
- 删除 `src/stores/loginSessions.ts` 与 `src/stores/loginSessions.spec.ts`（含无生产调用方的 `touch()` / `isLoggedIn()`）。
- `src/views/system/overview/SystemOverview.vue`：删「登录会话管理」卡片、`sessionColumns`、`LoginSession` 类型与 `revokeSession` / `sessionList`；原位置改为如实说明：「网关只支持单 token，没有可管理的多会话列表。要让已有访问失效，请修改登录密码或到『系统 › 安全凭据』重新生成 API 密钥」。
- `src/views/auth/Login.vue` 去掉 `markLogin()` 调用；`src/stores/auth.ts` 注释改为「登录会话列表已整体删除」。
- 文档同步：`docs/architecture/frontend.md`、`docs/architecture/frontend-state.md`（store 清单）、`src/composables/README.md`。

**E3 / E4 / E5 网关信息页收敛**
- 删「运行指标」原始 `<pre>` 卡 + 骨架屏 + `System.css` 里 `.metrics` / `.sk-metrics-card` 相关规则；`useSystem` 随之**停止本页每 5s 的 `/api/metrics` 轮询**，并移除 `metrics` / `metricsText` / `metricsHtml`。
- 删「操作审计日志」表与刷新按钮，`useSystem` 不再暴露 `auditEntries` / `refreshAudit`（`auditEntries` 仅保留给备份兜底）；`router/links.ts` 新增 `auditLogLink()` 指向「系统 › 日志与审计 › 配置审计」，页面只留一行深链。
- 删「上行转发监控」纯指针卡（同页「队列积压 › 查看断连续传」已指向同一页），陈旧页名「上行服务状态」随之消失。
- 用例同步：`composables/system/useSystem.spec.ts`（指标与审计相关用例改为「不再请求 / 不再暴露」断言）、`views/system/overview/SystemOverview.spec.ts`（四个用例改为新口径）。

**门禁结果**
- `npm run type-check`（vue-tsc --noEmit）通过。
- `npm run lint` 通过。
- `npm run test`：323 个文件 / 3141 条用例全部通过。
- `npm run build` 通过。
- **未执行**：`npm run e2e`（需后端与浏览器环境）、`npm run deploy:gateway`（部署动作，未获授权）。

**已知后续项（不阻塞本批）**
- `gateway-web/scripts/verify-round5-claims.mjs` 是历史一次性校验脚本（不在 `package.json` 门禁内），其 DD-66 相关断言（`stores/loginSessions.ts` 存在、`Login.vue` 调 `markLogin`、`useSystem` 引入会话 store）已随 E2 过时，需在后续清理批次中一并处理或删除。
- `docs/architecture/frontend-naming.md` 中「登录会话」命名规则对应的实体已删除 → **已在批次 F 清理**（规则改为只保留 `回放会话` / `透传会话`）。
- 「系统 › 网关信息」在 E3–E5 之后仍保留 3 个页内 tab，I3（重排为 2 个 tab）待执行。

### 批次 F（2026-12-08，已完成）

**F1 「上行服务状态」→「上行状态」**
- 原计划指向的 `SystemOverview.vue` 文案与按钮已在批次 E5 随整卡删除；本批处理剩余真实残留：
  - `src/views/uplink/UplinkNorthStatus.vue`：页头 `SectionHeader` 标题与加载失败 toast 统一为「上行状态」（此前页签名是「上行状态」、页头却写「上行服务状态」）。
  - `docs/architecture/frontend-naming.md`：`UplinkHub` 行改为「上行配置 / 上行状态（内含队列排障抽屉与上行测试抽屉）」。

**F2 删已下线的「拓扑图 / 设备排行」引用**
- `src/views/data/quality/DataQuality.vue` 顶部提示不再引用两个已下线页面，只保留判定规则并写明「以本页『点位质量实时状态』为准」。

**F3 「运维监控 › 队列排障」→ 正确位置**
- `src/views/layout/menu/groups/ops.ts`（**用户可见菜单描述**）：删掉已迁出的「队列排障」，并把误写的「运行观测与明细」修正为实际页签名「运行观测」，补充「队列排障与断连续传在上行转发 › 上行状态」。
- `src/views/ops/queue/QueueTriage.vue`、`src/views/system/SystemHub.vue` 注释中的旧路径改为「上行转发 › 上行状态（队列排障抽屉）」。

**同源陈旧引用顺带清零（属本批范围）**
- `src/views/system/SystemHub.vue`「网关信息」页签副标题仍写「登录会话」（批次 E2 已删）→ 改为「本机浏览器通知、诊断报告与系统备份」。
- `src/router/routes/navTargets.spec.ts` 注释中的「19 个 Hub / 96 处 `name:`」→ 去掉过时数字。
- `docs/architecture/frontend-naming.md` 页签对照表按代码实测整体对账（9 Hub / 30 页签）：删除已删除组件行（`DeviceTopology`、`CommTuningHub`），标注 `DeviceBatchImport` / `DeviceBatchCommand` 为页内分段组件而非 Hub 页签，并注明「页签清单唯一真源是各 `*Hub.vue` 的 `tabs`」。
- `docs/audit-2026-12/01-前端体验优化评审与ROI清单.md` 增加修订注记：页签数实测为 30，后续以本清单为准。
- `docs/architecture/frontend-naming.md` 跨域术语「会话必须带限定词」规则：删掉已随 E2 删除的「登录会话」（`LoginSession`），保留仍存在的 `回放会话` / `透传会话`。

**门禁结果**
- `npm run lint` 通过；`npm run test`：323 个文件 / 3141 条用例全部通过；`npm run build`（含 `vue-tsc --noEmit`）通过。
- 未执行 `npm run e2e`、`npm run deploy:gateway`（同批次 E）。

**未做（不在本批范围）**
- `docs/audit-2026-11/`、`docs/archive/`、`docs/design/product-feature-rationalization.md` 中的历史记录保持原样（归档与决策留痕，不回改）。
- `gateway-web/scripts/verify-round5-claims.mjs` 仍待清理（批次 E 已知后续项）。

### 批次 G1 / H1 / H2（2026-12-08，已完成）

**G1 总线参数保存补影响范围确认**
- `src/views/devices/wizard/useBusStep.ts`：`saveBusParams` 在写入前用 `confirmAction` 确认，文案写明「保存后网关会热重载并重建总线「<端口>」的采集器，该总线上正在采集的设备会短暂中断」，确认按钮为「保存并重载」；用户取消则直接返回 `false`，不发任何写请求。
- `src/views/devices/wizard/useBusStep.spec.ts`：mock `@/utils/ui/confirm`，新增两条用例（确认文案含端口与「短暂中断」；取消时不写入配置）。

**H1 `QueueTriage.vue` 物理归位**
- `views/ops/queue/QueueTriage.vue` 与 spec → `views/uplink/`；`views/ops/queue/` 目录随之删除。
- `src/views/uplink/UplinkNorthStatus.vue` 的异步导入与 `UplinkNorthStatus.spec.ts` 的 mock 路径同步改为 `@/views/uplink/QueueTriage.vue`；文件头注释补「物理位置」说明。

**H2 `SlaveScan.vue` 物理归位**
- `views/acquisition/scan/SlaveScan.vue` 与 spec → `views/ops/connection/`（唯一宿主是「连通与探测」的 `ConnectivityBoard`）。
- 其页内「从站模拟」弹层 `SlaveSimulator.vue` 与 spec 一并归位（`SlaveScan.vue` 用相对导入引用它，留在原目录会断链）；`ConnectivityBoard.vue` 导入路径同步更新；文件头注释补「物理位置」说明。

**门禁结果**
- `npm run type-check` 通过；`npm run lint` 通过；`npm run test`：323 个文件 / **3143** 条用例全部通过（较批次 F 新增 2 条 G1 用例）；`npm run build` 通过。
- 未执行 `npm run e2e`、`npm run deploy:gateway`。

**遗留（不在本批范围）**
- `views/acquisition/scan/AutoDetect.vue`（参数探测）同样由 `ConnectivityBoard` 承载，仍在 `views/acquisition/scan/`，可按同一口径归位（需连带 `components/AutoDetectSteps.vue` / `AutoDetectSummary.vue`）。
- `views/acquisition/scan/` 其余文件（`RegisterScan` / `ScanBoard` / `ModbusAddressMap` / `components/RegisterScanGrid.vue`）的宿主是「采集调试 › 寄存器扫描」与接入工作台扫描面板，位置正确，无需移动。

### 批次 G2（2026-12-08，已完成）

**共享副作用（唯一实现）**
- `src/composables/devices/protocolMeta.ts` 新增 `busProtocolChangePatch(bus, next)`：清空 `variant` / `tcp_addr` / `opcua`；超时仅在「仍是某个协议默认值」（`isProtocolDefaultTimeout`）时跟随新协议默认值。原实现只存在于 `RuntimeConfig.onBusProtocolChange`，已删除。

**接入工作台成为协议切换的唯一可写入口**
- `src/views/devices/wizard/useBusStep.ts` 新增 `changeBusProtocol(next)`：先 `confirmAction` 说明「清空协议变体 / 对端地址 / OPC UA 认证 + 立即热重载重建采集器 + 在采设备短暂中断」，确认后 `updateBusParams` 落盘并刷新列表；失败提示明确「此处是唯一可写入口」。
- `src/views/devices/wizard/WizardStepBus.vue`：总线参数区新增「协议」下拉（`ProtocolSelector`），选择后只上抛 `change-protocol`，不改本地草稿、不进参数补丁（`PARAM_KEYS` 仍不含 `protocol`）；无 `config:write` 权限或保存中时禁用。
- `src/views/devices/Wizard.vue`：接上 `@change-protocol="changeBusProtocol"`。

**配置页协议改只读 + 深链**
- `src/views/system/config/tabs/BusConfigTab.vue`：移除 `ProtocolSelector` 与 `protocol-change` 事件，协议改为只读文本 + 「前往快速接入切换协议」按钮（带 `onb_bus` 预填深链）。
- `src/views/system/config/RuntimeConfig.vue`：删除 `onBusProtocolChange` 与 `@protocol-change` 绑定，及随之无用的 `protocolDefaultTimeoutMs` / `isProtocolDefaultTimeout` / `BusConfig` 导入；补注释说明协议切换已收敛到工作台。

**用例**
- `useBusStep.spec.ts` 新增 4 条：清空字段 + 确认文案、取消不写入、相同协议 / 未选总线不发请求、后端校验 error 不落盘。
- `WizardStepBus.spec.ts` 新增 2 条：只上抛 `change-protocol` 且不上抛参数补丁、无权限时禁用。
- `BusConfigTab.spec.ts`：原「切换协议只上抛事件」改为「协议只读 + 带总线名深链」；只读说明用例的「前往快速接入」按钮计数 2 → 3。

**门禁结果**
- `npm run type-check` 通过；`npm run lint` 通过；`npm run test`：323 个文件 / **3149** 条用例全部通过；`npm run build` 通过。
- 未执行 `npm run e2e`、`npm run deploy:gateway`。

**遗留**
- G3（设备级字节序整批覆盖模板展开点位）仍需后端按模板批量覆盖，待需求确认。
- `views/acquisition/scan/AutoDetect.vue` 物理归位（同 H2 遗留）。

### 批次 H3（2026-12-08，已完成）

**先核对差异再动手**
- 三处宿主的**表单体早已统一**（同一份 `DeviceForm` + `useDevices`），真正漂移的是壳层与动作条：
  - 设备清单：已是标准壳 `EditSurface` + `DeviceFormActions`（含「测试连接」）+ `formGuard`。
  - 接入工作台：页内卡片（一屏连贯，不能改成弹窗），但编辑态 footer 是手写的三个按钮。
  - 点位页 / 「在此建点」检查器：自建 `el-drawer` + 手写 footer，**没有「测试连接」**——改完总线 / 协议后必须跳回设备清单才能验证接线。

**改动**
- `src/views/devices/dialogs/DeviceFormActions.vue`：新增可选 `busy`（整体禁用，避免保存中重复探测 / 取消）、`saveDisabled`（无 `device.write` 权限）、`saveLabel`（宿主语境文案，默认「保存」）。
- `src/views/devices/dialogs/DeviceEditDrawer.vue`：自建 `el-drawer` → `EditSurface` + `DeviceFormActions`，接入 `useDevices` 的 `testingConn` / `testDeviceConn`，**点位页改完设备总线 / 协议后可直接测试连接**；形态固定 `force-dialog`（两个宿主都可能已占用右侧第三栏，不能再抢同一栏）。
- `src/views/devices/Wizard.vue`：设备段编辑态 footer 换成同一个 `DeviceFormActions`（保留「保存设备修改」文案与权限禁用）；新建 / 选择已有设备分支保持原样。

**门禁结果**
- `npm run type-check` 通过；`src/views/devices` + `src/views/points`：34 个文件 / 378 条用例全部通过。
- 全量门禁与 I1–I3 一并复核（见批次 I 记录）。

**口径说明**
- 工作台保留页内形态（有意为之：不破坏「总线 → 设备 → 点位」一屏连贯）。因此 H3 的「同一编辑壳」落地为：**同一表单体 + 同一动作条 + 同一守卫口径**，容器形态按动线不同。

### 批次 I1 / I2 / I3（2026-12-08，已完成）

**I1 下线「本机浏览器通知（Webhook）」（localStorage-only，非网关能力）**
- 删除 `src/composables/uplink/useWebhook.ts`、`src/stores/webhook.ts`、`src/views/system/overview/components/LocalNotifyQueuePanel.vue`。
- 移除三处事件发射器：`useLogs.ts`（log_alert）、`useConfigActions.ts`（config_saved）、`Ota.vue`（ota_started，含 `const webhook = useWebhook()`）。
- `useSystem.ts` 移除 webhook 相关导入、定义与导出；`SystemOverview.vue` 移除 Webhook 卡片、通知重试队列面板与 `notifyQueueRows`。
- 保留：`utils/urlSafety.ts`（出网 URL 安全校验）、`api` 的 `forwardWebhook` / `isTauri`、网关侧真实 Webhook（`WebhookConfigTab.vue`、`api/uplink/webhook.ts` 及其 spec）。
- 顺带清理陈旧引用：`SystemHub.vue`「网关信息」副标题去掉「本机浏览器通知」；`System.css` 删除 `.webhook-desc` / `.webhook-form` 死样式；`composables/README.md` 删除 `useWebhook` 行。

**I2 删除「密钥脱敏状态」只读表**
- `SystemOverview.vue` 删除该卡片与 `SecretState` / `SecretRow` / `SECRET_STATE_LABEL` / `MASKED_MARKERS` / `secretRows` / `secretColumns` / `loadSecretState` / `onMounted`，并清理随之无用的 import（`getConfig`、`computed`、`h`、`ElTag`、`ColumnDef`、`onMounted`）。

**I3 网关信息页重排为 2 个页内 tab（运行状态 / 审计与维护）**
- 删除「通知与会话」页签及其骨架 pane。
- 设备端死信面板 `DeviceDeadLetterPanel` 归位到「上行转发 › 上行状态」（`UplinkNorthStatus.vue`，该页原无同类面板）。
- 单 token 提示（改密 / 重新生成 API 密钥）移到「系统 › 安全凭据」（`SecurityCredentialsBoard.vue` 顶部，沿用仓库已有 `el-alert info` 样式，不新增组件）。

**用例**
- 删除对已删模块的 `vi.mock` 与相关用例：`useSystem.spec`、`useLogs.spec`、`LogView.spec`、`RuntimeConfig.spec`、`useConfigActions.spec`、`SystemOverview.spec`。
- 死信 3 个用例迁至 `UplinkNorthStatus.spec`（新增 deadLetter API mock）；`SystemOverview.spec` 审计页签索引 2 → 1。
- 语义变化（已确认可接受）：`useLogs.spec` 原「按 5s 去抖通知 webhook」改为只断言逐条计数，去抖现只作用于浏览器 Notification。

**门禁结果（与 H3 合并后复跑）**
- `npm run type-check` 通过；`npm run lint` 通过；`npm run test`：323 个文件 / **3144** 条用例全部通过；`npm run build` 通过。
- 未执行 `npm run e2e`、`npm run deploy:gateway`。

**遗留**
- `utils/urlSafety.ts:4`、`api/acquisition/deadLetter.ts:4` 注释仍提到 `useWebhook`（文件保留，仅注释过时）。
- `gateway-web/scripts/verify-round5-claims.mjs` 历史断言仍待清理。
- `views/acquisition/scan/AutoDetect.vue` 物理归位（同 H2 遗留）。

### 批次 G3（2026-12-08，已完成）

**已确认的决策**
- 覆盖语义：新增**设备级** `byte_order`，**只影响模板展开点位**（展开时优先于模板 `default_byte_order`）；显式点位仍逐条写自己的 `byte_order`，优先级不变。
- 预览口径：后端返回该设备模板展开点位数量，前端显示「显式 N 个 + 模板展开 M 个，其中 K 个已单独设置会被覆盖」。
- 不物化展开点位进 `config.points`（`export_points` 已明确警告会导致重复）。

**后端**
- `gateway-core/src/config/point.rs`：`DeviceConfig` 新增 `byte_order: Option<String>`，`serde(default)` + `skip_serializing_if`（旧配置零迁移、备份 / 导入导出零变化）+ 复用 `validate_byte_order` 校验 + `#[ts(optional)]`。
- `gateway-core/src/config/template.rs`：`expand_device` 展开取值顺序改为「设备级 → 模板默认」；`template/tests.rs` +6 单测。
- `gateway-api`：`DevicePayload.byte_order: Option<Option<String>>`（缺键 = 保留 / null = 清空 / 值 = 写入），`update_device` 写入、`create_device` 不预置（与 `address_map` 一致）。
- 新增只读接口 `GET /api/point-tools/template-expanded?device_id=<id>` → `{ device_id, template, total, expanded, error }`（`points/routes.rs:155`）；展开失败返回 `expanded=false` + `error` 而非错误码（单台设备模板损坏不应让整段预览失效）。未把计算字段塞进 `GET /api/config`；`export_points` 语义未动。

**前端**
- `src/api/generated/DeviceConfig.ts`（ts-rs 重新导出）新增 `byte_order?: string | null`；`src/api/acquisition/points.ts` 新增 `getTemplateExpandedCount()`。
- `src/views/devices/Wizard.vue`：预览改为「显式 N 个 + 模板展开 M 个，其中 K 个已单独设置会被覆盖」；应用时两路写入（`updateDevice` 写设备级 + `batchEditPoints` 写显式点位），两类失败分别提示，写完重拉点位清单；按钮不再因「无显式点位」恒灰。
- 未新增任何可写控件（唯一可写入口仍是接入工作台）；`Wizard.spec.ts` 33 → 36 条用例（只有模板展开点位 / 展开数量读取失败 / 两类写入失败分别提示）。

**门禁结果**
- `cargo test -p gateway-core --lib`：1954 passed / 0 failed；`cargo build` 通过；`cargo fmt --all -- --check` 干净。
- `npm run type-check` / `lint` / `test`（323 文件 / 3147 用例）/ `build` 全部通过（已复跑 `npm run test` 与 `cargo test -p gateway-core --lib` 复核）。
- 未执行 `npm run e2e`、`npm run deploy:gateway`。

**遗留 / 风险**
- `cargo test -p gateway-core`（含集成测试、并发）下既有 flaky 用例 `north::mqtt::outbox::tests::outbox_ack_targets_existing_row_when_duplicate`（内部 `sleep(400ms)` 竞态）会失败；单独跑与 `--lib` 均通过，与本次改动无关。
- `update_device` 采用「缺键保留」而非整行覆盖，以避免设备清单行内编辑的精简提交体清掉设备级字节序；若将来要求 PUT 严格整行覆盖，需同步让所有提交路径带该字段。
- 设备级字节序只能由 `PUT /api/devices/:id` 写入（`create_device` 忽略该字段）。

### 遗留清理（2026-12-08，已完成）

- `views/acquisition/scan/AutoDetect.vue` + spec 与 `components/AutoDetectSteps.vue` / `AutoDetectSummary.vue` 归位到 `views/ops/connection/`（唯一宿主是「连通与探测」的 `ConnectivityBoard`）；`ConnectivityBoard.vue` 导入与 `composables/README.md` 路径同步，文件头补「物理位置」说明。
- 删除 `gateway-web/scripts/verify-round5-claims.mjs`（历史一次性校验脚本，不在门禁内；其 DD-66 断言已随 E2 删除登录会话而过时）。
- `utils/urlSafety.ts`、`api/acquisition/deadLetter.ts` 注释去掉对已下线 `useWebhook` 的引用。

**门禁结果**
- `npm run lint` / `npm run test`（323 文件 / 3147 用例）/ `npm run build` 通过；`git push` 的 pre-push 门禁（type-check + lint + test + build）全绿。

**本轮收尾**
- 第二轮清单 E / F / G1 / G2 / G3 / H1 / H2 / H3 / I1 / I2 / I3 与全部遗留项均已落地，无待执行项。
