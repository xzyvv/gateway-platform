# 前端架构（gateway-web/，原生 HTML/CSS/JS）

> 状态（2026-12-19）：`gateway-web/` 已并入仓库并由 `gatewayd` 同源静态托管。
> 本页描述当前实际实现；旧的 Vue 3 + Vite 前端已从仓库删除（历史版本见 git tag `frontend-legacy-final`）。
> 字段映射、能力矩阵与部署细节见 [`docs/frontend-integration.md`](../frontend-integration.md)。

---

## 1. 技术栈与目录

- **零构建、零 npm 依赖**：原生 HTML + CSS + 传统 `<script>`（非 ES Module），支持双击 `file://` 离线运行。
- 入口：[`gateway-web/workbench-ui.html`](../../gateway-web/workbench-ui.html)（含登录层 DOM、全部页面骨架与顺序脚本引入）。
- 样式：`gateway-web/css/`（`base.css` / `workbench.css` / `feature-pages.css` / `login.css`）。
- 脚本（按顺序加载，全部挂全局）：

| 文件 | 职责 |
|---|---|
| `js/core.js` | `$ / $$ / escHtml / toast`、页面路由 `switchPage`、面板布局与拖拽 |
| `js/api-client.js` | `GwApi`（请求/信封/错误/认证/WS）、`GwRepo`、`GwRealtime`、mock 数据映射 |
| `js/login.js` | live 模式登录层（`POST /api/auth/login` 签发 HttpOnly 会话 Cookie + CSRF → `gw:login` / `gw:unauthorized`；刷新后以 `whoami` 恢复会话） |
| `js/model.js` | 工作台全局数据模型（驱动/通道/设备/点位）与协议/地址工具 |
| `js/runtime-log.js` | 运行态（连接/采集按钮、状态栏、日志追加/暂停/角标） |
| `js/workbench.js`、`js/workbench-channel.js`、`js/workbench-tree.js`、`js/workbench-device.js`、`js/workbench-link.js`、`js/tree-ux.js`、`js/tree-alerts.js`、`js/order-ux.js` | 工作台树、点位表、通道 / 设备 / 驱动弹窗、新建采集链路、配置校验、排序 / 选中与树级告警交互（`workbench.js` 按职责拆为 5 个顺序加载脚本） |
| `js/config-io.js` | 本地快照 / 导入导出钩子（live 下委托桥接层） |
| `js/point-drawer.js`、`js/point-view.js` | 点位抽屉、点位只读视图与虚拟点位表单 |
| `js/log-rest.js` | 日志面板渲染、页签/过滤/导出/右键菜单 |
| `js/chart.js`、`js/overview.js` | 图表基础与概览页 |
| `js/fw-json.js`、`js/fw-frames.js`、`js/fw-status.js`、`js/forward.js`、`js/forward-form.js`、`js/forward-live.js`、`js/forward-rules.js`、`js/forward-rule-form.js`、`js/forward-presets.js` | 北向配置：数据格式示例、报文帧预览、运行状态与目标/预设配置（`forward.js` 按职责拆为 6 个顺序加载脚本） |
| `js/toolbox.js`、`js/alarm-data.js`、`js/alarm-page.js`、`js/history.js`、`js/tpl.js` | 工具箱、报警规则/页面、历史数据、点位模板 |
| `js/system.js` | 系统配置页 |
| `js/live-bridge.js`、`js/live-bridge-state.js`、`js/live-bridge-map.js`、`js/live-bridge-model.js`、`js/live-bridge-serialize.js`、`js/live-bridge-push.js`、`js/live-bridge-ops.js`、`js/live-bridge-logs.js` | **live 模式适配桥**：拉取映射、实时值、状态轮询、写链路、模板同步、运行操作、日志流、系统只读数据、页面收敛（按状态 / 映射 / 模型 / 序列化 / 推送 / 写操作 / 日志拆为 8 个顺序加载脚本，共享 `window.__GwLiveState` 与 `window.__GwLiveHooks`） |
| `js/boot.js` | 本地快照恢复（mock）、首屏默认选中、预览参数、适配层 bootstrap |

> 脚本加载顺序以 `workbench-ui.html` 中 `<script>` 标签顺序为准（文件名不再带序号前缀）。

