# 前端状态管理边界：Store vs Composable

## 核心原则

| 维度 | Pinia Store | Composable |
|------|-------------|------------|
| **生命周期** | 全局单例，应用存活期间持久 | 跟随调用组件的 setup，组件卸载即销毁 |
| **共享范围** | 跨页面 / 跨组件共享 | 单页面内部 / 组件局部 |
| **典型状态** | 用户认证、网关连接状态、健康快照、全局通知 | 表单草稿、筛选条件、分页、对话框开关 |
| **是否持久化** | 可持久化（localStorage） | 不持久化 |
| **测试** | 独立测试 store 逻辑 | 随组件测试 |

## 判断规则（按顺序检查）

1. **是否需要跨页面共享？** → 是 → Store
   - 例：登录态（auth）、通知队列（notifications）、健康快照（healthReport）
2. **是否需要在多个不相关组件间共享？** → 是 → Store
   - 例：全局通知队列（notifications）、网关连接状态（gateway）
3. **是否仅在单个页面/视图内使用？** → 是 → Composable
   - 例：实时数据页的筛选条件、历史查询页的时间范围、日志页的级别过滤
4. **是否是可复用的 UI 行为（与具体业务无关）？** → 是 → Composable
   - 例：对话框开关（useDialogVisible）、卸载守卫（useUnmountedGuard）

## 现有 Store 清单

`src/stores/` 下共 9 个 store（与 [frontend.md §3.3](frontend.md) 的目录树一致）：

| Store | 职责 | 跨页面共享 |
|-------|------|-----------|
| `auth` | 登录态、token、界面角色 | ✅ |
| `gateway` | 网关连接状态、版本信息、切换目标 | ✅ |
| `healthReport` | `/api/health/report` 聚合快照（含分级计数、综合状态） | ✅ |
| `notifications` | 全局通知队列 | ✅ |
| `requestLog` | 全局请求日志（拦截器写入 + RequestMonitor 面板读取） | ✅ |
| `loginSessions` | 登录会话列表（前端模拟，localStorage 持久化） | ✅ |
| `theme` | 主题偏好（明暗），localStorage 持久化 | ✅ |
| `tier` | license 档位与配额用量 | ✅ |
| `websocket` | WebSocket 连接状态 | ✅ |

> ⚠️ **设备列表与网关配置当前不在 store**：设备列表由 `useDevices` 持有（仅 `DeviceList.vue` 消费），网关配置由 `stores/gateway.ts` 持有地址与版本而非完整配置体。完整配置的读写走 `api/config.ts` + `composables/config/useConfigActions.ts`。归属判定见本文「核心原则」与「判断规则」两节（本文是 Store vs Composable 边界的**唯一真源**）。

## 典型 Composable 分类

**页面级状态**（不跨页）：
- `useRealtime` — 实时数据页筛选
- `useSystem` — 系统页状态
- `useHistoryQuery` — 历史查询条件
- `useLogs` — 日志页过滤

**可复用行为**（无业务状态）：
- `useDialogVisible` — 对话框开关
- `useUnmountedGuard` — 卸载后状态更新守卫
- `usePermission` — 权限检查

**业务封装**（调用 API + 局部状态）：
- `useConfigActions` — 配置增删改（操作 config store）
- `usePoints` / `useDevices` — 点位/设备操作
- `useWebhook` — Webhook 配置

## @singleton 标注（有意单例）

以下 composable 使用模块级 `ref` 创建全局单例，是有意为之的设计决策。
每个都标注了 `// @singleton` 注释和 `// eslint-disable-next-line no-restricted-syntax`，
ESLint 规则会 warn 新增的模块级 ref，防止无意中引入新的全局单例。

| Composable | 模块级 ref | 原因 |
|------------|-----------|------|
| `useFavorites` | `favorites` | 收藏列表跨页面共享（Realtime + 列表页），localStorage 持久化 |
| `useDashboardLayout` | `sections` | 仪表盘布局用户偏好，跨组件共享，localStorage 持久化 |
| `useStepSequences` | 序列与当前选择 | 跨 tab 切换保持，且避免多实例各自挂 watch 重复写盘（同 `useFavorites` 约定） |
| `useWebhook` | `webhookUrl`, `notifyRetryQueue` | Webhook 配置跨页面共享（设置页 + 通知触发），localStorage 持久化；队列仅限本机浏览器通知，非设备端死信 |

> **全局请求日志不在此表**：它已迁为 Pinia store `src/stores/requestLog.ts`（内部用 `shallowRef` + `triggerRef` 管理），没有对应的 `useRequestLog` composable。
>
> **登录会话也不在此表**：原为 `@singleton` 的 `composables/system/useSessions.ts` 已于 **DD-66** 上移为 Pinia store `src/stores/loginSessions.ts`（`useLoginSessionsStore`）。理由：登录会话是**应用级状态**（跨路由 + 登录页 + 系统总览页），按本文「核心原则 / 判断规则」（唯一真源）应归 store；且原先它与 `stores/auth.ts` 互为静态 import，构成最后一组静态循环依赖。

> 后续如需 DevTools 追踪或 SSR 兼容，可逐步迁移到 Pinia store。

### 已评估不做：`usePoints` 不收敛为共享实例

`usePoints()` 有 4 个宿主：`PointList.vue`、`PointCreateInspector.vue`（仅被 `ModbusAddressMap` 使用）、
`DevicePointsFollowup.vue`（仅在 `DeviceList` 内 `v-if`）、`Wizard.vue`。它们分属不同路由，
**任意两个都不会同时挂载**，因此「各页各拉一次设备/点位列表」不是并发重复请求，共享实例省不下并发开销。

而 `usePoints` 内部依赖 `onMounted(query.loadDevices)`、`useUnmountedGuard()`（首个宿主卸载后
`isUnmounted()` 恒真，后续加载会被静默丢弃）、`useRequestGuard()`，以及每页各自的 `selectedDevice` /
表单草稿 / 脏守卫。改成模块级单例必须重写这套生命周期归属，代价是跨页状态泄漏：
刚建的设备在点位页看不到、上一页钉死的选中设备被带过来。结论：保持每宿主一份实例，不做收敛。

## 反模式（避免）

- ❌ 在 composable 中管理应该全局共享的状态（如 token）
- ❌ 在 store 中放仅单页用的临时状态（如表单草稿）
- ❌ composable 之间直接共享 mutable 状态（应通过 store 中转）
- ❌ store 中包含 UI 交互逻辑（应放 composable）

## 新增状态时的决策流程

```
需要持久化或跨页面共享?
  ├─ 是 → Pinia Store（src/stores/）
  └─ 否 → 仅当前页面用?
           ├─ 是 → 页面内 ref / 页面级 composable
           └─ 否 → 通用行为 → 可复用 composable（src/composables/）
```
