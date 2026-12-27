# 前端合并集成说明（gateway-web × Rust 后端）

> 更新日期：2026-12-19（对应合并 Step 1 ~ Step 7，含 2026-12 精简后的端点口径）
> 适用范围：`gateway-web/` 原生 HTML/CSS/JS 调试工作台与 `gateway-api` / `gatewayd` 的实际对接实现。
> 实现以 `docs/api-surface.md` + 后端源码为准；`gateway-web/contracts/` 下 v1.0 契约保留为**目标设计参考**（见 §7）。

---

## 1. 总体方式

- **前端零构建、随仓库交付**：`gateway-web/` 下 `workbench-ui.html`、`css/*`、`js/*` 为静态资源，由 `gatewayd` 同源托管。
- **页面不重写**：页面继续读写原有全局模型（`driverConfigs / channelConfigs / deviceMeta / devicePoints / alarmRules / fwTargets / sysState / pointTemplates`）。
- **桥接层**：`gateway-web/js/live-bridge.js` 及其拆分模块（`live-bridge-state/map/model/serialize/push/ops/logs.js`）负责「后端 DTO ↔ 全局模型」双向映射；`js/api-client.js` 负责请求通道（Bearer、信封解包、错误中文化、WS 子协议）。
- **双模式**：
  - `mock`（默认，双击 `workbench-ui.html` 或 `file://` 可用）：不发起任何网络请求，保留离线演示能力；
  - `live`：`?api=live` 或 `localStorage.gwApiMode='live'`，以后端为唯一事实源，业务配置不落 `localStorage['gwcfg.v1']`。
- **功能收敛原则**：后端缺失功能在 live 模式下只读展示 / 禁用入口 / 隐藏并说明原因，**不做假保存**；后端独有能力本轮不补 UI，登记在 §6。

---

## 2. 部署与静态托管

| 项目 | 说明 |
|---|---|
| 静态目录解析顺序 | `GATEWAY_WEB_DIR` 环境变量 → `./ui-dist` → `./gateway-web` → `../gateway-web` → 兜底内置页 `gateway-api/src/web/builtin_ui.html` |
| 入口文件 | 优先 `index.html`，其次 `workbench-ui.html`（当前目录直接使用 `workbench-ui.html`，无需改名） |
| 缓存策略 | 后端对静态资源统一加 `Cache-Control: no-cache`（前端无内容 hash，避免浏览器启发式缓存旧 JS）；`/api/*` 未命中路由返回 404 JSON，不落入 SPA |
| 推荐启动 | 仓库根执行 `cargo run -p gatewayd`（或设置 `GATEWAY_WEB_DIR` 指向 `gateway-web` 的绝对路径），打开 `http://<web.listen_addr>/` |
| 环境变量 | 本地开发/测试常用：`GATEWAY_CONFIG_PATH`、`GATEWAY_WEB_DIR`、`GATEWAY_TEMPLATE_BUILTIN`、`GATEWAY_TEMPLATE_CUSTOM`、`GATEWAY_DIAG_LOG`、`GATEWAY_DB_PATH` 等；隔离测试用临时目录 + 临时配置 |
| 与 `ui-dist` 关系 | `ui-dist/` 为发布包静态目录：`deploy/build-release.sh` 把 `gateway-web/` 的 `workbench-ui.html`（同时落为 `index.html`）、`css/`、`js/` 打进发布包 `ui-dist/`，`install.sh` 安装到 `/opt/gatewayd/ui-dist` 并注入 `GATEWAY_WEB_DIR`；本地开发也可直接指向 `gateway-web/` |

### 登录与请求通道

- `POST /api/auth/login` 豁免信封，返回裸 `{"username":"...","role":"admin|operator|viewer","csrf_token":"...","using_default_password":bool,"expires_in_secs":43200}`（永不返回主 token），并签发 `Set-Cookie: gw_session=<sid>; HttpOnly; SameSite=Lax; Path=/; Max-Age=<session_abs_secs>`（`web.cookie_secure` 可强制/禁止 `Secure`，默认仅经可信回环反代且 `X-Forwarded-Proto: https` 时加 `Secure`）。浏览器端**不再把任何 token 存入 `localStorage`**（启动时自动清除遗留的 `gateway_api_token`）。
- 其余请求依赖同源 Cookie 会话（`credentials: 'same-origin'`），统一解包 `{code:0,message,data}`，`code!==0` 或非 2xx 抛 `GwApiError`（数字业务码 + 常见英文错误已映射为中文提示）。写请求额外携带内存中的 `X-CSRF-Token`（来自登录/`whoami` 响应）；跨站 `Origin/Referer` 或无/错 CSRF 返回 403（8006/8007）。
- 401 / 业务码 8000 触发 `gw:unauthorized` 事件，由内置登录层接管（不再跳转不存在的 `/login`）；页面刷新后通过 `GET /api/auth/whoami`（自动带 Cookie）恢复登录态；退出登录调用 `POST /api/auth/logout` 吊销服务端会话并清 Cookie。
- WebSocket：
  - 实时数据 `/api/realtime` 与诊断日志 `/api/diagnostics/logs`：每次建连（含重连）前先 `POST /api/auth/ws-ticket` 取 60 秒一次性 ticket，再 `new WebSocket(url, ['gw-ticket.' + ticket])`；服务端核销一次性 ticket 并校验同源 `Origin`（ticket 出示即作废，失败 401/403 不回退 Cookie）。后端仍兼容旧客户端同源 Cookie WS 与脚本 `Sec-WebSocket-Protocol: bearer.<token>`。
