# 前端 URL 查询参数契约（gateway-web）

> 目的：URL 是前端唯一的「可分享 / 可刷新 / 可深链」状态载体。
> 同一个键被两个语义共用时，后写的一方会**静默改写**另一方的状态（表现为「点个筛选，调试目标就变了」）。
> 本页登记全部查询键的归属与读写方，新增键前先查表。

---

## 1. 键的五个类别

| 类别 | 语义 | 谁写 | 是否可被页面筛选覆盖 |
| --- | --- | --- | --- |
| **导航** | 当前 Hub / 页签 / 分段 / 工具 | `HubShell.vue`、`SubTabPanel.vue`、`useSectionOpen.ts`、`useConfigActions.ts` | 否 |
| **会话** | 当前调试/配置目标（总线 / 设备 / 点位） | `useObjectSession.ts`（`bus` / `device` / `proto` / `point`），顶栏 `GlobalSessionBar.vue` | **否——必须独占** |
| **页面筛选** | 页面自己的过滤条件 | 各页 `useQueryState(key)`；与对象相关的筛选一律带 `f` 前缀（`fbus` / `fdevice` / `fpoint`） | 是（但不得与会话键同名） |
| **表格** | 分页 / 排序 | `useTablePager.ts`（`page` / `size` / `sort`） | — |
| **一次性动作** | 深链触发的动作 | `action` / `highlight` / `id` | — |

---

## 2. 全量键归属表（实测）

### 导航

| 键 | 读写方 | 说明 |
| --- | --- | --- |
| `tab` | `HubShell.vue`（含 `aliases` / `toolAliases` 兼容）、`Sidebar.vue`、`sessionVisibility.ts` | Hub 页签 |
| `sub` | `SubTabPanel.vue`、`useSectionOpen.ts`、`PointList.vue`、`HubShell.vue` | 页内分段 |
| `tool` | `RuntimeConfig.vue`、`UplinkHub.vue`、`UplinkNorthStatus.vue`、`PointList.vue`、`PointTools.vue`、`DeviceList.vue`、`ConfigHub.vue`、`Wizard.vue` | 页内工具（如 `tool=wizard`）；`tool=onboarding` 是接入工作台的入口触发键 |
| `section` | `useConfigActions.ts` | 运行参数分节 |

### 会话（`useObjectSession`）

| 键 | 说明 |
| --- | --- |
| `bus` | 会话总线（port_name） |
| `device` | 会话设备 ID |
| `proto` | 会话协议 |
| `point` | 会话点位 ID（`withPoint` 时启用） |

消费方：`GlobalSessionBar.vue`（`followRoute: true`，仅可改选页）、`Tester.vue`、`TaskDiagnosis.vue`、
`ProtocolConvert.vue`（读 `route.query.point`）、`PointList.vue`（`action=edit` 时读 `route.query.point` 定位目标）、
`DeviceList.vue`（`action=edit` 时读 `route.query.device` 定位目标）。
链接构造统一走 `router/links.ts` 的 `withObjectSession()` / `pointsLink()` / `historyLink()` 等。

**只读页不写会话键**：设备清单 / 点位清单 / 历史 / 质量页的会话条是只读的
（`views/layout/SessionTargetReadout.vue`），它只读共享单例
（`useSharedDebugTarget()` / `useSharedPointTarget()`），**不调用 `useObjectSession`**，
因此不会把裸 `bus` / `device` / `point` 写进这几页的地址栏——否则 `action=edit` 深链会定位到
与会话无关的对象，历史页的 `fpoint` / `point_id` 也会被会话值顶掉。
这几页的筛选仍保持「空 = 全部」，会话条不参与筛选。

### 页面筛选

| 键 | 页面 | 说明 |
| --- | --- | --- |
| `kw` | `DeviceList.vue`、`PointList.vue` | — |
| `status` / `template` | `DeviceList.vue` | — |
| `fbus` | `DeviceList.vue`（总线筛选）、`PacketCapture.vue`（`qsBus`） | 已与会话键 `bus` 分离 |
| `fdevice` | `PointList.vue`（`deviceParam`，`all` 为「全部设备」哨兵）、`PacketCapture.vue`（`qsDevice`） | 已与会话键 `device` 分离 |
| `fpoint` | `History.vue`（`qsSessionPoint`） | 历史页主点位；与 `point_id` 桥接（`point_id` 优先），不再改写会话 `point` |
| `source` / `writable` / `slave` | `PointList.vue` | — |
| `point_id` | `History.vue` | 历史页自身的点位契约（可多值，逗号分隔） |
| `start` / `end` / `downsample` / `granularity` | `History.vue` | — |
| `filter` / `level` | `system/logs/logSources.ts`（实时日志源） | 原 `Logs.vue` 已拆为 `LogView.vue` + `logSources.ts` |
| `action` / `target` / `source` / `limit` | `system/logs/logSources.ts`（审计日志源） | 动作筛选键已改为 `audit_action`（与深链动作 `action` 拆开）；原 `ConfigAuditLog.vue` 已并入日志页 |
| `fav` | `RealtimeMonitor.vue` | — |

