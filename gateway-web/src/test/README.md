# 测试约定

> 路径：`src/test/setup.ts`（全局初始化）
> 规模（DOC-F1：不写死精确数字，避免随补测再次过时）：单测 `.spec.ts` **300+ 个**、与源码 co-locate；`e2e/` 下另有若干 Playwright 用例（见文末）。
> 需要精确数字时现场实测：
> ```bash
> find src -name '*.spec.ts' | wc -l          # 单测文件数
> npm run test -- --reporter=dot 2>&1 | tail  # 单测用例通过数
> grep -rhcE '^\s*(test|it)(\.|\()' e2e/*.ts | awk '{s+=$1} END{print s}'  # e2e 用例数
> ```

## 测试分布

| 类别 | 代表文件 | 说明 |
|------|----------|------|
| composables | useDevices / useGatewayDiscovery / usePoints / useLayoutClock / useGatewaySwitcher | 单元测试 |
| stores | websocket 等 | store 逻辑 |
| utils | deviceCopy / exportCsv / importPoints / prometheus / secureStorage | 工具函数 |
| router | routes / routerError | 重定向目标存在性与路由级错误兜底 |
| components | PageErrorBoundary | 通用组件 |
| views | Overview / DeviceList / PointList / RuntimeConfig / DataFlowTrace / SlaveSimulator / Sidebar / Topbar / LoadFailedRoute / connection 表单组等 | 页面级与子组件 |
| mock | mocks | mock 数据形状冒烟 |

## 测试约定

### 1. 位置：co-locate

`.spec.ts` 文件与被测源文件同目录，禁止放在 `__tests__/` 子目录。

```ts
src/views/devices/
├── DeviceList.vue
└── DeviceList.spec.ts    ← 同目录
```

### 2. 显式导入 vitest API

即使 `globals: true`，项目所有 spec 文件**显式 import** 测试 API：

```ts
import { describe, it, expect, beforeEach, vi } from 'vitest'
```

不要依赖全局注入，便于类型检查。

### 3. 全局组件注册

`setup.ts` 中把常用展示组件注册到 `@vue/test-utils` 的 `config.global.components`：

- EmptyState
- SectionHeader

测试组件时不用 import 这些组件。

### 4. Mock 子组件

重型子组件（如 echarts）通过 `vi.mock` 跳过：

```ts
vi.mock('./TrendChart.vue', () => ({ default: { name: 'TrendChart', render: () => null } }))
```

### 5. 异步等待

用 `@vue/test-utils` 的 `flushPromises` + `nextTick` 等待组件更新：

```ts
async function settle() {
  await flushPromises()
  await nextTick()
}
```

## 添加新 spec 文件模板

```ts
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import TargetComp from './TargetComp.vue'

describe('TargetComp.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders title and template/preview sections', async () => {
    const wrapper = mount(TargetComp, { props: { /* ... */ } })
    await flushPromises()
    expect(wrapper.text()).toContain('预期文字')
  })
})
```

## 覆盖率目标

`vitest.config.ts` 按一级目录设**防回落地板**（补测试只许上调、不许下调）：

- 顶层兜底：lines 68% / functions 60% / branches 59% / statements 65%
- 业务重点目录更高，如 views（lines 64% / functions 57% / branches 57%）、utils（lines 84%）、composables（lines 65%）
- 2026-11-29 已按当日实测（71.35 / 63.94 / 62.06 / 68.38）整体上调，口径为「实测下取整 − 3pp」
- 具体数值以 `vitest.config.ts` 的 `coverage.thresholds` 为准

新增模块若涉及业务逻辑必须配套 spec，否则低于所在目录阈值会被 CI 拦截。

## E2E（Playwright）

浏览器级用例独立放在 `e2e/`，不参与 vitest 与覆盖率统计：`npm run e2e` 一条命令自动编排空配置 gatewayd 与 vite dev server。当前 5 个 spec 文件：`smoke` / `routes-deep` / `write-flows` / `debug-paths` / `hub-tabs`，其中 `hub-tabs` 对 10 个 Hub 的 72 个页签做全量深链巡游（GPIO、蜂窝按平台能力验证隐藏与回退）。用例约定与 CI 门禁状态见 [`docs/architecture/frontend.md`](../../../docs/architecture/frontend.md) 3.5 节。

## 已知排除

`vitest.config.ts` 中已 exclude：

- `src/api/generated/**`（自动生成的类型 stub）
- `src/**/*.css` / `*.vue` 的样式块
- `src/**/*.d.ts`
- `src/test/setup.ts`（自身）
- `*.config.ts` / `*.config.js`（构建配置）