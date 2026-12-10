# 前端技术栈（gateway-web/，已删除）

> **状态**：前端源码 `gateway-web/` 已整体删除（准备从零重构）。
> 旧实现完整留档于 tag `frontend-legacy-final`；视觉规范与旧 README 已复制到
> `docs/legacy-frontend/`。本页保留旧技术栈与约定，作为重写时的参考输入。

> Gateway Platform 文档子页：原 [architecture.md](../architecture.md) 第 3 节独立成页，便于按主题检索与维护。

---

## 3. 前端技术栈（gateway-web/）

### 3.1 核心框架

| 技术 | 版本 | 用途 |
|---|---|---|
| **Vue 3** | (由 `@vitejs/plugin-vue` 引入) | UI 框架，所有页面为 `.vue` 单文件组件，Composition API + `<script setup>` |
| **TypeScript** | ~6.0.2 | 全量类型约束，`tsc && vite build` 构建前类型检查 |
| **Vite** | ^8.3.0 | 构建工具 + 开发服务器（5173 端口），`vite.config.ts` 配置 `/api`、`/health` 代理到后端 8080 |
| **Element Plus** | ^2.14.6 | UI 组件库，`vite.config.ts` 经 unplugin 按需自动引入（见 3.2），中文语言包 zh-cn 由 `app/App.vue` 的 `el-config-provider` 提供 |
| **@element-plus/icons-vue** | ^2.3.2 | Element Plus 图标集 |
| **Pinia** | ^4.0.3 | 状态管理，如 `stores/auth.ts` 管理登录 token 与登录态 |
| **Vue Router** | ^5.3.1 | 路由，`router/index.ts` 定义页面路由与登录鉴权守卫 |
| **Axios** | ^1.20.0 | HTTP 客户端，传输层在 `api/http/`（`instance.ts` / `request` / `responseInterceptor.ts`：自动 Bearer token、统一解包 `{code,message,data}`、401 跳登录、请求日志）；`api/index.ts` 只做业务模块聚合 |
| **ECharts** | ^6.1.0 | 图表渲染，`utils/chart/echarts.ts` 按需引入（LineChart/CanvasRenderer），用于磁盘健康、指标大盘等 |

### 3.2 工程化

| 技术 | 用途 |
|---|---|
| **Vitest** ^5.0.3 | 单元测试（`npm run test`） |
| **@vue/test-utils** ^2.5.1 | Vue 组件测试工具 |
| **jsdom** ^29.1.1 | 测试环境（DOM 模拟） |
| **@playwright/test** ^1.64.0 | E2E 冒烟（`npm run e2e`，仅 chromium；用例在 `e2e/`，详见 3.5） |
| **unplugin-auto-import** | Vue/Element Plus API 自动导入 |
| **unplugin-vue-components** | Element Plus 组件自动按需导入 |

### 3.3 前端目录结构

```
gateway-web/src/
├── api/                # REST 接口封装（40+ 模块，按业务域分组）
│   ├── acquisition/    # 采集域：devices/points/protocols/buses/topology...
│   ├── runtime/        # 运行环境：env/gatewayConfig/inflight/token
│   ├── system/         # 系统域：auth/auditLog/certificates/license/network/ota...
│   ├── uplink/         # 上联域：uplink/webhook/config
│   ├── generated/      # ts-rs 从 Rust struct 自动生成的 TS 类型（勿手改，cargo test export_ts_types 重新生成）
│   ├── http/           # 传输层：instance/request/响应拦截器/日志脱敏/登出门（barrel 出口 index.ts）
│   └── protocolTools/  # 协议工具按业务域分组的接口模块
├── assets/             # 静态资源（全局样式等）
├── components/         # 通用展示组件（DataTable/StatCard/SectionHeader/ErrorBoundary...）
│   ├── dataTable/      # 表格子组件（普通表 / 虚拟滚动 / 分页器 / 错误条），DataTable.vue 为组合入口
│   └── industrial/     # 工业场景控件（波特率/校验位/Modbus 地址输入等）
├── composables/        # 组合式函数（80+ 个，按域分 10 个子目录：core/acquisition/auth/config/
│                       #   dashboard/data/devices/layout/system/uplink；
│                       #   详见 composables/README.md 分类与边界约定）
├── mock/               # 仅放「模拟后端」模块（现仅 1 个：用户权限演示数据，dev 模式下按需
│                       #   动态加载、生产构建被整链消除）；mocks.spec.ts 做孤儿检测，
│                       #   页面接入真实 API 后强制删除对应 mock
├── router/             # 路由配置（index.ts 装配 + routes/index.ts 页面路由，按业务域登记）
├── stores/             # Pinia 状态（auth/gateway/healthReport/notifications/requestLog/
│                       #   sessions/theme/tier/websocket 共 9 个 store；仅放跨页面共享状态，
│                       #   页面内数据由 composables 持有，见 composables/README.md 边界约定）
├── test/               # 测试 setup（vitest，测试文件 .spec.ts 与源码 co-locate）
├── types/              # 全局类型（角色、RouteMeta 增强）
├── utils/              # 工具函数（顶层留 12 个通用模块，其余按主题分 10 个子目录）
│   ├── chart/          # echarts 封装/主题/图表样式/降采样
│   ├── health/         # 健康状态/判级/北向健康/诊断报告
│   ├── csv/            # 导入导出 CSV/ZIP
│   ├── hex/            # 字节编解码/十六进制帧与转储
│   ├── error/          # 错误码/全局错误处理/表单字段错误/诊断提示
│   ├── time/           # 时间格式化（通用/实时/日期）
│   ├── storage/        # 网关上下文/本地存储/安全存储/脏标记
│   ├── ui/             # 确认框/剪贴板/状态取色/质量标签/表格高亮/行键/导航/图标
│   ├── config/         # 配置默认值/片段/退避预设/点位默认值/容量规划/并发
│   ├── device/         # 设备地址换算/复制/通信状态/证据/点位字段/公式引擎
│   └── websocket/      # WebSocket 客户端（连接/心跳/重连/分发/订阅/连接池），index.ts 为出口
├── views/              # 业务页面（140+ .vue：页面 + 同域子组件，一级目录 = 业务域：
│                       #   overview/devices/points/acquisition/data/uplink/ops/system/auth 等）
│   └── layout/         # 框架外壳（Sidebar/Topbar 及其组合式函数）
│       └── menu/       # 侧边菜单分组与侧栏搜索索引数据源
├── app/                # 应用装配层（入口与根组件）
│   ├── App.vue         # 根组件
│   └── main.ts         # 入口（Pinia/Router/ElementPlus 注册）
```