- 资源：`gateway-web/contracts/`（v1.0 目标设计契约，见 §7）、`gateway-web/scripts/`（契约与回归脚本）、`gateway-web/README.md`。

---

## 2. 双运行模式

| 模式 | 触发 | 行为 |
|---|---|---|
| `mock`（默认） | 无 `?api=` 且 `localStorage.gwApiMode` 未设置；双击 `workbench-ui.html` | 不发起网络请求；页面读写全局模型；`cfgSave/cfgLoad` 读写 `localStorage['gwcfg.v1']`；登录层隐藏；保留全部离线演示能力 |
| `live` | `?api=live` 或 `localStorage.gwApiMode='live'` | 后端为唯一事实源；不读写 `gwcfg.v1` 业务配置；显示登录层；所有写操作走真实后端 API；缺失能力只读/禁用/隐藏并说明 |

- `localStorage` 在 live 模式仅保存 `gwApiMode` 与布局/密度/上次设备等 UI 偏好；**不再保存任何 token**（脚本启动时清除遗留的 `gateway_api_token`）。
- 登录：服务端签发 HttpOnly 会话 Cookie（`gw_session`，JS 不可读，同源请求自动携带）+ 内存 CSRF Token（写请求带 `X-CSRF-Token`）；WS 通过同源 Cookie 握手并由服务端强制校验 Origin；401/业务码 8000 派发 `gw:unauthorized` 弹出登录层；退出登录调用 `POST /api/auth/logout`。
- 响应：统一解包 `{code:0,message,data}`（登录端点豁免信封返回裸 `{username, csrf_token, ...}`）；错误码与常见英文错误在 `api-client.js` 映射为中文提示。
- 安全响应头：网关统一为 HTML/静态资源/API 附加 CSP（`script-src 'self'` 等）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、COOP/CORP。

---

## 3. live 适配桥（`live-bridge.js`）

### 3.1 只读拉取与实时更新

- 收到 `gw:login` 后并行拉取 `GET /api/config`、`GET /api/templates`、`GET /api/status`、`GET /api/buses/paused`；
- 把后端 `buses` 映射为前端通道、驱动按协议派生、`devices` 映射为设备、`GET /api/devices/:id/points`（回退 `config.points`）映射为点位；模板映射为 `pointTemplates`（id 前缀 `be:`）；
- 实时值走 `/api/realtime` 原始 `DataPoint[]` 批次，按 `point_id` 更新前端点位并局部刷新；10 秒轮询 `/api/status` 校准数值/质量/离线态/暂停总线；
- 状态栏插入 `#liveBadge` 徽标：`实时 · 已连接` / `实时 · 已连接 · 暂停 n/m 条总线` / `连接中` / `重连中` / `保存失败 · 未写入`。

### 3.2 写链路

- **资源级 CRUD（Step 4b）**：`planModelOps()` 对比远端配置与目标序列化结果，按依赖顺序调用设备/点位/模板 CRUD；仅提交白名单字段；多条操作遇瞬时冲突（如批量地址互换）自动回退整包 `validate → POST /api/config`；操作失败刷新远端底稿并提示，不做假保存。
- **字段口径（P0）**：点位 `desc` / `en` 已映射后端 `PointConfig.description` / `enabled`（停用点不进入采集调度）；模板展开点位在 live 下只读（抽屉禁用 + 行标「模板」+ 就地编辑/删除拦截并提示去点位模板页）；模板虚拟点仍禁止保存；驱动/通道弹窗仅保留可映射字段（超时/重试/重试间隔→bus，新建通道名作为 port_name），其余禁用并说明。
- **整包回退（Step 4a）**：总线变更、未绑定设备的新点位等走 `POST /api/config/validate` → `POST /api/config`；请求体以最近一次 `GET /api/config` 为底合并保留未映射节与脱敏占位。
- **导出/导入**：导出 `GET /api/config` 脱敏 JSON；导入仅接受后端 GatewayConfig 格式，校验后整包替换并重新拉取。
- **模板同步**：`POST /api/templates` / `DELETE /api/templates/:name`，以原始模板为底保留未映射字段；重命名先存新名再删旧名。

### 3.3 运行操作（Step 5）

