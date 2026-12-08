# 前端体验优化评审与 ROI 推荐清单（2026-12）

> 评审范围：`gateway-web` 全量前端代码 + `docs/audit-2026-11/` 历史结论 + `docs/design/product-feature-rationalization.md` 产品定位。
> 评审目标：确定产品定位，评估最新前端功能与页面布局是否仍有优化空间，并给出按 ROI 排序的可执行清单。
> 硬约束：**原则上不增加新功能，只补全与收敛现有能力**；允许大改。
>
> **修订注记（2026-12-08，第二轮评审）**：本文「9 Hub / 33 页签」为第一轮当时口径；按最新代码实测为 **9 Hub / 30 页签**
> （概览 2 / 设备 4 / 点位 2 / 采集调试 4 / 数据流水 3 / 上行转发 2 / 运维监控 4 / 系统 6 / 配置管理 3）。
> 现状与后续清单以 [`02-前端第二轮体验评审与ROI清单.md`](./02-前端第二轮体验评审与ROI清单.md) 为准。

---

## 1. 产品定位（沿用现行结论，不重开）

来源：[`docs/design/product-feature-rationalization.md`](../design/product-feature-rationalization.md) §1。

> **面向工业现场的单机协议网关控制台**：把南向设备数据稳定采上来、缓存住、转出去，让现场人员在一条动线上完成「建站 → 验证 → 排障 → 变更回滚」。

四条任务链与判定原则：

| 任务链 | 角色 | 主战场 |
|---|---|---|
| 建站 | 建站工程师 | 发现/建设备 → 配点位 → 验证采集 → 配上行 |
| 运维 | 运维工程师 | 巡检 → 定位 → 处置 |
| 技术支持 | 研发/技术支持 | 抓包 / 日志 / 诊断报告 |
| 管理 | 管理员 | 固件 / 证书 / 密钥 / 审计 |

判定原则：**P1 任务相关性**（与四条任务链无关的不做）、**P2 入口唯一**（同一能力只有一个入口）、**P3 现场可用**（无前置负担即可开始）、**P4 维护克制**（不为假想需求预留）。

---

## 2. 现状评估

### 2.1 已经做对的部分（本轮不动）

| 方向 | 现状 | 证据 |
|---|---|---|
| 总线 → 设备 → 点位连贯配置 | **已实现**：`/devices?tab=quick-setup` 一屏三段常驻、段间无「下一步」门控、0 次路由跳转，并带验证采集与上行配置附加区 | `views/devices/Wizard.vue:22-213` |
| 设备清单新增设备后续接点位 | 已实现：保存后不关检查器，直接续接该设备点位 | `views/devices/DeviceList.vue:126-135,258-264` |
| 告警与日志合并 | 已实现：当前异常 / 实时日志 / 配置审计同在「系统 › 日志与审计」 | `views/system/logs/LogsBoard.vue:32-38` |
| 三栏弹性布局 | 已实现：HubShell 第三栏检查器 + `EditSurface` 宽屏检查器 / 窄屏弹窗回退 | `views/layout/HubShell.vue`、`components/EditSurface.vue` |
| 统一会话载体 | 已实现：全局会话条按页面语义裁剪总线/设备/点位，清单类页面只读 | `views/layout/GlobalSessionBar.vue`、`views/layout/sessionVisibility.ts` |
| 多协议统一入口 | 已实现：采集调试 Hub 收口点位读写 / 现场调试向导 / 寄存器扫描 / 报文调试 | `views/acquisition/ProtocolConsoleHub.vue` |
| 结构收敛 | 已实现：9 Hub / 33 页签（原 57），Hub 10→9 | `docs/design/product-feature-rationalization.md:4,330` |

**结论：用户提出的四个优化方向中，「功能整合」「布局调整」「告警与日志合并」已基本落地；「总线→设备→点位连续配置」也已落地。** 历史已明确判定剩余的页签合并项「收益不成立、不实施」（同上 §2.2 Step 5–7）。

### 2.2 仍然存在的优化空间（三类）

**A. 链路断点（6 处）** —— 已合并的入口之间，仍必须跳出页面才能完成的动作。

| 断点 | 现象 | 证据 |
|---|---|---|
| 点位 → 点位读写 | 点位行「更多」只有 读取/诊断/报文/历史/转换/地址换算，**没有「点位读写」**；设备行有但只带 bus+device | `views/points/components/pointColumns.ts:218-228`、`views/devices/deviceListColumns.ts:264` |
| 异常 → 诊断/设备 | 异常条目的 `to` 只有 path+tab，**不带会话**，落到诊断页要在顶栏重选设备+点位 | `composables/dashboard/useHealthSignals.ts:53-90` |
| 工作台 → 总线高级参数 | 帧格式/对端地址/通道容量/重连退避明写「请到『更多总线参数』调整」 | `views/devices/wizard/WizardStepBus.vue:80-92` |
| 工作台 → 设备级字节序 | 只给深链，唯一可写入口在运行参数 › 通信参数 | `views/devices/Wizard.vue:133-141,556-558` |
| MQTT 配置 → 连通性测试 | 配置在运行参数，测试在另一个 Hub 的另一页 | `views/system/config/tabs/MqttConfigTab.vue:8-42` vs `views/uplink/UplinkForwardConfig.vue:257-307` |
| 诊断 → 日志 | `logsLink` 只带关键词，不带 bus/device | `router/links.ts:411-418` |