- 脚本/自动化/集成客户端直接使用 `Authorization: Bearer <web.api_token>`（配置中读取），登录端点永不返回主 token；WS 兼容 `Sec-WebSocket-Protocol: bearer.<token>`。合并期不做 `If-Match` 乐观锁（后写覆盖），多端并发冲突登记为后续增强。
- 多用户与角色：`web.users[]` 启用且配置 `password_hash` 的账号可登录；`whoami` 返回 `role` 与 `scopes`（admin=`["*"]`、operator=`["read","operate"]`、viewer=`["read"]`）。RBAC 由后端强制：viewer 拒绝写操作，operator/viewer 拒绝审计、系统配置与改密路径（403/8008）；前端 `GwApi.role / canOperate() / isAdmin()` 可用于显隐管理入口。
- 会话策略：`web.session_idle_secs`（空闲过期，默认 1800 秒）、`web.session_abs_secs`（绝对过期，默认 43200 秒）、`web.cookie_secure`（`null` 自动 / `true` 强制 / `false` 关闭）、`web.session_persist`（默认 false；开启后会话表仅以 `SHA-256(sid)` 键落盘，路径 `GATEWAY_SESSION_FILE` → `GATEWAY_DB_PATH` 同目录 → `./sessions.json`，重启后仍有效）。Unix 下持久化文件以 `0600` 权限创建并在启动/落盘时收紧；Web 服务内置每 5 分钟清理任务，移除过期会话与过期一次性 WS ticket，并在有会话被清理时同步裁剪持久化文件。
- CSP：工作台响应头已收紧为 `script-src 'self'` + `style-src 'self'` + `style-src-elem 'self'` + `style-src-attr 'none'`，前端零内联脚本与零内联 `style` 属性；模板中的动态宽度/背景改用 `data-w` / `data-bg` 标记，由 `core.js` 的 `gwHydrateStyles()` 通过 CSSOM 赋值。

---

## 3. 字段映射表（后端 snake_case ↔ 前端全局模型）

### 3.1 拓扑与设备