- **写点位**：抽屉「写值」/点表「更多 → 写入值/批量写入」→ 统一弹窗 `#ptWriteModal`（点位 ID/地址/类型/当前值/`write_min~write_max`/可写范围、操作人、幂等键、回读开关）→ `POST /api/point-tools/write`；结果表逐条 status/outcome/quality/原因，5102 结果未知突出提示禁止盲目重试，4011 越界单独说明；只读点前端拦截，后端白名单二次校验。
- **立即读取**：抽屉「读取」→ `GET /api/points/:id/read`（真实发起现场采集），成功回填数值/质量，失败提示后端原因。
- **回收站 / 批量工具**：点位「更多 → 点位回收站」列表/恢复/彻底删除/清空（`/api/point-trash`、`/api/points/:id/restore`）；「批量工具」查找替换、地址偏移、克隆设备（`/api/point-tools/*`），执行前确认并热重载刷新模型。
- **虚拟点位（D3=A）**：`buildModel` 拉取 `GET /api/point-tools/virtual` 追加为 `devicePoints` 中 `virt` 行（`device_id` 空挂未绑定/首台设备，不产生假设备分组）；抽屉保存/新增/删除走专用接口；公式转换 `{point_id}` ↔ `Rk` + 源寄存器绝对地址（`0/1/3/4` 区号 + `address_num+1`），保存时源寄存器必须匹配当前设备已有测点；整包序列化跳过虚拟点位。
- **总线暂停/恢复**：「停止调试」暂停全部总线，「开始调试」恢复被暂停总线；「连接/断开」无后端对应接口，live 下禁用并说明原因。
- **日志**：登录后清空演示事件 → `GET /api/diagnostics/logs/download?lines=300` 首屏 → WS `/api/diagnostics/logs` 实时追加；live 隐藏「仅当前设备/仅当前测点」筛选。
- **历史数据**：`GET /api/history` 单点位查询（`step` 分钟 → `downsample` 秒），错误按 400/401/权限/5xx/网络细分中文原因、空数据单独提示；live 导出优先 `GET /api/history/export`（fetch + Bearer 下载 blob 并读取 `X-History-*` 提示），失败保留本地 CSV 兜底。
- **系统信息与运维**：系统配置页分组接入真实数据与写操作——改密（`POST /api/auth/password`，自动切换轮换 token）、NTP 子集编辑（`GET /api/config` → validate → `POST /api/config`，二次确认热重载）、安全配置子集（`POST /api/system/settings`：日志级别/保留天数/队列上限/NTP/Web 站点配置，不含 OS 网络）、证书列表/上传/续期、日志归档带 token 下载、审计日志查询弹窗（`GET /api/audit/logs`）、看门狗服务/事件与内部服务重启（主进程禁用并说明）、健康报告与磁盘历史；`POST /api/ntp/sync` 立即校时保留。

### 3.4 页面收敛与 P2/P3 功能化（Step 6 → P2/P3）