**大文件拆分约定（W2-#15/#16）**：单文件超过 ~800 行即视为「巨型文件」，必须按职责拆为
同域子目录 + barrel 出口（`index.ts` 原样再导出全部对外符号），调用方 import 路径不变；
组件拆分为「主组件（状态与编排）+ 子组件（渲染）」，composable 拆分为「index 组合根 +
按职责分模块」。拆分只改结构不改行为，既有 spec 必须原地继续通过。

**约定已 lint 化（O-8）**：`eslint.config.js` 的 `max-lines`（800 行）把它变成机器断言。
未登记文件超限即 warning——CI 用 `--max-warnings 0` 跑 lint，所以等于阻断。
存量超限文件登记在**冻结账本**
[`scripts/line_budget_frozen.txt`](../../scripts/line_budget_frozen.txt)（与后端共用同一份，
前端条目写 `gateway-web/src/...`，格式同为 `路径<TAB>行数上限`），
账本里的条目带**单文件硬上限**，超出即 lint error——存量不能悄悄长回去；
拆到 800 行以内后请把对应行从账本删掉。测试文件（`*.spec.ts` / `*.test.ts`）与
自动生成物（`src/api/generated/`、`src/utils/ui/ep-icons-compact.ts`）不纳入。
仓库级门禁 `scripts/deploy_lint.ps1` 的 C24 段现在**同时扫描前端**
（`gateway-web/src`）与三个后端 crate（`gateway-core` / `gateway-api` / `gatewayd`），
同一份账本、同一套规则：未登记的新文件 > 800 行、或已登记文件超过其上限，都直接判 FAIL。

**为什么是 800 而不是 500**：500 行的阈值把「正常但偏大」的模块也逼成巨型文件，
于是每次加功能都要先拆文件，拆分本身又制造新文件与新 PR —— 门禁从「防失控」
退化成「无限拆分」。800 行是可读性与不失控之间的平衡点；确需更宽的口径，
唯一办法是在同一个 PR 里显式改基线文件（账本改动会进 review，不会被静默绕过）。

### 3.4 路由 meta 与命名约定

- 命名分层：**目录 = 业务域（名词）**，**页面 = 对象 + 视图能力**（`DeviceTopology` / `PointHub` / `DataPipelineHub`），Hub 容器统一 `*Hub.vue`；
- 路径语义 = `/<业务域>[/<视图能力>]`（如 `/devices/topology`、`/system/config`），Hub 内 tab 一律用 `?tab=<name>` 表达；**已下线/已合并的页面，其旧 path 保留 redirect 别名**（兼容旧书签与外部链接），不为仍在线的 tab 另建别名；
- 路由 `name` 与页面组件名一致，便于从路由反查文件；页面路由统一在 [routes/index.ts](../../gateway-web/src/router/routes/index.ts) 维护，`title` / `requireAdmin` 直接写在记录的 `meta` 中；
- v2.0 起路由不再携带 `tier`：调试/分析/批量功能对所有档位（含失效态）免费，`tier` 不参与访问控制（历史 tier 守卫与 `promoteMeta` 提升逻辑已移除）；
- 消费方（面包屑 `Layout.vue`、`document.title` 的 `main.ts` afterEach、admin 守卫）一律从 `meta` 读取。

### 3.5 Hub 检查器、会话目标与表计寻址边界