**B. 双真相与术语歧义（4 处）**

| 问题 | 现象 | 证据 |
|---|---|---|
| 同一份 problems 两套渲染 | AttentionPanel 两档 error/warning + 并入配置体检 + 带处置入口；HealthProblemList 三档 critical/warning/info + code/hint + 无入口。同源 `/api/health/report` | `components/overview/AttentionPanel.vue:23-37` vs `views/ops/health/HealthProblemList.vue:40-44` |
| 两个 Webhook 同名不同物 | 运行参数 `config.webhook`（网关侧 HTTP 转发通道）vs 系统信息「变更通知（Webhook）」（浏览器本地 localStorage） | `views/system/config/tabs/WebhookConfigTab.vue` vs `views/system/overview/SystemOverview.vue:104-124` |
| 两个「Payload/模板」 | **同一字段的两个入口**（不是两个字段）：`/api/uplink/config` 读写的就是 `config.mqtt.payload_template`（`gateway-api/src/web/api/uplink/handlers/config.rs:8-22,48-52`），UI 两处都叫「Payload/模板」 | `views/system/config/tabs/MqttConfigTab.vue:118-120` vs `views/uplink/UplinkTemplate.vue:60-70` |
| 角色提示自相矛盾 | 登录页写「不区分角色」，实际密码登录也按 whoami 的 roleId 走角色矩阵 | `views/auth/Login.vue:143` vs `router/access/capabilities.ts:34-55` |

**C. 剩余低价值展示块（5 处）**

| 候选 | 依据 |
|---|---|
| 异常码速查 | 页面自认「静态知识库，不反映本网关运行期的错误次数与分布」；`views/ops/bus/ModbusError.vue:11` |
| 调度优化建议 | 只读统计 + 硬编码原理文案，不给可执行建议；`views/system/config/tabs/ScheduleOptimize.vue:24-30`（已作为 CommParamsTab 折叠块） |
| 运行指标 / 采集统计 / 磁盘健康 | 与健康报告的 KPI、成功率、磁盘水位存在重叠（**重叠度待逐字段核验**） |
| 设备健康评分行展开 / 资产台账 | 已降级为纯展示 / 纯台账；`views/devices/DeviceList.vue:83,137-153,585-627` |
| 数据压缩参数 | 参数存 localStorage，真正生效靠 `batchEditPoints` 全量覆盖全部点位；模板展开点位不在范围，会误报「已应用到 0 个点位」；`views/data/pipeline/DataCompression.vue:133-142` |
| **上送模板的「编码格式」「单条字节上限」** | **不生效的假配置**：`get_uplink_config` 硬编码返回 `encoding: "json_lines"` / `max_bytes: 4096`，`save` 只把入参原样回显、**不写入配置**；`gateway-core` 内也没有任何按 `max_bytes` 丢弃报文的实现。用户在页面上改完以为生效，刷新即回默认值 | `gateway-api/src/web/api/uplink/handlers/config.rs:17-18,106-112`；`gateway-core/src` 内 `max_bytes` 仅出现在 `engine/audit.rs`（无关局部变量） |

---

## 3. 最优方案

> **不再动菜单与页签结构**（已收敛到 9 Hub / 33 页签），把全部投入放在「链路不断点、语义不重复、入口不歧义」三件事上：补 6 处断点、消 4 处双真相、删 5 个低价值块。全部是既有能力的搬运与收敛，**不新增功能**。

排序依据：ROI = 价值 ÷ 工作量，并优先执行零风险项以尽快见到效果。

---

## 4. ROI 推荐清单

价值：高 / 中 / 低；工作量：人日（0.5 粒度）；风险：低 / 中 / 高。

### 批次 A — 断点补齐（零风险，合计约 4 人日，ROI 最高）

| # | 事项 | 现状证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| A1 | 点位行「更多」补**「点位读写」**深链（带 bus+device+point），打通「配完点位 → 读一次」 | `pointColumns.ts:218-228` | 高 | 0.5 | 低 | ✅ 已完成 |
| A2 | 工作台设备段补**「测试连接」**（复用 `DeviceFormActions` + `useDevices.testDeviceConn`） | `Wizard.vue:99` 只挂 DeviceForm；`DeviceList.vue:110,116-122` 有 | 中 | 0.5 | 低 | ✅ 已完成 |
| A3 | `PointCreateInspector` 补 `requestDeviceBusEdit` / `refreshDeviceInheritance`，使「修改设备总线」入口与其它宿主一致 | `PointCreateInspector.vue:146-152` | 中 | 0.5 | 低 | ✅ 已完成 |
| A4 | `DeviceEditDrawer` 脏守卫补 `scope`，避免切页签静默丢改动 | `DeviceEditDrawer.vue:87` | 中 | 0.5 | 低 | ✅ 已完成 |
| A5 | 总览「今日告警」卡深链修正：补 `sub=realtime`，否则过滤条件被默认分段「当前异常」静默吞掉 | `views/overview/Overview.vue`（原跳 `logs?filter=ERROR\|WARN`） | 中 | 0.5 | 低 | ✅ 已完成 |
| A6 | **术语消歧**：两个 Webhook、两个「Payload/模板」（同一字段两入口）、登录页角色提示 | 见 §2.2 B | 中 | 1 | 低 | ✅ 已完成 |
| A7 | `WebConfigTab` 删重复改密表单（改密唯一入口收敛到 `/change-password`）+ 移除「默认密码 admin/admin」明文 | `WebConfigTab.vue:125-152` | 中 | 0.5 | 低 | ✅ 已完成 |