| 后端 | 前端模型 | 规则 |
|---|---|---|
| `buses[].port_name` | `channelConfigs` key | 后端 bus = 前端通道 |
| 总线协议 + `tcp_addr` + `modbus_mode` | 驱动显示名（`Modbus RTU / Modbus ASCII / Modbus TCP / DL/T 645-2007 / CJ/T 188-2018`）与 `driverConfigs` key | 驱动按协议派生，不单独持久化；采集参数取总线 `timeout_ms / retry_count / retry_delay_ms` 与点位最小 `interval` |
| `buses[].tcp_addr` | `channelConfigs[key].network.ip/port` | `host:port` 拆分；空则有线串口 |
| `baud_rate/data_bits/parity/stop_bits` | `channelConfigs[key].serial.*` | 校验位：`none/even/odd` ↔ `无(None)/偶(Even)/奇(Odd)` |
| `devices[]` → `id/name/bus/protocol/address` | `deviceMeta[devKey]` | `devKey = device.id`；`protocol` 派生前端 `proto` 与显示名 |
| `points[]`（`device_id` 为空） | 「未绑定设备 · `<bus>`」虚拟分组 | 前端按总线归组展示；在设备参数中保存会自动转为真实设备（`device.create` + 批量 `point.update` 绑定该总线全部直配测点） |
| 新建无模板设备 | 自动套 `空模板_Modbus / 空模板_CJT188 / 空模板_DLT645` | 满足后端 template/protocol 强校验且不展开额外点位（直配模式）；模板文件位于 `templates/builtin/empty_*.json` |
| 模板展开点位 | `devicePoints[devKey]` 中只读行（`_backendExpanded`） | 来源 `GET /api/devices/:id/points`；不在 `config.points` 中，live 下点位配置弹窗字段/保存/删除/就地编辑均禁用并提示到「点位模板」页修改 |
| 统一对象参数面板 | `channelConfigs` + `driverConfigs.acq` + `deviceMeta` | 双击驱动/通道/设备打开同一面板，按链路展示驱动、通道、设备三段并标注作用域，默认仅展开当前对象块、其余块折叠为摘要行（点击块头可展开/收起）；单次保存只应用有改动的块（驱动→通道→设备），校验失败会展开对应块并保持面板打开。只读拓扑信息（下挂规模、所属驱动/协议/通道）收进块头摘要或信息条，运行状态收进块头（live 隐藏）；通信时序统一收敛到通道块：超时（`timeout_ms`）、重试次数（`retry_count`）、重试间隔（`retry_delay_ms`）均按通道独立保存，通道名（新建时作为 bus `port_name`）、串口参数、TCP 地址同样可编辑；不可映射字段禁用/隐藏：驱动名称/启用状态/采集周期、通道停用/流控/冗余地址。设备块地址对 Modbus（含 Modbus TCP）统一为从站地址/单元标识（1–247，默认 1），原生协议为设备地址；计量类型为电表时展示并保存默认 PT/CT 与综合变比，非电表隐藏整块计量参数。新建采集链路复用同一面板：顶部选择协议/设备模板/归属驱动（新建或已有；同一协议只能有一个驱动，默认协议已有驱动时自动归入已有驱动，选择「新建驱动」且协议已存在会提示并拦截保存；未选已有驱动且默认协议无驱动时默认 Modbus TCP，避免本机无串口硬件导致开箱创建失败），自动带出默认通道与通信参数、模板计量类型和空模板；一次保存按驱动→通道→设备顺序创建，live 下整包提交失败整体回滚并保留表单输入，成功后树展开选中新设备并可继续新增测点。驱动下存在多个通道、通道下存在多台设备时，通道块与设备块头提供兄弟对象切换并标注数量/作用域；切换前若存在未保存修改会二次确认，切换后重建脏基线。PT/CT 采用「设备级默认 + 点位级覆盖」：设备级仅对计量类型为电表的点位生效，点位弹窗留空即继承设备默认、填写则覆盖当前点位，有效倍率与表格换算同口径；非电表设备在点位弹窗同样隐藏点位级 CT/PT 与变比说明；点位弹窗中 `scale` 标注为「换算倍率（固定）」，字节序/字序仅 Float 等多寄存器类型显示。点位弹窗默认只露出基础参数与采集周期，超时/偏移/变比/公式/写入保护收进「高级参数」折叠（校验失败自动展开）；弹窗头部提供上一条/下一条与序号（`Alt+↑/↓` 切换、`Ctrl+Enter` 保存），单位输入提供常用单位补全，Modbus 地址提示实时显示 HEX/DEC 互换值。对象面板编辑态同样支持「高级参数」折叠；保存按钮显示「保存中…」并等待写入结果，写入失败保留面板可重试。点位弹窗对 Modbus 地址重复/非法与测点 ID 非法提供输入后即时行内提示；公式输入按后端 `raw` 语法做前端校验并提供原始值试算预览；对象面板顶部链路摘要可点击直接展开对应块 |
| 虚拟点位 | `devicePoints[devKey]` 中 `virt=true` 行（`_vp` 保存后端元数据） | 来源 `GET /api/point-tools/virtual`；`device_id` 为空时挂到未绑定设备/首台设备；新增/修改/删除/重算走 `/api/point-tools/virtual` 专用接口（不入 `config.points`，整包保存时跳过）。公式双向转换：后端 `{point_id}` ↔ 前端源码 R1..Rn + 5 位源寄存器绝对地址（`0/1/3/4` 区号 + `address_num+1`），保存时源寄存器必须能匹配当前设备已有测点；模板虚拟点位仍禁止保存 |

### 3.2 点位字段