**站内跳转如何带上筛选**：`pointsLink()` / `packetCaptureLink()` 在补会话键之外，
还会用 `withPageFilters()` 把会话目标落到目标页的筛选键（`fdevice` / `fbus`），
否则跳过去还得重选一遍；字符串形式的 `utils/ui/sessionLink.ts#buildSessionLink()` 同理。
两处都是「只补缺」：链接里已显式写了会话键或筛选键时以链接为准。

### 表格

| 键 | 读写方 |
| --- | --- |
| `page` / `size` / `sort` | `useTablePager.ts`（`syncUrl` 时） |
| `sort` | `HealthScore.vue` |

### 一次性动作

| 键 | 读写方 | 说明 |
| --- | --- | --- |
| `highlight` | `PointList.vue`、`RealtimeMonitor.vue`、`useDevices/query.ts` | 定位并高亮目标行 |
| `id` | `useDevices/query.ts` | 设备定位（与 `highlight` 互为兜底） |
| `action` | `PointList.vue`（`edit`）、`DeviceList.vue`（`create` / `edit`）、`ProtocolConvert.vue`（`new-rule`） | 一次性深链动作；读取方统一走 `router/links.ts#readActionQuery()` 白名单校验 |
| `onb_bus` / `onb_slave` | `Wizard.vue`（接入工作台，挂载时读一次） | 「就地建设备」入口带的一次性预填（总线端口 / 从站地址）。带 `onb_` 前缀，**不得**改用裸 `bus` / `device`（会话键）；写入方统一走 `router/links.ts#onboardingLink()` |

---

## 3. 已知冲突与后果

| 冲突 | 状态 | 现象 |
| --- | --- | --- |
| 页面筛选占用 `bus` / `device` / `point` | ✅ 已解决（筛选键改为 `fbus` / `fdevice` / `fpoint`） | 修复前：在抓包页选总线筛选、在设备清单按总线筛选、在历史页选点位，会**改写会话目标**；顶栏会话条跟着变，其他调试页的调试对象被悄悄换掉 |
| `action` 双语义 | ✅ 已解决（审计筛选改用 `audit_action`，深链动作读取方走 `readActionQuery()` 白名单） | 修复前：审计日志页把 `action` 当筛选值写进 URL；其它页把 `action` 当一次性深链动作读。互相污染时表现为「打开列表自动弹编辑」或「审计筛选丢失」 |

**规则（新增键必须遵守）**

1. 页面筛选键**不得**与 `bus` / `device` / `proto` / `point` 同名；会话键由 `useObjectSession` 独占。
   与对象相关的页面筛选用 `f` 前缀（`fbus` / `fdevice` / `fpoint`）。
2. 新增筛选键前先查本页表；命名用语义化短名（`kw` / `status` / `granularity` 这类），不要复用其它页的键。
3. 一次性动作用 `action` + 具体值时，读取方必须走 `router/links.ts#readActionQuery()`
   （只认 `edit` / `create` / `new-rule`），不认识的取值一律忽略；**不要**直接比较 `route.query.action`。
4. 链接一律用 `router/links.ts` 的构造器（`coreLocation` / `withObjectSession` / `withPageFilters` / `pointsLink` / `historyLink` / `onboardingLink` …），不要手写 `{ path, query }`——手写会绕过 `QUERY_KEYS` 与会话补齐。
   接入工作台的入口一律用 `onboardingLink()`：它固定带 `tab=quick-setup&tool=onboarding`，
   旧的 `?tab=quick-setup` 深链不带 `tool` 也照样打开同一个工作台（HubShell 只按 tab 定位）。
5. 需要「深链可刷新」的状态才写 URL；纯 UI 态（抽屉开关、tab 内选中）不要写。
6. 旧深链里的裸 `bus` / `device` / `point` **只当会话值**处理：不做筛选兜底（alias），
   因为顶栏会话条会把裸键写进每个页面的 query，兜底等于把会话值重新当成筛选值。

---

## 4. 待办（与本契约相关）

- 无（`action` 双语义已拆分完成，见 §3）。新增键前仍须先查 §2 表。

---

## 5. 进阶能力入口总表（能力 → 宿主 → 触发键 → 权限）

「进阶能力」指**不占一级页签**、只能靠页内分段 / 抽屉 / 分节进入的能力。它们由 `?sub=`、`?tool=`、`?section=`
触发，深链写错键就会**静默落在宿主页的默认状态**（用户以为功能没了）。下表与三处代码登记保持一致：

- 入口与触发键：`views/layout/menu/navIndex.ts`（侧栏搜索索引，也是这些能力唯一可被搜到的入口）
- 权限：`router/access/tabPermissions.ts` + `router/access/capabilities.ts#canAccessConfigTab`
- 守护：`views/layout/menu/navTargets.spec.ts`（本表与 `navIndex` 的目标集合、权限判定不一致即失败）

权限列取值：