### 批次 B — 语义统一与闭环（约 5.5 人日）

| # | 事项 | 现状证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| B1 | **异常条目处置入口修正**：problems 不带对象标识，入口必须落在不需要预选会话的页面；补齐 3 个未登记 code | `useHealthSignals.ts:53-90` | 高 | 1 | 中 | ✅ 已完成 |
| B2 | **统一 problems 渲染**：两页共用三档分级 + 问题码 + 处置入口 | `AttentionPanel.vue` vs `HealthProblemList.vue` | 中高 | 1.5 | 中 | ✅ 已完成 |
| B3 | `MqttConfigTab` 就地加**「测试当前生效配置」** | `MqttConfigTab.vue:8-42` | 高 | 1.5 | 中 | ✅ 已完成 |
| B4 | 数据压缩**双真相收敛**：真源改为点位实际配置，去掉「拨开关即全量覆盖」 | `DataCompression.vue` | 中 | 1.5 | 中 | ✅ 已完成 |
| B5 | **删除上送模板的「编码格式」「单条字节上限」**（后端不持久化的假配置） | 见 §2.2 C 末行 | 高 | 0.5 | 中 | ✅ 已完成（取「删控件」方案） |

### 批次 C — 工作台跳出点收口（约 4 人日）

| # | 事项 | 现状证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| C1 | **总线高级参数就地可改**（折叠「高级」），消除「更多总线参数」跳出 | `WizardStepBus.vue:80-92`、`QuickBusForm.vue:5-61` | 高 | 2.5 | 中（复用 BusConfigTab 字段，注意 800 行门禁） | ✅ 已完成（口径：工作台唯一可写，配置页改只读 + 深链） |
| C2 | 设备级字节序整批在工作台就地做 | `Wizard.vue:133-141,556-558` | 中 | 1.5 | 中高（工作台立即落盘 vs 字节序「草稿 + 保存并应用」语义冲突，**需先定口径**） | ✅ 已完成（口径：工作台 `batchEditPoints` 立即写入，通信参数页改只读 + 深链） |

### 批次 D — 删除低价值（约 3–4 人日，需真机确认后执行）

| # | 事项 | 现状证据 | 价值 | 工作量 | 风险 | 状态 |
|---|---|---|---|---|---|---|
| D1 | 删「异常码速查」折叠块，码表移入文档 | `ModbusError.vue:11` | 低中 | 0.5 | 低 | ✅ 已完成（2026-12-08）：折叠块与 `ModbusError.vue` 删除，码表移入 `docs/故障处置卡.md` 附录 |
| D2 | 删「调度优化建议」折叠块 | `CommParamsTab.vue:46-52` | 低 | 0.5 | 低 | ✅ 已完成（2026-12-08）：折叠块与 `ScheduleOptimize.vue` 删除 |
| D3 | 运行指标 / 采集统计 / 磁盘健康 与健康报告重叠部分收敛 | **待逐字段核验** | 中 | 2 | 中 | ⛔ 已核验，**不实施**（结论见 §8「批次 D」）：除磁盘「当前剩余 % / 档位 / 阈值」三项外，其余同名指标分属三个不同数据源且口径不同 |
| D4 | 设备健康评分行展开、资产台账 降级或下线 | `DeviceList.vue:83,137-153,585-627` | 中 | 1 | 中（资产台账现场可能要用，先确认） | ✅ 已完成（2026-12-08）：行展开健康面板与资产台账前端入口全部下线，后端端点保留 |
| D5 | `DataBuffering` 物理归位到 uplink（已被上行状态内嵌） | `UplinkNorthStatus.vue:215-219` | 低 | 0.5 | 低（纯结构，可选） | ✅ 已完成（2026-12-08）：`views/data/pipeline/` → `views/uplink/` |

**合计约 16–18 人日。** 建议执行顺序 **A → B → C → D**：A 独立可立即开工；B1 依赖后端字段确认；C2 需先做口径决策；D 需现场确认。

---

## 5. 明确不做（避免返工）

- **不再合并页签 / Hub**：已 9 Hub / 33 页签，历史已判定剩余项收益不成立。
- **不再改三栏布局**：HubShell 第三栏 + EditSurface 宽窄回退已落地。
- **告警与日志不再合并**：已是同页三分段。
- **不加回放 / 快照、协议统一新入口**：属新增功能。
- **不改通信参数的单写入口**：`CommParamsTab.vue:3-6` 的只读是刻意设计（「两处可写会让用户误判『已经保存』，工作台的立即写入还会与本页未保存草稿互相覆盖」），不要「修」回去。批次 C 已把同一原则扩展到**全部总线参数**与**设备级字节序**：可写入口唯一在接入工作台（立即落盘），`BusConfigTab` / `CommParamsTab` 只读展示 + 深链。
- **不给工作台加回滚**：`Wizard.vue:236-238` 明确「每段是独立的真实写入，放弃工作台不撤销已完成部分」，避免误删现场刚配好的设备。

---

## 6. 前置确认项（阻塞 B1 与 D 批）