| 后端 `PointConfig` | 前端点位对象 | 说明 |
|---|---|---|
| `id` | `pid` | 新建时桥接层生成全局唯一安全 ID |
| `name` | `name` | — |
| `unit` | `unit` | `null` 显示为 `—` |
| `data_type`（u16/i16/u32/i32/u64/i64/f32/f64） | `type`（Word / Short / Float / Boolean） | 保存时按前端类型回落（Float→f32，Short→i16，其余 u16） |
| `byte_order`（ABCD/DCBA/CDAB/BADC） | `byte` + `word` | DCBA→小端+低字在前；CDAB→大端+低字在前；BADC→小端+高字在前；其余→大端+高字在前；`null` 保留 `null` |
| `function_code` + `writable` | `reg`（寄存器类型）+ `perm` / `wr` | 1/5/15→线圈，2→离散输入，4→输入寄存器，3/6/16→保持寄存器；`writable=true` → `perm=rw`，否则只读 |
| `address_num` | `addr` | Modbus 显示地址为 `hex4(address_num)+'H'`（前端地址列展示）；提交时按后端 `modbus_display_address` 口径生成 5 位展示地址 `address`（区号 + 1 基偏移），避免误报重复寻址 |
| `data_id` | `di` | 仪表 DI（DL/T 645、CJ/T 188） |
| `scale` / `offset` / `formula` | `scale` / `desc` | `scale` 转字符串；`offset`/`formula` 拼进描述展示 |
| `interval`（秒） | 驱动 `acq.cycle`（ms） | 通道周期取同总线点位最小 `interval × 1000`；点位自身保存时 `interval` 取原值或最小 1 秒 |
| `description`（可选） | `desc` | 后端落库的备注；未配置时前端仍按 `formula / offset` 生成展示性兜底（未改动不会写回 `description`） |
| `enabled`（缺省 true，仅停用时落盘 `false`） | `en` | 停用点位保留在配置/点表中但不进入采集调度与入队；`/api/status` 不会出现该点 |
| `alarm_high / alarm_low` | 不在点位弹窗暴露 | 报警阈值统一在报警配置页通过 `PUT /api/alarm-rules` 配置报警规则；点位弹窗不再编辑旧点位级阈值，保存其它字段时保留模型已有旧值不清除 |
| 运行值 `last_good_value / quality / consecutive_failures` | `val / q / qr` | `consecutive_failures` 0→GOOD、1~2→UNCERTAIN、≥3→BAD；原因键 `stale/retry/overRange/timeout/...` |
| 实时流 `DataPoint[]` | `val / q / qr` | `/api/realtime` 批次按 `point_id` 更新对应点位并局部刷新 |

### 3.3 模板与配置节

| 后端 | 前端 | 说明 |
|---|---|---|
| `GET/POST /api/templates`、`DELETE /api/templates/:name` | `pointTemplates[]`（id 用 `be:<name>`） | 后端以 `name` 为主键；保存时以 GET 原始模板为底合并保留未映射字段（`offset/deadband/ct_ratio/pt_ratio/aggregation/default_byte_order/function_code/register_count` 等）；含虚拟点位的模板在 live 下禁止保存并提示 |
| 配置 `mqtt` / `webhook` / `ntp` / `web` / `queue` 等未映射节 | 不映射 | 整包保存时以 `GET /api/config` 为底保留原值；脱敏字段（如 `api_token/password`）后端导入时自动还原 |
| `sysState`（系统配置页） | live 模式展示后端真实字段 + 真实写操作 | 网络来自 `/api/diagnostics/gateway` + `web.listen_addr`；时间/NTP 来自配置 `ntp` 节 + `/api/ntp/status`；关于来自 `/api/version` + `/api/certificates`；硬件来自 `/api/diagnostics/gateway` + `/api/health/report` + `/api/health/disk/history`；看门狗来自 `/api/watchdog/services` + `/events`；可执行 `POST /api/ntp/sync`、`POST /api/auth/password`、`POST /api/system/settings`（安全配置子集）、整包 `POST /api/config`（NTP 编辑）、证书上传/续期、日志归档下载、审计日志查询、内部服务重启 |

---

## 4. 写链路与运行操作