- 侧边栏「北向配置 / 报警配置」live 下可用：原「数据上送」/「报警规则」页面完整读写后端（`/api/north/targets|presets`、`/api/alarm-rules`、`/api/alarm-events`），不再注入仅离线演示黄条；
- 概览 KPI 使用 `/api/status` 真实字段，趋势图读取 `/api/diagnostics/trend` 真实采集时间桶（空桶补零/无桶回退 `/api/diagnostics/stats` 汇总），通道负载优先 `/api/diagnostics/bus-load` 的 utilization，健康问题来自 `/api/health/report` 并入体检与待关注；告警列表消费 `/api/alarm-events` 活动报警；隐藏「模拟数据」徽标；
- 报警判定 `alarmTriggerList/alarmSyncEvents` 在 live 返回空，禁止用模拟采样伪造告警与日志；
- **报警配置页（原 P2-A 阈值告警视图已删除）**：`renderAlarm` 两种模式统一渲染原「报警规则」页面（规则列表 / 规则详情 / 触发与上送判定 / 批量新建）；live 下规则表由配置 `alarm_rules` 驱动，增删改/启停/批量/恢复默认统一 `PUT /api/alarm-rules` 持久化并热更新规则引擎，触发中标记来自 `/api/alarm-events` 活动报警；`alarmSyncEvents` 在 live 返回 0 不产生前端假告警；
- **北向配置页（原 P2-B 单目标视图已删除）**：`renderForward` 两种模式统一渲染原「数据上送」页面（上送目标 / 目标与参数 / 上送规则 / 场景预设 / 数据格式预览）；live 下目标与自定义预设分别持久化到 `north_targets / north_presets`（页面写入通过指纹对比统一 `PUT`），仅首条启用的 MQTT 与 Webhook 目标映射运行配置并如实提示需重启项；
- **工具箱精简（7 个入口）**：删除低价值/重复的串口调试助手（本地模拟）、端口扫描（仅读配置）、点表导出（点位页已支持 CSV 导出），并同步删除后端诊断接口中未使用的总线端点探测 `serial_ports`；探测类合并为「设备探测」（子页签：从站扫描 / 参数确认 / 寄存器扫描+点位建议），复用 `/api/protocol-tools/*` 与 start→轮询；「报文解析」内合并寄存器计算，「协议辅助」保留时间戳转换；保留核心入口：设备探测、报文发送、报文解析、抓包、从站模拟器、IEC104 IOA 读取、协议辅助（mock 下仅本地 2 项）；
- 系统配置页不再展示 `SYS_DEFAULT` 演示值，字段全部来自后端。
- **访问控制页已整体下线**：主流工业网关不提供限流规则/访问日志配置页；`/api/access/*` 与 `governance.js` 已删除，后端改为内置被动速率限流（分层令牌桶，无需配置，见 `docs/architecture/modules.md` §6.7）。
- **License 移除**：后端 `/api/license*`、LicenseManager/配额校验/配置 license 段及前端相关错误映射与「授权模块」展示全部删除。

---

## 4. 静态托管与缓存

- `gateway-api/src/web/mod.rs`：静态目录解析 `GATEWAY_WEB_DIR` → `./ui-dist` → `./gateway-web` → `../gateway-web`；入口优先 `index.html`，其次 `workbench-ui.html`，缺失时回退内置 `builtin_ui.html`；
- `/api/*` 未命中不落入 SPA，返回 404 JSON；
- 静态资源响应统一 `Cache-Control: no-cache`（前端无内容 hash）；`/` 与 `/workbench-ui.html` 以及相对路径 `css/*`、`js/*` 均可用。

---

## 5. 配置与数据存放（live）

- 后端是唯一配置真源：`config.json`（由 `GATEWAY_CONFIG_PATH` 或默认路径指定）、SQLite 队列/版本库、日志目录 `./logs`（`GATEWAY_LOG_DIR`）、诊断日志路径 `GATEWAY_DIAG_LOG`（默认 `./logs/gateway.log`）。
- 前端不保存业务配置；`gwcfg.v1` 仅在 mock 模式使用。

---

## 6. 回归与验证

### 6.1 自动化

```bash
node gateway-web/scripts/contract-check.mjs   # 契约样例与文档引用一致性
node gateway-web/scripts/regression.mjs       # 隔离 gatewayd 全链路 API/静态/WS 回归
cargo test --lib                              # 后端核心库单测
cargo test -p gateway-api --lib               # Web API 单测
```

- `regression.mjs` 自动用临时目录 + 临时配置启动 `gatewayd`（清理 `GATEWAY_*` 环境变量，复制内置模板到临时目录，动态端口），覆盖：静态入口与缓存头、匿名读 401/登录/坏 token/whoami、配置与模板读取、设备/点位/模板 CRUD、点位 `description`/`enabled` 落库与停用点不进入调度、整包地址互换校验/保存、config validate、写点位回执、历史查询、总线暂停/恢复、version/ntp/diagnostics/stats/logs/metrics、日志 tail、realtime 与 logs 的 WS 子协议握手；P1 新增立即读取、回收站 list/restore/purge/清空、虚拟点位 CRUD、查找替换/地址偏移/克隆、证书/看门狗/健康报告/磁盘历史/总线负载/审计过滤、历史导出响应头、NTP 安全子集整包落盘、改密与 token 轮换；P2 新增点位阈值 `alarm_high/alarm_low` 落库与清空、北向状态/连通检测、协议清单/字段字典/预置帧/抓包/暂停总线后真实下发回执/从站扫描缺参拒绝/IEC104 空 IOA 拒绝/模拟器启动-改寄存器-停止；P3 删除新增已下线端点回归（返回 404/405）；访问控制页面及 `/api/access/*` 已整体移除；不触碰仓库配置与数据文件。
- 也可用 `--base-url` + `--token` 复用已有实例（此时匿名读/登录断言按实例配置跳过或仍验证）。