1. ~~后端 `/api/health/report` 的 `problems` 是否携带 bus / device / point 标识~~ —— **已确认并落地**：后端只在三个总线级生成点（`BUS_ALL_OFFLINE` / `BUS_PARTIAL_OFFLINE` / `BUS_LOW_SUCCESS_RATE`）补 `bus`，取值是 `port_name`（不是展示名 `bus`，否则网络总线上筛不出设备）；**没有** device / point 级判定（其余 code 都是全局的），因此不做设备级扩展。前端 BUS_* 处置入口带 `fbus` 直达该总线的设备清单。见 §8「遗留项与决策项处理」决策①。
2. ~~现场是否真在用：资产台账、设备健康评分、异常码速查、运行指标、采集统计~~ —— **已确认并落地**：D1（异常码速查）/ D2（调度优化建议）/ D4（设备健康评分行展开、资产台账）现场确认可删，已在批次 D 删除；D5 结构归位已做；D3 经逐字段核验**不实施**（结论见 §8）。

---

## 7. 每批收尾门禁

沿用既有门禁（`docs/design/product-feature-rationalization.md` §收尾清单）：

1. Hub tabs 同步（`views/*/*Hub.vue` 的 `tabs`）
2. 侧栏搜索索引同步（`views/layout/menu/navIndex.ts`）
3. 旧 URL redirect / aliases 同步（`router/redirects.ts`、`router/legacyUrlMap.ts`）
4. `router/routes/navTargets.spec.ts` 阈值与白名单
5. `e2e/hub-tabs.spec.ts` 覆盖
6. `router/__snapshots__/routes.spec.ts.snap`
7. `VISUAL_SPEC.md` 视觉规范
8. `npm run lint` / `npm run type-check` / `npm test` / `npm run e2e` / `npm run build`
9. `npm run deploy:gateway` 同步 `dist` 到 `gateway-core/ui-dist`

---

## 8. 执行记录

| 批次 | 日期 | 结果 | 门禁 |
|---|---|---|---|
| A | 2026-12-08 | 7 项全部完成（A1–A7） | `type-check` ✅ · `lint` ✅ · `vitest` 325 文件 / 3171 用例 ✅ · `build` ✅ |
| B | 2026-12-08 | 5 项全部完成（B1–B5） | `type-check` ✅ · `lint` ✅ · `vitest` 325 文件 / 3174 用例 ✅ · `build` ✅ |
| C | 2026-12-08 | 2 项全部完成（C1–C2） | `type-check` ✅ · `lint` ✅ · `vitest` 326 文件 / 3181 用例 ✅ · `build` ✅ |
| 遗留项与决策项 | 2026-12-08 | 6 项决策全部落地（①–⑥），⑤ 仅记录 | `type-check` ✅ · `lint` ✅ · `vitest` 326 文件 / 3182 用例 ✅ · `build` ✅ · `cargo check --workspace` ✅ · `cargo test -p gateway-api` ✅ |
| D | 2026-12-08 | D1 / D2 / D4 / D5 完成；D3 核验后不实施 | `type-check` ✅ · `lint` ✅ · `vitest` 324 文件 / 3151 用例 ✅ · `build` ✅（本批未改后端，未重跑 cargo） |

### 批次 A 改动清单

| # | 文件 | 改动 |
|---|---|---|
| A1 | `views/points/components/pointColumns.ts`、`views/points/PointList.vue` | 点位行「更多」新增「点位读写」，用 `testerLink({ device, bus, point })` 带齐会话键 |
| A2 | `views/devices/Wizard.vue` | 设备段（新建 / 编辑）新增「测试连接」，复用 `useDevices().testDeviceConn`；选「已有设备」时不显示（表单未挂载） |
| A3 | `views/points/dialogs/PointCreateInspector.vue` | 挂载 `DeviceEditDrawer`，补 `requestDeviceBusEdit` / `refreshDeviceInheritance`（重拉设备后只重刷继承字段） |
| A4 | `views/devices/dialogs/DeviceEditDrawer.vue` | 脏守卫加 `{ scope: route.path }`，切页签 / 跳路由同样拦截 |
| A5 | `views/overview/Overview.vue`、`Overview.spec.ts` | 「今日告警」卡深链补 `sub=realtime`，过滤条件不再被默认分段吞掉 |
| A6 | `views/auth/Login.vue`、`views/system/config/tabs/MqttConfigTab.vue`、`views/uplink/UplinkTemplate.vue`、`views/system/overview/SystemOverview.vue` + 2 个 spec | 「Payload 模板」统一为「上送模板」并互指；「变更通知（Webhook）」改为「本机浏览器通知（Webhook）」并写明网关不参与发送；登录页角色提示按实际权限模型改写 |
| A7 | `views/system/config/tabs/WebConfigTab.vue` | 删除内嵌改密表单与默认密码明文，改为状态标签 + 「前往修改密码」跳转 `/change-password` |

### 批次 A 期间新暴露的邻居债务

1. **上送模板的「编码格式」「单条字节上限」是不生效的假配置**（后端不持久化、不执行）——已在 B5 按「删控件」方案处理。
2. 「今日告警」卡统计的是后端 `today_alerts`（日志口径），与健康 `problems` 是两套数据源；卡片文案已按日志口径对齐，两者长期并存仍需在后续批次收敛。

### 批次 B 改动清单