**检查器只服务 HubShell。** 断点唯一事实源是 `composables/core/useInspector.ts`：Hub 根节点上报自身壳层宽度（含页签导航列），`<960` 为 `dialog`，`960–979` 为 `drawer`，`≥980` 为 `inline`；同一份宽度还驱动页签导航形态（`≤1240` 改顶部横条，写到 `data-nav-mode`），把 132px 让给内容区，使 1366×768 + 125% 缩放（壳层约 997px）也能常驻第三栏。`HubShell` 将三态写到 `data-inspector-mode`，CSS 不再另写像素断点，也不用视口媒体查询（否则 1241 视口 + 宽侧栏会同时出现「竖导航 + 内联检查器」）。检查器默认宽 340px（`useInspectorResize.ts`，可拖 320–560）。非 Hub 页、未知宽度和脱离壳层的测试环境一律为 `dialog`，使用原有 `el-dialog`；`SideInspector` 找不到 `#hub-inspector-target` 时不渲染。**非 Hub 页明确不接第三栏检查器，也不要通过视口媒体查询绕过该边界。**

**会话条只承载单对象操作目标。** 显隐与字段由 `views/layout/sessionVisibility.ts` 按路由/tab/sub 判断：点位读写、采集诊断等“设备/点位是动作必要输入”的页面可接入 `useObjectSession`；总线扫描只显示总线。设备/点位/日志/历史/质量/抓包等页面的同名字段是**列表筛选条件**，空值表示“全部”，不得共用“默认第一台设备/第一个点位”的会话初始化逻辑，也不得把空筛选改写成默认第一项。批量命令是多目标选择，同样不显示单目标会话条。

**DLT645/CJT188 分开保存通信地址与数据标识。** 设备 `address` 是表计通信地址；点位 `data_id` 是 DI。向导和批量新增会把设备通信地址带入点位 `address`，DI 单独编辑，不得把 DI 填进设备或点位的 `address`。DLT645 DI 固定 8 位 HEX；CJT188-2004/2018 为 4 位 HEX，Vendor7 为 14 位 HEX。已知总线 `variant` 时按方言校验；普通点位表单没有总线上下文时接受 CJT188 的 4/14 位两种合法长度。其它非 Modbus 协议继续使用各自的原始点位地址，不套用表计规则。

**通知与运行异常共用顶栏抽屉。** 铃铛打开“通知”页签，健康主体打开“运行异常”页签；后者复用 `useLayoutClock` 的同一份轮询数据，完整异常清单仍跳转 `/system?tab=logs&sub=attention`。断连重连、备用网关与中止在飞请求仍由健康徽章旁的处置菜单提供；安全风险、License 提醒和开发期请求日志不并入该抽屉。

### 3.6 E2E 冒烟（Playwright）

- 运行：`npm run e2e` 一条命令，webServer 自动编排**空配置 gatewayd**（`scripts/e2e/start-gateway.mjs`：临时目录写配置 + /health/live 轮询 + 退出清理）与 **vite dev server :5199**，测试结束自动回收；
- 范围（DOC-F1 修订，2026-11-23；2026-12-05 更新）：仅 chromium、串行（workers=1）、retries=0；核心 spec 为 `smoke` / `routes-deep` / `write-flows` / `debug-paths` / `hub-tabs`，覆盖只读冒烟（栈健康 / 登录 / 路由巡游 / 登出）+ 写链路（配置保存 / 点位增删 / 点位读写 / 采集调试能力门控）。另有 `inspector-session-acceptance.spec.ts`，用前端接口夹具验证全局会话条、宽窄屏第三栏切换、草稿保留和脏表单关闭，不保存业务数据。暗色持久化与 404/降级路由已由 vitest 覆盖；真实后端 e2e 只保留「真实浏览器 + 真实后端」才能验证的链路。写操作均针对 E2E 隔离网关，不碰真实串口 / MQTT / OTA。精确用例数见 `e2e/*.spec.ts` 现场统计；
- 用例约定：禁止固定 sleep，只用 web-first 断言；定位优先 role / placeholder / 可见文本；浏览器形态下登录页不再触发局域网扫描（`isTauri()` 为 false 时直接跳过 discovery），`e2e/helpers.ts::stubLanDiscovery` 仍拦截 `/health/live` 作为兜底；
- CI：`.github/workflows/ci.yml` 的 `e2e` job（ubuntu）为**强制门禁**——用例失败即阻塞合并；失败报告 / trace 见 Actions artifact `e2e-playwright-report`（`if: always()` 上传，失败时也能取到现场）。

### 3.7 运行形态：桌面端 vs 浏览器直连

`api/runtime/env.ts::isTauri()` 区分两种运行形态，决定登录页字段与网络地址来源：

| 形态 | 登录页 | API / WS 地址来源 |
|---|---|---|
| 桌面端（Tauri，`gateway-desktop/`） | 网关地址输入 + 局域网发现扫描 | 用户填写 / 发现结果写入 `stores/gateway` |
| 浏览器直连（网关 `ui-dist` 自托管） | 只填用户名 / 密码，顶部展示当前直连主机 | 同源：API `baseURL: '/'`，WS `ws(s)://<window.location.host>/ws/...` |

浏览器直连是现场「笔记本网线直连网关」的主用形态；网关侧需开启 `listen_addr`、设置 `password_hash`
并部署 `ui-dist`，详见 [deployment.md §8.3](deployment.md)。

---