| 前端动作 | live 模式后端请求 | 说明 |
|---|---|---|
| 改设备名 / 参数 | `PUT /api/devices/:id` | 仅提交 DevicePayload 白名单字段 |
| 新建采集链路 | `POST /api/config/validate` → `POST /api/config`（新增总线时整包） | 一次创建驱动 + 通道 + 设备；可选设备模板（非空模板由后端展开点位，创建后重新拉取模型）；失败整体回滚、树无残留且表单输入保留；成功选中新设备并可继续新增测点 |
| 新增 / 删除设备 | `POST /api/devices`、`DELETE /api/devices/:id` | 新建设备自动套空模板；删除级联软删其点位 |
| 新增 / 修改 / 删除点位 | `POST /api/devices/:id/points`、`PUT /api/points/:id`、`DELETE /api/points/:id` | 整行提交 PointPayload（含 `description` / `enabled`）；模板展开点位只读跳过；资源级 CRUD 遇批量地址互换等瞬时冲突（多条 op）自动回退整包 `validate → POST /api/config` |
| 批量点位修改（CSV 导入等） | `POST /api/config/validate` → `POST /api/config` | 总线变更、未绑定设备新点位等走整包保存兜底，保留未映射字段 |
| 导出 / 导入配置 | `GET /api/config` / `POST /api/config` | 导出为后端格式（凭据脱敏）；导入只接受后端 GatewayConfig 格式并整包热重载 |
| 模板保存 / 删除 | `POST /api/templates`、`DELETE /api/templates/:name` | 重命名先存新名再删旧名 |
| 写点位值 | `POST /api/point-tools/write` | 统一弹窗（`#ptWriteModal`）：展示地址/类型/当前值/`write_min~write_max`/可写范围，支持单写与勾选批写、操作人、幂等键、写入后逐点读回核实（`GET /api/points/:id/read`）；结果表逐条展示 status/outcome/quality/原因；5102 结果未知突出提示禁止盲目重试；只读点前端先拦截，后端仍二次校验白名单 |
| 立即读取点位 | `GET /api/points/:id/read` | 点位配置弹窗「读取」按钮：真实发起一次现场采集，回填数值/质量，失败提示后端原因 |
| 点位回收站 | `GET /api/point-trash`、`POST /api/points/:id/restore`、`DELETE /api/point-trash/:id`、`DELETE /api/point-trash` | 点位「更多 → 点位回收站」弹窗：列表/恢复/彻底删除/清空；恢复或删除后重新拉取模型 |
| 批量点位工具 | `POST /api/point-tools/find-replace/search|apply`、`POST /api/point-tools/offset/apply`、`GET /api/point-tools/clone/devices`、`POST /api/point-tools/clone/apply` | 点位「更多 → 批量工具」弹窗：查找替换（按字段分组应用）、地址偏移（搜索结果 + 点位表勾选）、克隆设备点位；执行前二次确认，成功/失败后整包刷新模型 |
| 虚拟点位 CRUD | `GET/POST /api/point-tools/virtual`、`PUT/DELETE /api/point-tools/virtual/:id` | live 下点位配置弹窗保存/删除虚拟点位走专用接口（不触发整包 config 写入）；保存成功重新拉取模型；公式引用需匹配已有测点 ID |
| 停止调试 / 开始调试 | `POST /api/buses/:name/pause` / `resume`，`GET /api/buses/paused` | 「暂停全部总线 / 恢复被暂停总线」；状态栏徽标显示 `实时 · 已连接 · 暂停 n/m 条总线` |
| 连接 / 断开按钮 | 无对应接口 | live 下禁用并提示「通道连接由网关采集引擎自动管理」 |
| 立即校时 / NTP 配置 | `POST /api/ntp/sync`；`GET /api/config` → `POST /api/config/validate` → `POST /api/config` | 时间分组可编辑 `ntp.server / ntp.sync_interval`（周期分钟→秒），整包保存前二次确认并热重载；其他配置节原样保留 |
| 修改密码 | `POST /api/auth/password {old_password,new_password}` | 用户与权限分组表单：新密码 6~64 位、两次确认；成功后轮换 `api_token` 并撤销全部旧会话（主 token 客户端返回新 token；Cookie 会话由响应 `Set-Cookie` 重签当前会话并更新内存 CSRF Token），无需重新登录 |
| 证书管理 | `GET /api/certificates`、`POST /api/certificates/upload`（PEM JSON）、`POST /api/certificates/renew` | 关于分组展示证书主题/到期/剩余天数/绑定用途；「上传替换证书」弹窗支持选择文件或粘贴 PEM（前后端均校验）；续期需二次确认 |
| 看门狗 / 健康 / 磁盘趋势 | `GET /api/watchdog/services|events`、`POST /api/watchdog/services/:name/restart`、`GET /api/health/report`、`GET /api/health/disk/history` | 硬件资源分组展示健康状态/汇总/问题清单、服务列表（主进程重启按钮禁用并说明）、自愈事件、磁盘剩余空间采样；重启内部服务需确认 |
| 日志归档下载 / 审计日志 | `GET /api/diagnostics/logs/download?date=&lines=`、`GET /api/audit/logs?action=&target=&source=&limit=` | 日志分组按日期下载归档（fetch + 同源会话 Cookie 转 blob，不把 token 放进 URL）；「查询审计日志」弹窗支持 action/target/source 子串过滤与 limit 提示（服务端上限 1000） |
| 报警配置 | `PUT /api/alarm-rules`、`GET /api/alarm-events?limit=`、`GET /api/alarm-events/active?limit=&level=`（规则读取统一走 `GET /api/config`） | 规则持久化在 `GatewayConfig.alarm_rules`；前端保存/删除/启停/复制/批量/恢复默认统一 `PUT /api/alarm-rules` 整表替换，后端校验并热更新规则引擎（gt/lt/out/change/offline + hold，阈值/变化率/离线）；live 触发状态与事件来自 `/api/alarm-events`，概览「当前告警」消费 `/api/alarm-events/active`（补全规则条件与设备/测点展示名，按级别与触发时间排序）；点位级 `alarm_high/alarm_low` 继续由 `PUT /api/points/:id` 维护 |
| 北向配置 | `PUT /api/north/targets`、`PUT /api/north/presets`（读取统一走 `GET /api/config`） | 目标（含协议参数/发送参数/上送规则）与自定义场景预设持久化在 `north_targets / north_presets`；遵循「先落盘 + 单目标生效」：仅第一条启用的 MQTT 与第一条启用的 Webhook 目标映射到 `mqtt / webhook` 运行配置（MQTT 在线热重载，Webhook 需重启建立连接），其余目标仅保存不运行并在保存回执中说明；live 下页面读写全部可用 |
| 后端调试工具 | `/api/protocol-tools/packet-editor/*`、`auto-detect/*`、`slave-scan`、`register-scan`（含 `/:id` 与 `/:id/suggestions`）、`packet-capture/*`、`simulator/*`、`iec104/ioa-read`、`/api/protocols`、`/api/point-fields`、`/api/protocols/:name/diag` | live 工具箱 7 个后端工具卡；总线占用类操作提示先暂停总线（报文发送内置暂停/恢复按钮），自动识别/寄存器扫描 start→轮询进度可中止，模拟器默认仅监听回环且可改寄存器，IEC104 未命中返回 null 不伪造 0 |
| 历史查询 / 导出 | `GET /api/history`；`GET /api/history/multi`；`GET /api/history/export` | 单点位查询（`step` 分钟 → `downsample` 秒）；「叠加测点」多选（最多 4 个）走 `/api/history/multi` 并按时间戳并集对齐叠加曲线（主测点做 KPI/明细，缺采样处断线）；live 导出优先下载后端 CSV（fetch + Bearer，读取 `X-History-Total/Returned/Truncated` 提示），失败时保留本地 CSV 兜底并明确说明；错误按 400/401/权限/5xx/网络细分中文原因，空数据单独提示 |
| 概览诊断统计 | `GET /api/diagnostics/trend?hours=`、`GET /api/diagnostics/stats?period=day`、`GET /api/diagnostics/bus-load`、`GET /api/health/report` | 概览趋势图读取真实采集量时间桶（`/api/diagnostics/trend`，近 12h 按约 24 桶统计正常/异常落库样本，空桶补零），趋势区同时保留近 24h 汇总、错误类型分布、设备统计；通道负载优先显示后端 `utilization`（无采样显示「—」）；健康问题并入配置体检与待关注 |
| 日志首屏 | `GET /api/diagnostics/logs/download?lines=300` | 纯文本 JSON 行，解析 `timestamp/level/target/fields.message` |
| 日志实时流 | WS `/api/diagnostics/logs` | 同源 HttpOnly 会话 Cookie（服务端校验 Origin），实时追加；按 target/message 启发式归类页签 |
| 系统信息 | `/api/version`、`/api/ntp/status`、`/api/diagnostics/gateway`、`/api/status`、`/api/diagnostics/logs/archives`、`/api/auth/whoami`、`/api/diagnostics/stats?period=day`、`/api/certificates`、`/api/watchdog/*`、`/api/health/report`、`/api/health/disk/history` | 系统配置页真实数据展示与写操作，同时作为概览 KPI/统计/健康数据源（缓存 5 秒） |