| # | 文件 | 改动 |
|---|---|---|
| B1 | 新增 `utils/health/problemAction.ts`；`composables/dashboard/useHealthSignals.ts` | 问题码 → 处置入口抽成唯一真源。修正：`QUEUE_*` 从 `/ops?tab=task-diagnosis`（需要会话、必然空态）改为 `/uplink?tab=north-status`（队列观测与处置已并入该页）；补登 `QUEUE_DATA_EVICTED` / `DEAD_LETTER_PENDING` / `DEAD_LETTER_UNAVAILABLE` 三个原先退化为「查看健康报告」的 code；`BUS_*` 补 `tab=devices` |
| B2 | `components/overview/AttentionPanel.vue`、`views/ops/health/HealthProblemList.vue`、`useHealthSignals.ts` | `HealthSignal` 增加 `level`（三档）与 `code`；AttentionPanel 徽章改走 `problemLevelMeta`（严重/警告/提示）并显示问题码，不再自造两档「异常/提醒」；HealthProblemList 补处置入口按钮，与「当前异常」共用同一映射 |
| B3 | 新增 `utils/uplink/explainMqttTestError.ts`；`views/system/config/tabs/MqttConfigTab.vue`、`views/uplink/UplinkForwardConfig.vue` | MQTT 配置页新增「测试当前生效配置」：复用 `testUplink(send=true)` 真实发一条；按钮与提示写明「未保存的修改不参与测试」。失败原因解释抽成两页共用 |
| B4 | `views/data/pipeline/DataCompression.vue` | 删除 localStorage（`compression_config`）这一第二真源，参数改为从点位实际配置推导；点位不一致时显示「X 个开 / Y 个关」并说明开关是「待应用值」；`@change` 隐式全量覆盖改为显式「应用到全部 N 个点位」按钮 |
| B5 | `views/uplink/UplinkTemplate.vue` | 删除「编码格式」「单条字节上限」两个不生效控件，改为如实说明实际行为（JSON Lines、网关侧不限单条字节） |

### 批次 B 期间新暴露的邻居债务

1. **后端 `problems` 结构缺对象标识**（`gateway-api/.../status/report.rs:65-72` 的 `health_problem` 只写 level/code/message/hint）。当前靠「入口不落在需要会话的页面」绕开；若要让「总线 X 全部离线」直接跳到该总线的设备清单，仍需后端在 problem 上补 `bus` 字段（属补全既有信息，非新增功能）。**待决策** → **已决策①并落地**（见 §8「遗留项与决策项处理」）。
2. **上送模板与 `mqtt.payload_template` 仍是同一字段的两个写入口**（`/api/uplink/config` 与运行参数 › MQTT › 高级）。本批只做了术语统一与假配置清理，**未收敛入口**（违反 P2 入口唯一）。**待决策** → **已决策②并落地**：上送模板页改只读 + 深链，唯一可写入口留在运行参数 › MQTT › 高级。
3. `UplinkConfig` DTO 仍保留 `encoding` / `max_bytes` 字段且后端仍回显，只是前端不再提供编辑；若后续要真正支持编码与字节上限，需后端落地持久化与执行。→ **已决策⑥并落地**：DTO 与前端类型同步删除两个字段（`export_template` 仍按原样返回，不动）。

### 批次 C 改动清单

| # | 文件 | 改动 |
|---|---|---|
| C1 | 新增 `components/industrial/BusParamFields.vue`（+ spec） | 把「一条已有总线的全部参数」（波特率 / 校验位 / 数据位 / 停止位 / 对端地址 / 协议变体 / OPC UA 认证 / IEC104 公共地址长度 / TCP 并发 / 通道容量 / RS485 方向引脚 / 重连退避）抽成唯一字段实现，改动以局部补丁 `update:bus` 上抛；`readonly` 态一律不上抛 |
| C1 | `views/devices/wizard/WizardStepBus.vue` | 选中总线后在本页就地可改全部参数：草稿 + 只上抛**改动过的字段**（不整条覆盖），保存即落盘并热重载；删除「更多总线参数」跳出；无 `config.write` 时整段只读 |
| C1 | `composables/devices/useDevices/options.ts`、`views/devices/wizard/useBusStep.ts` | `updateBusCommParams` / `BusCommParams` → `updateBusParams` / `BusParamsPatch`（`Partial<BusConfig>` 合并，仍走 `POST /api/config/validate` 拦截 error）；`saveBusCommParams` → `saveBusParams` |
| C1 | `views/system/config/tabs/BusConfigTab.vue`（+ spec） | 同一批参数改只读展示（复用 `BusParamFields` 的 `readonly`）+ 顶部「前往快速接入」深链；本页仅保留总线身份（名称 / 协议）与删除（仍是「草稿 + 保存并应用」） |
| C2 | `views/devices/Wizard.vue`（+ spec） | 点位段新增设备级字节序整批控件：选择只预览影响范围（取 `GET /api/config` 的 points，与实际写入同一口径）→ 二次确认 → `batchEditPoints` **立即写入网关** → 重拉点位清单；删除原「统一本设备字节序」深链 |
| C2 | `views/system/config/tabs/CommParamsTab.vue`（+ spec） | 设备级字节序改只读展示（当前字节序 + 已配置点位数）+ 深链；删除下拉、影响预览与「应用到该设备全部点位」（不再写宿主草稿） |
| C2 | `router/links.ts`、`router/links.spec.ts` | 删除已无消费者的 `commParamsSectionLink`；`busConfigSectionLink` 注释改为「只读展示」口径（仍被「读取失败 → 核对总线参数」使用） |