- **管理员**：仅 admin（`user.manage`）；`operator` 与只带 `config:write` 的 API Key 都进不去。
- **config.write**：配置写权限；`operator` 进不去，`config:write` 密钥可进（动作按钮仍按具体 capability 显隐）。
- **无限制**：仅需登录；页面内的写动作仍按各自 capability 显隐，后端授权才是最终依据。

| 能力 | 宿主入口（完整深链） | 触发键 | 权限 |
| --- | --- | --- | --- |
| 运行日志 | `/system?tab=logs&sub=realtime` | `sub=realtime` | 无限制 |
| 配置审计 | `/system?tab=logs&sub=audit-log` | `sub=audit-log` | 管理员 |
| 证书签发 | `/system?tab=api-keys&sub=certificates` | `sub=certificates` | 管理员 |
| 看门狗 | `/system?tab=scheduled-tasks&sub=watchdog` | `sub=watchdog` | 管理员 |
| 诊断命令 | `/system?tab=scheduled-tasks&sub=diagnostic-console` | `sub=diagnostic-console` | 管理员 |
| 蜂窝网络状态 | `/system?tab=peripherals&sub=cellular-status` | `sub=cellular-status` | 管理员 |
| GPIO 控制 | `/system?tab=peripherals&sub=gpio-control` | `sub=gpio-control` | 管理员 |
| 通信参数 | `/system/config?tab=runtime-config&section=comm-params` | `section=comm-params` | config.write |
| 采集调优 | `/system/config?tab=runtime-config&section=comm-params` | `section=comm-params` | config.write |
| 调度优化 | `/system/config?tab=runtime-config&section=comm-params&sub=schedule-optimize` | `section=comm-params&sub=schedule-optimize` | config.write |
| 部署向导 | `/system/config?tab=runtime-config&tool=wizard` | `tool=wizard` | config.write |
| 片段导入 | `/system/config?tab=config-io&sub=fragment-import` | `sub=fragment-import` | config.write |
| 设备分组 | `/devices?tab=devices&tool=device-groups` | `tool=device-groups` | 无限制 |
| 设备健康评分 | `/devices?tab=devices&sub=health-score` | `sub=health-score` | 无限制 |
| 设备发现 | `/devices?tab=batch-import&sub=discover-wizard` | `sub=discover-wizard` | 无限制 |
| 点位克隆 | `/points?tab=points&tool=point-clone` | `tool=point-clone` | 无限制 |
| 点位工具 | `/points?tab=points&tool=point-clone` | `tool=point-clone` | 无限制 |
| 查找替换 | `/points?tab=points&tool=find-replace` | `tool=find-replace` | 无限制 |
| 地址换算 | `/points?tab=points&tool=addr-calculator` | `tool=addr-calculator` | 无限制 |
| 地址偏移 | `/points?tab=points&tool=address-offset` | `tool=address-offset` | 无限制 |
| 已删除点位 | `/points?tab=points&sub=point-trash` | `sub=point-trash` | 无限制 |
| 上行测试 | `/uplink?tab=forward-config&tool=uplink-tester` | `tool=uplink-tester` | 管理员 |
| 协议转换 | `/uplink?tab=forward-config&sub=protocol-convert` | `sub=protocol-convert` | 管理员 |
| 队列排障 | `/uplink?tab=north-status&tool=queue-triage` | `tool=queue-triage` | 无限制 |
| Modbus 地址映射 | `/acquisition/console?tab=register-scan&sub=modbus-map` | `sub=modbus-map` | 无限制 |
| 参数探测 | `/acquisition/console?tab=slave-scan&sub=auto-detect` | `sub=auto-detect` | 无限制 |
| 批量命令 | `/acquisition/console?tab=tester&sub=batch-command` | `sub=batch-command` | 无限制 |
| 运行指标 | `/ops?tab=bus-load&sub=metrics-dashboard` | `sub=metrics-dashboard` | 无限制 |
| 采集统计 | `/ops?tab=bus-load&sub=stats-report` | `sub=stats-report` | 无限制 |
| 断连续传 | `/ops?tab=bus-load&sub=data-buffering` | `sub=data-buffering` | 无限制 |
| 磁盘健康 | `/ops?tab=bus-load&sub=disk-health` | `sub=disk-health` | 无限制 |
| 自诊断 | `/ops?tab=gateway-diag&sub=gateway-diag` | `sub=gateway-diag` | 无限制 |
| 健康报告 | `/ops?tab=gateway-diag&sub=health-report` | `sub=health-report` | 无限制 |
| 配置体检 | `/ops?tab=gateway-diag&sub=config-health` | `sub=config-health` | 无限制 |

**规则（新增或迁移进阶能力时必须遵守）**

1. 宿主入口写**完整深链**（含 `tab=`），不要只写能力名；触发键必须是深链里真实存在的键。
2. 权限列不得凭印象填写：受限目标以 `tabPermissions.restrictedTargets` 为准，
   且 `key=tab` 的规则**覆盖该页签下所有 `sub` / `tool`**，新增页内分段无需重复登记。
3. 新增 / 迁移后必须同步 `navIndex.ts`、本表，受限时还要同步 `tabPermissions.ts`；
   守护测试会校验三者一致，漏登记即失败。