### 6.2 浏览器手工回归口径

| 场景 | 验收点 |
|---|---|
| live 登录 | `?api=live` 显示登录层；错密码中文报错；admin/admin 登录后工作台加载、徽标「实时 · 已连接」、刷新保持登录、退出回登录层 |
| live 概览 | 趋势区展示近 24h 采集统计卡片/错误分布/设备统计；通道负载为后端 utilization（无采样「—」）；健康问题并入体检与待关注；KPI 为后端真实值；无「模拟数据」徽标；控制台零错误 |
| live 历史 | 选择测点自动查询，标注「网关后端历史库」，有/无数据/参数非法/权限/网络错误均明确展示；导出走带 Bearer 的后端 CSV 并读取 X-History-* 提示；无模拟采样 |
| live 日志 | 首屏出现真实网关日志；操作（保存/暂停等）产生的新日志实时追加；系统页可按日期下载归档、打开审计日志查询弹窗 |
| live 运行操作 | 停止调试 → 徽标暂停 n/m 且状态「调试已停止」；开始调试 → 恢复；连接按钮禁用并有说明 |
| live 写值 | 只读点点击「写入值」提示只读；可写点打开统一弹窗显示点位信息/可写范围，输入数值确认后展示逐条回执（含 5102 禁止盲目重试说明）与读回核实；批量写入对勾选点生效 |
| live 点位工具 | 「读取」回填或中文失败提示；「点位回收站」可列表/恢复/彻底删除/清空；「批量工具」查找替换/地址偏移/克隆设备可用并热重载刷新 |
| live 虚拟点位 | 新增虚拟点位源寄存器需匹配当前设备已有测点，保存后出现在同设备点表且描述显示公式；编辑/删除走 /api/point-tools/virtual |
| live 系统页 | 各分组真实数据渲染：时间/NTP 可保存 NTP 配置、用户分组可改密、日志分组下载归档与审计查询、硬件分组健康报告/看门狗/磁盘趋势、关于分组证书列表/上传/续期；只读字段与禁用按钮有原因说明 |
| live 报警配置 | 侧边栏「报警配置」可进入；原「报警规则」布局完整可用：规则 CRUD/启停/复制/批量/恢复默认持久化到 `alarm_rules` 并热更新引擎，触发状态来自后端活动报警，不伪造事件 |
| live 北向配置 | 侧边栏「北向配置」可进入；原「数据上送」布局完整可用：目标（含规则）/自定义预设持久化到 `north_targets / north_presets`，仅首条启用 MQTT 与 Webhook 目标驱动运行时并提示需重启项 |
| live 后端工具箱 | 工具箱出现 7 个「后端真实」工具卡；报文发送可暂停/恢复总线并输出请求/响应/错误；自动识别与寄存器扫描可轮询显示进度并中止；从站扫描输出在线地址表；抓包刷新/清空输出实时帧快照；从站模拟器可启动/改寄存器/停止；IEC104 按 IOA 返回命中/未命中 null/全站快照 |
| mock 回归 | `?api=mock` 无登录层、保留模拟徽标/趋势与模拟历史、系统可编辑、北向/报警仍为离线演示视图、工具箱仅 6 个本地工具（不含后端真实卡）、日志有演示事件；live 专属菜单项（写入值/批量写入/回收站/批量工具/抽屉读值）隐藏且无 JS 错误 |

---

## 7. 遗留与边界

- `gateway-web/contracts/` 为冻结的 v1.0 **目标设计契约**（`/api/v1`、camelCase、If-Match、cookie/CSRF、alarm-rules/forward-targets 等），当前实现不按该契约访问，详见 [`docs/frontend-integration.md`](../frontend-integration.md) §7。
- 系统配置安全子集、报警规则 CRUD/事件、北向多目标（单目标生效）/预设、概览采集趋势、历史多点叠加均已接通 live；OS 网络配置写接口、多目标并行运行时等后端未提供能力仍明确说明 / 禁用；访问控制页与 `/api/access/*` 已整体下线。
- 旧 Vue 前端及其构建/测试命令已不适用于当前 `gateway-web/`。