### 批次 C 期间新暴露的邻居债务

1. **协议切换仍留在「运行参数 › 总线」**（草稿 + 保存并应用），而切换会清空 `variant` / `tcp_addr` / `opcua`（`RuntimeConfig.vue:336-345`）——这些字段现已只读，用户改完协议必须到工作台补填（配置页已给深链）。是否把协议切换也收敛到工作台（需把 `onBusProtocolChange` 的副作用抽成共享实现）**待决策** → **已决策④**：协议切换不搬到工作台，配置页在「网络类协议缺对端地址」时给「前往快速接入补填」深链（带 `onb_bus` 预填）。
2. **设备级字节序整批只覆盖 `config.points`**（模板展开点位不在其中，UI 文案已如实说明）。模板展开点位的字节序仍只能逐点改或改模板，与 B4 数据压缩同一口径。**待决策**（是否需要后端提供按模板批量覆盖）→ **已决策⑤**：整批维持现状，记为已知限制（见 §8「遗留项与决策项处理」）。
3. **工作台保存总线参数会立即热重载并重建该总线采集器**（`BusParamFields` 的通道容量提示已写明「改完保存即重建该总线」），正在采集的设备会短暂中断；工作台按 §5 不加回滚，也未做「影响范围」二次确认（总线参数保存只有后端 `validate` 拦截）。若现场反馈误触，再评估是否补确认。

### 遗留项与决策项处理（2026-12-08，批次 D 之前）

批次 A–C 暴露的邻居债务已逐项定口径并落地；本轮仍遵守「不新增功能，只补全与收敛」。

| 决策 | 口径 | 落地方式 |
|---|---|---|
| ① problems 补对象标识 | 只补**总线级** `bus`，取值 `port_name`；不做 device / point 级判定 | 后端 `BusHealth` 增 `port_name` 字段 + `bus_health_problem`；前端 `problemActionFor(code, bus)` 给 BUS_* 追加 `fbus`（设备清单筛选键，不占会话键 `bus`） |
| ② 上送模板写入口收敛 | 「上送模板」页只读，唯一可写入口是「运行参数 › MQTT › 高级」 | 页面去掉保存 / 导入 / 模板库填充 / 插入变量 / 启用开关 / 脏守卫，改为只读展示 + 「前往运行参数 › MQTT › 高级」深链；上行测试的「配置页」跳转同步指向该入口 |
| ③ 「今日告警」卡 | 保留卡片与数据源，只标注口径与已知局限 | 标签行加行内限定词「越限 + 积压」，`title` 写全口径与局限；CSS 只加行内样式，不撑高卡片（守住 1366×768 首屏收敛） |
| ④ 协议切换 | 不搬到工作台；缺必填项时给补填深链 | `BusConfigTab` 按「网络类协议（transport=tcp）缺 `tcp_addr`」这一**无状态**条件渲染提示 + 「前往快速接入补填」深链（`onb_bus` 预填该总线）；Modbus 留空走串口不提示 |
| ⑤ 设备级字节序整批 | 维持现状，仅记录为已知限制 | 不改代码，见下方「已知限制」 |
| ⑥ `UplinkConfig` 的 `encoding` / `max_bytes` | 后端 DTO 删除，前端类型同步收敛 | `UplinkConfigDto` / `SaveUplinkConfigRequest` 去字段与默认值函数；`src/api/uplink/uplink.ts` 去字段并删除 `saveUplinkConfig` / `importTemplate` 两个已无消费者的写方法（`export_template` 仍按原样返回，不动） |

**「今日告警」的真实口径（决策③，已核验）**：`today_alerts` = Metrics 的 `daily_alerts` 当日滚动计数器（`roll_day_if_needed`，UTC 跨日清零），只累加两类——测点越限触发（`engine/alarm.rs` 的 `send_alarm` → `inc_alarm_trigger`）与队列积压等级进入/升级（`queue/mod.rs` 的 `backlog_alarm_edge`）；磁盘水位（`inc_disk_alarm_trigger`）与队列淘汰（`inc_queue_eviction_alarm_trigger`）**不计入**，没有点位告警规则时恒为 0。它既不是健康 `problems`，也不是日志条数。

#### 改动清单