---

## 5. 页面能力矩阵（live 模式处置）

| 页面 | 后端可用能力 | live 模式处置 |
|---|---|---|
| 概览 | `/api/status`、`/api/realtime`、`/api/diagnostics/trend`、`/api/diagnostics/stats`、`/api/diagnostics/bus-load`、`/api/health/report`、`/api/alarm-events`、`/api/alarm-events/active` | KPI 用真实字段；趋势区绘制 `/api/diagnostics/trend` 真实采集时间桶（无桶时回退近 24h 统计汇总）；通道负载使用后端 utilization；健康问题并入体检；「当前告警」消费 `/api/alarm-events/active`（展示级别/名称/测点条件/触发值/触发时间，可点击跳转规则，空态区分未配置规则与无触发）；隐藏「模拟数据」徽标 |
| 南向配置（工作台） | buses/points/devices/templates CRUD、config validate/save、realtime、status、point-tools、point-trash、virtual、find-replace/offset/clone、points/:id/read | 核心链路完整可用：树/点位表/模板/保存；统一写值弹窗（单写/批写/操作人/回读/逐条回执）、立即读取、点位回收站、批量工具、虚拟点位 CRUD 均已接通；总线字段变更走整包保存 |
| 点位模板 | `/api/templates` | 可用（保存/删除/改名同步后端）；虚拟点位模板 live 禁止保存并说明 |
| 北向配置 | `PUT /api/north/targets`、`PUT /api/north/presets`（读取统一走 `GET /api/config`） | 原「数据上送」页面完整可用：目标/发送参数/上送规则/场景预设读写均落到后端；仅首条启用的 MQTT 与 Webhook 目标映射运行时，保存回执展示实际生效目标与需重启说明 |
| 报警配置 | `PUT /api/alarm-rules`、`GET /api/alarm-events`（规则读取统一走 `GET /api/config`） | 原「报警规则」页面完整可用：规则增删改/启停/复制/批量/恢复默认持久化并热更新规则引擎；触发中标记来自后端活动报警；不伪造告警 |
| 历史数据 | `/api/history`（单点位 + downsample）+ `/api/history/multi` + `/api/history/export` | 可用：真实历史库查询/曲线/明细/统计；叠加测点走多点接口对齐绘制（主测点做 KPI 与明细）；live 导出走带 Bearer 的后端 CSV 并提示截断，失败回退本地 CSV；错误细分（400/401/权限/5xx/网络）；越限仍不做前端规则判定（后端报警规则另在报警配置页维护） |
| 工具箱 | `/api/protocol-tools/*`、`/api/protocols`、`/api/point-fields`、`/api/protocols/:name/diag` | 已精简为 7 个入口：设备探测（从站扫描 / 参数确认 / 寄存器扫描+点位建议，子页签合并）、报文发送（预置帧/真实下发/暂停恢复总线/协议诊断/字段字典）、报文解析（含寄存器计算）、抓包、从站模拟器、IEC104 IOA 读取、协议辅助（时间戳转换）；已删除串口调试助手、端口扫描、点表导出入口与相关前端/诊断探测代码；mock 下仅保留本地的报文解析与协议辅助 |
| 系统配置 | 只读接口 + `POST /api/system/settings`（日志级别/保留天数/队列上限/NTP/Web 站点配置子集）+ `POST /api/ntp/sync` + `POST /api/auth/password` + 证书/看门狗/健康/归档下载/审计/整包 NTP 修改 | 不改 OS 网络；日志分组新增「系统参数（安全配置子集）」可编辑并保存（日志级别热重载、保留天数立即注入存储层、`web.allow_anon_read` 需主 token），队列上限与实时广播缓冲标注需重启；NTP 仍支持独立保存；改密、证书上传/续期、日志归档下载、看门狗内部服务重启、健康报告、审计查询均真实调用后端；导出系统信息导出后端只读快照 |
| 用户权限（系统页分组） | `/api/auth/whoami` + `/api/auth/password` + `/api/auth/logout` + `/api/auth/ws-ticket` + `web.users[]` | 展示当前登录身份与安全提示；提供修改密码表单（成功后后端重签当前会话并重连 WS）；退出登录调用服务端登出接口；后端已支持 `web.users[]` 多用户登录与 admin/operator/viewer 角色授权（由 config.json 配置，页面暂无多用户管理表单，仍禁用并说明） |