| 决策 | 文件 | 改动 |
|---|---|---|
| ① | `gateway-api/src/web/api/system/handlers/status/report.rs`（+ `tests.rs`） | `BusHealth` 增 `pub port_name: String`；新增 `bus_health_problem(level, code, message, hint, bus)`，三个 BUS_* 生成点改用它并传 `port_name`；新增两条测试（总线问题带 `port_name`、非总线问题不带 `bus`） |
| ① | `src/api/system/status.ts`、`src/utils/health/problemAction.ts`、`src/composables/dashboard/useHealthSignals.ts`、`src/views/ops/health/HealthProblemList.vue`（+ `useHealthSignals.spec.ts`） | `HealthProblem` 增可选 `bus?`；`problemActionFor(code, bus?)` 对 BUS_* 追加 `fbus`（空串/空白退回全部设备，非总线 code 不追加）；两处渲染统一走该函数 |
| ② | `src/views/uplink/UplinkTemplate.vue`（+ `.css`、spec） | 改只读：删保存 / 导入 / 启用开关 / 模板库 / 插入变量，模板内容 `readonly`，新增只读说明与「前往运行参数 › MQTT › 高级」深链；变量表去掉「插入」动作列 |
| ② | `src/composables/uplink/useUplinkConfig.ts`（+ spec） | 去掉 `saving` / `saveConfig` / `triggerImport` / `handleImport` / `importInput` / `applyTemplate` / `insertVar` / `selectedTemplateId` 与脏守卫；`cfg` 初值不再塞默认模板（读取失败时如实展示空模板）；新增 `goMqttConfig()` |
| ② | `src/composables/uplink/useUplinkTester.ts`、`src/views/uplink/UplinkTester.vue`、`src/views/uplink/UplinkHub.vue`、`src/views/uplink/UplinkConfig.vue`、`src/views/system/config/tabs/MqttConfigTab.vue`（+ spec） | 上行测试的「配置页」改跳 `mqttConfigSectionLink()`，沙盒提示与页签副标题改为「只读展示 / 在运行参数 › MQTT › 高级修改」；MQTT 页提示改为「本页是唯一可写入口」 |
| ③ | `src/views/overview/Overview.vue`、`Overview.css`（+ spec） | 卡片 `title` 写全口径与局限；标签行加 `.sum-lbl-note`「越限 + 积压」；`alertLogsLink` 注释按核验结果改写（不再称「日志口径」） |
| ④ | `src/views/system/config/tabs/BusConfigTab.vue`（+ spec） | 新增 `needsEndpoint(bus)`（transport=tcp 且 `tcp_addr` 空）与 `goFillBus(bus)`（`onboardingLink({ bus: port_name })`）；缺参数时渲染 `.fill-note` 告警提示 + 补填深链 |
| ⑥ | `gateway-api/src/web/api/uplink/mod.rs`、`handlers/config.rs`、`tests.rs`；`src/api/uplink/uplink.ts`（+ `uplink.spec.ts` 等夹具） | DTO / 请求体删除 `encoding` / `max_bytes` 与两个默认值函数；前端 `UplinkConfig` 同步删除并移除两个写方法；同步 `useUplinkTester.spec.ts` / `ConnectionTest.spec.ts` / `e2e/write-flows-2.spec.ts` 夹具 |

#### 已知限制（决策⑤，本轮不改代码）

设备级字节序整批（工作台 `batchEditPoints` 立即写入）**只覆盖 `config.points`**：模板展开出来的点位不在范围内，只能逐点改或改设备模板，与 B4 数据压缩同一口径。后端目前没有按模板批量覆盖的接口，是否补齐留待现场反馈。

#### 门禁

`npm run type-check` ✅ · `npm run lint` ✅ · `npm test`（326 文件 / 3182 用例）✅ · `npm run build` ✅ · `cargo check --workspace` ✅ · `cargo test -p gateway-api` ✅

### 批次 D（2026-12-08，删除低价值）

口径：**只删前端展示与已无消费者的封装**，后端端点全部保留在 API 面（`/api/diagnostics/modbus-errors*`、`/api/diagnostics/schedule-optimize`、`/api/devices/health`、`/api/devices/shadows`、`/api/devices/:id/asset`），`src/api/generated/*` 不动（ts-rs 生成物）。

#### 改动清单

| # | 文件 | 改动 |
|---|---|---|
| D1 | `views/ops/connection/ConnectionTest.vue`（+ `.css`、spec）、`views/ops/bus/ModbusError.vue`（删除）、`views/ops/connection/ConnectivityBoard.vue` | 删「异常码速查」折叠块（`errorPanels` / `ModbusError` 引用 / `.ct-error-card` 样式一并清掉）；页签副标题不再提「页内异常码速查」 |
| D1 | `src/api/diagnostics/{raw,view,convert,types}.ts`（+ `convert.spec.ts`） | 删除 `listModbusErrors` / `listCommonIssues` / `listModbusErrorsView` / `listCommonIssuesView` / `toModbusErrorView` / `toCommonIssueView` / `ModbusErrorView` / `CommonIssueView` |
| D1 | `src/utils/health/meterErrorCodes.ts`（+ spec） | 删除 `buildMeterErrorEntries` / `METER_ERROR_NOTES` / `METER_ERROR_PROTOCOL_LABEL` 及 `MeterErrorEntry` / `MeterErrorProtocol`；**保留** `decodeDlt645Err` / `decodeCjt188St` 与位表（帧解析器仍在用） |
| D1 | `docs/故障处置卡.md` | 新增「附录：协议异常码速查」：Modbus 异常码 9 条 + 常见故障排查清单 4 条 + DL/T 645 ERR 位表 7 位 + CJ/T 188 ST 位标志 3 位与 JD 诊断码 10 条（含位标志 / 厂商定义等易误解点的说明） |
| D1 | `views/layout/menu/navIndex.ts` | 「连通与探测」别名去掉「异常码速查」 |
| D2 | `views/system/config/tabs/CommParamsTab.vue`（+ spec）、`tabs/ScheduleOptimize.vue`（删除） | 删「调度优化建议」折叠块（`extraOpen` / `ScheduleOptimize` 引用 / `ref` 导入一并清掉） |
| D2 | `src/api/diagnostics/raw.ts` | 删除 `getScheduleOptimizeReport` 与 `ScheduleOptimizeReport` 类型再导出 |
| D2 | `navIndex.ts`、`navTargets.spec.ts`、`composables/core/useSectionOpen.spec.ts`、`VISUAL_SPEC.md` | 别名去掉「调度优化」；`useSectionOpen` 用例改用仍存在的 `protocol-convert`；`?sub=` 示例不再举「调度优化」 |
| D4 | `views/devices/DeviceList.vue` | 删行展开健康面板（`:expand` / `@expand-change` / `renderHealthPanel` / `onExpandChange` / `ensureHealthLoaded` / 健康与影子状态 / `h` 导入）与资产台账入口（`EditSurface` + `DeviceAssetPanel` / `assetShow` / `assetDeviceId` / `openAsset`） |
| D4 | `views/devices/deviceListColumns.ts`（+ spec） | 列上下文去掉 `openAsset`，「更多」菜单去掉「资产信息」项 |
| D4 | `views/devices/DeviceHealthPanel.vue`、`dialogs/DeviceAssetPanel.vue`、`dialogs/DeviceAssetForm.vue`（+ 两个 spec，删除） | 组件与用例一并删除 |
| D4 | `src/api/acquisition/deviceOps.ts`（+ spec） | 删除健康 / 影子 / 资产三段封装与视图类型（`listHealthView` / `findHealthView` / `summarizeHealth` / `listShadowsView` / `findShadowView` / `listAssetsView` / `getAssetView` / `upsertAssetView` / `ALL_TAGS` / `qualityLabel` / `qualityColor`）；仅保留设备分组 |
| D4 | `views/devices/DeviceHub.vue`、`views/data/quality/DataQuality.vue`、`router/legacyUrlMap.ts`、`router/routes/index.ts`、`views/layout/menu/groups/devices.ts`、`navIndex.ts`、`VISUAL_SPEC.md`、`e2e/routes-deep.spec.ts`、`e2e/inspector-session-acceptance.spec.ts` | 文案 / 注释 / 别名同步下线口径；e2e 删除「设备资产」用例与资产夹具、`/api/devices/dev-1/asset` 路由桩；旧 `?tab=health-score` 深链仍重定向到设备清单（保留兼容） |
| D5 | `views/data/pipeline/DataBuffering.vue`（+ spec）→ `views/uplink/` | 物理归位；`UplinkNorthStatus.vue` 改 `./DataBuffering.vue`，spec 的 `vi.mock` 同步 |

#### D3 逐字段核验结论：不实施

四个页面的数据源与字段：

| 页面 | 数据源 | 主要字段 |
|---|---|---|
| 采集统计 | `GET /api/diagnostics/stats`（可选周期 day / week / month） | 总采集次数、成功率、平均延迟、数据点数；按设备 / 按总线明细（在线设备、成功率、平均延迟、最近错误码）；错误类型分布（**进程启动以来累计**，页面已标注） |
| 运行指标 | `GET /metrics`（Prometheus 文本，`getMetrics()` + `parsePrometheusLines`） | 上行总数、队列长度、在线设备、错误总数 + 按指标分组的原始采样明细 |
| 磁盘健康 | `GET /api/health/disk/history` | 当前剩余空间、采样点数、水位档位、预警 / 阻断阈值 + 磁盘容量与健康趋势图（历史采样 + 三条阈值线） |
| 健康报告 | `GET /api/health/report`（`useHealthReport()` 单一入口） | 结论与问题清单；设备在线、队列存量、近 24h 成功率、总线数 / 总读数、队列淘汰；总线明细（在线设备 / 采集次数 / 成功率 / 延迟与重连）；折叠的磁盘水位（剩余 % + 档位 + 三档阈值） |

逐字段比对：

| 看起来重叠的字段 | 实际归属 | 判定 |
|---|---|---|
| 磁盘当前剩余 % / 水位档位 / 阈值 | 健康报告（`summary.disk_*`）与磁盘健康（`disk/history` 首点 + 前端同源阈值） | **唯一真重叠**。但磁盘健康的核心价值是历史趋势与采样点数，收敛会丢趋势；健康报告折叠区则服务于「结论页一眼看到水位」，删掉会削弱结论页 |
| 成功率 | 健康报告 = 近 24h 滚动；采集统计 = 所选周期（day / week / month） | 同名不同源、不同窗口，合并即改口径 |
| 在线设备 | 健康报告 `online_devices/total_devices`；运行指标 Prometheus gauge；采集统计按总线「在线设备」列 | 三个不同数据源，数值不保证同刻 |
| 队列长度 | 健康报告 `queue_len`；运行指标 Prometheus `queueLen` | 同名不同源；指标页另有全量采样明细 |
| 采集次数 / 错误数 / 延迟 | 健康报告 `total_reads`、采集统计 `totalReads`（按周期）、运行指标错误 counter、采集统计错误分布（进程启动以来） | 窗口与聚合维度各不相同 |

结论：**D3 不实施**。除磁盘三项外，其余「重叠」都是同名不同源 / 不同口径，合并会改口径或丢明细；磁盘三项的收敛收益不足以抵消丢失趋势图与结论页水位的代价。若后续仍要收敛，正确方向是「健康报告折叠区加一条指向磁盘健康趋势的深链」，属新增能力，本轮不做。

#### 门禁

`npm run type-check` ✅ · `npm run lint` ✅ · `npm test`（324 文件 / 3151 用例）✅ · `npm run build` ✅ · 后端本批未改动，未重跑 `cargo check --workspace` / `cargo test -p gateway-api`