---

## 6. 后端独有与已下线端点

已下线并删除的端点：`convert/rules` CRUD（协议转换规则）、`packet-replay/*`（回放会话保存/执行）、`webhook/test`、报警规则单条 CRUD、访问控制域 `/api/access/*`（限流规则/统计/访问日志），以及无前端入口的只读冗余端点 `GET /api/alarm-rules`、`GET /api/devices`、`GET /api/north/targets`、`GET /api/north/presets`、`GET /api/point-tools/offset`、`GET /api/protocol-tools/register-scan`、`DELETE /api/protocol-tools/register-scan/:id`、`POST /api/point-tools/virtual/:id/recalc`；`protocol-tools` 的预置帧/下发、自动识别、从站/寄存器扫描、抓包、从站模拟器、IEC104 IOA、协议/字段字典/协议诊断均已接入前端。

- 访问控制页与 `/api/access/*` 已整体下线，配置项 `web.rate_limit_per_sec` 同步移除，改由后端内置被动速率限流保护 `/api/*`；原授权（License）功能已整体删除（`/api/license*` 下线，配置 `license` 段与配额校验移除）

以下后端能力保持可用（API 契约未变），但前端未新增页面/按钮，登记为后续可选增强：
- 多端并发版本控制（`If-Match` / `revision` 乐观锁）、多用户/角色管理页面（后端已按 `web.users[]` 与角色强制授权，页面表单待补）、OS 网络配置写接口（均需后端扩展，见 `next-plan.md` P4）
- 北向多目标运行时仅「单 MQTT + 单 Webhook」生效；多目标并行投递与上送规则级运行时过滤尚未实现（规则先持久化，页面联动判定保持可用）

---

## 7. 文档定位：v1 契约 = 目标设计

`gateway-web/contracts/`（`openapi.v1.json`、`domain-model.v1.schema.json`、`ws-protocol.v1.schema.json`）为**冻结于 2026-12-16 的目标设计参考（camelCase、`/api/v1`、`If-Match`、`/api/v1/stream`、cookie+CSRF 假设）**，与当前合并实现并不一致：

- 当前实际接口前缀为 `/api`（无 `/api/v1` 双轨）；
- 浏览器鉴权已采用 HttpOnly 会话 Cookie（`gw_session`）+ CSRF（`X-CSRF-Token` + 同源 Origin）+ 一次性 `gw-ticket.<ticket>` WS 握手（同源 Origin 校验，旧 Cookie WS 兼容），并保留 Bearer token / WS `bearer.<token>` 子协议供脚本集成；
- 响应为后端信封 `{code,message,data}`；字段为 snake_case；
- 无 v1 目标契约的 `/alarm-rules` / `forward-targets` CRUD 与 `/system` 表单读写接口（实际能力以 `/api/*` 与 `api-surface.md` 为准）；
- 历史为单点位 `/api/history`，实时 WS 推原始数组批次。

后续若升级到 v1 目标契约，应单独评审并同步后端模型、前端桥接与契约测试；在此之前以 `docs/api-surface.md`、后端源码与本文件为准。

---

## 8. mock 回退与调试入口

- 默认模式（无 `?api=` 参数且未设置 `localStorage.gwApiMode`）= `mock`：不发起网络请求，可双击 `gateway-web/workbench-ui.html` 离线演示。
- 切换 live：URL 加 `?api=live` 或控制台 `localStorage.gwApiMode='live'`；切回 mock：`?api=mock` 或 `localStorage.gwApiMode='mock'`。
- `?reset=1` 清空本地快照回到演示数据；`?page=overview|template|forward|alarm|history|toolbox|system` 直达功能页。
- live 模式登录失效时清内存会话态并回登录层；主动登出会调用 `POST /api/auth/logout` 吊销服务端会话、派发 `gw:logout` 断开实时/日志 WS 并清空内存缓存与模型，随后整页刷新回登录页（避免共享终端残留已加载配置/实时数据）。

---

## 9. 自动化回归

```bash
# 前端契约静态检查（v1 样例文档引用一致性）
node gateway-web/scripts/contract-check.mjs

# 前端安全 / 数据回写 / 关键流程静态与 vm 回归（无需外部依赖）
node gateway-web/scripts/frontend-security-check.mjs

# 合并回归（Node 22，无额外依赖；自动拉起隔离 gatewayd + 临时配置/模板/日志/DB）
# 覆盖：静态托管与缓存头、401/登录/whoami/坏 token、配置与模板读取、
#      设备/点位/模板 CRUD、点位 description/enabled 落库与停用点不入调度、
#      整包地址互换校验/保存（批量冲突回退路径）、config validate、写点位回执、
#      历史查询、总线暂停/恢复、系统/诊断只读接口、日志 tail、realtime 与 logs WS 握手；
#      P1：立即读取、回收站 list/restore/purge/清空、虚拟点位 CRUD、
#      查找替换/地址偏移/克隆/导出、证书/看门狗/健康报告/磁盘历史/总线负载/审计过滤、
#      历史导出响应头、NTP 安全子集整包落盘、改密与 token 轮换；
#      P2：点位阈值落库/清空、北向状态/连通检测、
#      协议清单/字段字典/预置帧/抓包/下发回执/扫描校验/模拟器启停；
#      P3：全协议内置空模板、GET 脱敏配置原样 validate、已下线端点返回 404/405
node gateway-web/scripts/regression.mjs
# 复用已启动实例：node gateway-web/scripts/regression.mjs --base-url http://127.0.0.1:18090 --token <token>

# 后端单测
cargo test --lib
cargo test -p gateway-api --lib
```

- 回归脚本默认查找 `target/debug/gatewayd[.exe]`（或 `GATEWAYD_BIN`），使用临时目录隔离并清理；不触碰仓库 `config.json`、`logs/`、`data_queue.db`、`templates/custom/`。
- 浏览器端手工回归口径见 `docs/architecture/frontend.md` §6。
