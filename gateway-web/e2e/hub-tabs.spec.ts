import { test, expect, type Page, type Response as PlaywrightResponse } from '@playwright/test'
import { loginViaForm, stubLanDiscovery } from './helpers'

/**
 * 全量 Hub 页签巡游（9 Hub / 31 页签）。
 *
 * tabs 的 name/label 与各 Hub 组件中的 tabs/allTabs 定义一一对应；这里保留一份
 * E2E 清单而非从 DOM 动态发现，才能拦住「页签意外消失」。每组只做只读 GET，
 * 深链进入后检查 URL、面包屑中的当前页签名、实际 tab 内容与未捕获异常。
 * 空配置下的空表格/空态说明属于正常内容，不用接口是否返回业务数据判断渲染成败。
 *
 * 「点位读写」已不套 HubShell（一级页面 + 页内分段），单独用下方用例守护。
 */

interface PlatformCapability {
  endpoint: string
  field: 'platform_supported' | 'enabled'
}

interface HubTabDefinition {
  name: string
  label: string
  /** 多能力页签：任一能力为 true 即显示（如「平台外设」= 蜂窝 或 GPIO） */
  capabilities?: PlatformCapability[]
  /** 空配置下合法短空态的组件专属锚点；不能用通用阈值放宽代替这个明确约定 */
  emptyStateMarker?: string
}

interface HubDefinition {
  route: string
  title: string
  tabs: HubTabDefinition[]
}

const HUBS: HubDefinition[] = [
  {
    route: '/overview',
    title: '概览',
    tabs: [
      { name: 'overview', label: '运行总览' },
      { name: 'realtime', label: '实时数据' },
    ],
  },
  {
    route: '/devices',
    title: '设备管理',
    tabs: [
      { name: 'devices', label: '设备清单' },
      // 接入工作台已归位到设备 Hub：配置管理不再有第二套向导壳
      { name: 'quick-setup', label: '快速接入' },
      { name: 'device-templates', label: '设备模板' },
      { name: 'batch-import', label: '批量接入' },
    ],
  },
  {
    route: '/points',
    title: '点位管理',
    tabs: [
      { name: 'points', label: '点位清单' },
      { name: 'formula-points', label: '虚拟点位' },
    ],
  },
  {
    route: '/acquisition/console',
    title: '采集调试',
    tabs: [
      { name: 'tester', label: '点位读写' },
      { name: 'debug-wizard', label: '现场调试向导' },
      { name: 'register-scan', label: '寄存器扫描' },
      { name: 'slave-scan', label: '从站探测' },
      // 报文捕获 / 报文编辑 / 单步调试已合并为「报文调试」页签的页内三段
      { name: 'packet', label: '报文调试' },
    ],
  },
  {
    route: '/data',
    title: '数据流水',
    tabs: [
      { name: 'history', label: '历史数据' },
      { name: 'data-compression', label: '数据压缩' },
      { name: 'data-quality', label: '质量概览' },
    ],
  },
  {
    route: '/system/config',
    title: '配置管理',
    tabs: [
      { name: 'runtime-config', label: '运行参数' },
      { name: 'config-versions', label: '版本历史' },
      { name: 'config-io', label: '导入导出' },
    ],
  },
  {
    route: '/system',
    title: '系统设置',
    tabs: [
      { name: 'overview', label: '网关信息' },
      { name: 'scheduled-tasks', label: '自动化' },
      { name: 'ota', label: '固件升级' },
      { name: 'logs', label: '日志与审计' },
      { name: 'api-keys', label: '安全凭据' },
      {
        name: 'peripherals',
        label: '平台外设',
        capabilities: [
          { endpoint: '/api/cellular/status', field: 'enabled' },
          { endpoint: '/api/io/status', field: 'platform_supported' },
        ],
      },
    ],
  },
  {
    route: '/uplink',
    title: '上行转发',
    tabs: [
      { name: 'forward-config', label: '上行配置' },
      { name: 'north-status', label: '上行状态' },
    ],
  },
  {
    route: '/ops',
    title: '运维监控',
    tabs: [
      // 空配置没有总线卡片；负载页的「刷新」工具栏是其正常短空态锚点
      { name: 'bus-load', label: '运行观测', emptyStateMarker: '刷新' },
      { name: 'task-diagnosis', label: '采集诊断' },
      { name: 'connection-test', label: '连接测试' },
      { name: 'gateway-diag', label: '健康诊断' },
    ],
  },
]

function expectedTabUrl(route: string, tab: string): RegExp {
  return new RegExp(`${route.replace(/\//g, '\\/')}\\?tab=${tab}$`)
}

/** 检查实际 tab 内容，而不只看 Hub 外壳；加载占位的短文本不会误判为渲染成功。 */
async function assertTabRendered(page: Page, hub: HubDefinition, tab: HubTabDefinition): Promise<void> {
  await expect(page).toHaveURL(expectedTabUrl(hub.route, tab.name))
  await expect(
    page.locator('.header-breadcrumb .el-breadcrumb__item').last().locator('.el-breadcrumb__inner'),
  ).toHaveText(tab.label)

  const mainContent = page.locator('.main-content')
  await expect(mainContent).toBeVisible()
  await expect(page.locator('.page-error-boundary')).toHaveCount(0)
  await expect
    .poll(async () => (await mainContent.innerText()).trim().length, {
      message: `${hub.route}?tab=${tab.name} 主内容区无实质文本（疑似白屏）`,
    })
    .toBeGreaterThan(20)

  const content = page.locator('.hub-content')
  await expect(content).toBeVisible()
  if (tab.emptyStateMarker) {
    await expect(content.getByText(tab.emptyStateMarker, { exact: true }).first()).toBeVisible()
  } else {
    await expect
      .poll(async () => (await content.innerText()).trim().length, {
        message: `${hub.route}?tab=${tab.name} 页签内容无实质文本（疑似白屏）`,
      })
      .toBeGreaterThan(20)
  }
}

function trackPageErrors(page: Page): string[] {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  return pageErrors
}

/**
 * GPIO / 蜂窝能力由 SystemHub 按真实能力响应动态隐藏（Windows/未配置时常见）。
 * 「平台外设」是合并页签：任一能力为 true 即显示，两者都不支持时才隐藏。
 * 不 mock 能力、不静默 skip：明确返回 false 时，验证入口消失并回退「网关信息」，
 * 同时写入测试 annotation 与运行日志；返回 true 时仍执行完整的页签渲染断言。
 */
async function isCapabilityHidden(
  page: Page,
  hub: HubDefinition,
  tab: HubTabDefinition,
  responses: Promise<PlaywrightResponse>[],
): Promise<boolean> {
  const capabilities = tab.capabilities ?? []
  if (!capabilities.length || responses.length !== capabilities.length) return false

  const settled = await Promise.all(
    capabilities.map(async (capability, i) => {
      const response = await responses[i]!
      expect(response.ok(), `${capability.endpoint} 能力探测请求失败`).toBeTruthy()
      const envelope = (await response.json()) as { code?: number; data?: Record<string, unknown> }
      expect(envelope.code, `${capability.endpoint} 应返回成功信封`).toBe(0)
      const value = envelope.data?.[capability.field]
      expect(typeof value, `${capability.endpoint} 缺少布尔字段 ${capability.field}`).toBe('boolean')
      return { capability, value: value as boolean }
    }),
  )

  // 任一能力可用即显示合并页签
  if (settled.some((s) => s.value !== false)) return false

  const fallback = hub.tabs[0]
  await assertTabRendered(page, hub, fallback)
  await expect(page.locator('.hub-nav-item').getByText(tab.label, { exact: true })).toHaveCount(0)

  const description = `${hub.route}?tab=${tab.name}：${settled
    .map((s) => `${s.capability.endpoint} 返回 ${s.capability.field}=false`)
    .join('，')}，页签按设计隐藏并回退「${fallback.label}」`
  test.info().annotations.push({ type: '平台能力隐藏', description })
  console.log(`[平台能力隐藏] ${description}`)
  return true
}

test.beforeEach(async ({ page }) => {
  await stubLanDiscovery(page)
})

for (const hub of HUBS) {
  test.describe(`${hub.title}（${hub.tabs.length} 页签）`, () => {
    test(`${hub.route} 全页签深链巡游`, async ({ page }) => {
      await loginViaForm(page)
      const pageErrors = trackPageErrors(page)

      for (const tab of hub.tabs) {
        await test.step(`${tab.label}（${tab.name}）`, async () => {
          const capabilityResponses = (tab.capabilities ?? []).map((capability) =>
            page.waitForResponse(
              (item) =>
                new URL(item.url()).pathname === capability.endpoint && item.request().method() === 'GET',
            ),
          )

          await page.goto(`${hub.route}?tab=${tab.name}`)

          if (!(await isCapabilityHidden(page, hub, tab, capabilityResponses))) {
            await assertTabRendered(page, hub, tab)
          }

          expect(pageErrors.splice(0), `${tab.label} 存在未捕获异常`).toEqual([])
        })
      }
    })
  })
}

test.describe('P1 合并入口与旧深链兼容', () => {
  test('设备分组与队列排障均在宿主页抽屉中恢复', async ({ page }) => {
    await loginViaForm(page)
    const pageErrors = trackPageErrors(page)

    await page.goto('/devices?tab=device-groups')
    await expect(page).toHaveURL(/\/devices\?tab=devices&tool=device-groups$/)
    await expect(page.locator('.device-groups-drawer')).toBeVisible()
    await expect(page.locator('.device-groups-drawer').getByText('设备分组', { exact: true }).first()).toBeVisible()
    await expect(page.locator('.hub-nav-item')).toHaveCount(4)
    await page.keyboard.press('Escape')
    await expect(page.locator('.device-groups-drawer')).toBeHidden()
    await expect(page).toHaveURL(/\/devices\?tab=devices$/)

    await page.goto('/ops?tab=queue-triage')
    await expect(page).toHaveURL(/\/uplink\?tab=north-status&tool=queue-triage$/)
    await expect(page.locator('.queue-triage-drawer')).toBeVisible()
    await expect(page.locator('.queue-triage-drawer').getByText('队列排障', { exact: true }).first()).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.queue-triage-drawer')).toBeHidden()
    await expect(page).toHaveURL(/\/uplink\?tab=north-status$/)

    await page.goto('/ops?tab=task-diagnosis')
    await expect(page.locator('.hub-nav').getByText('队列排障', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '运行观测与明细' }).click()
    await expect(page.locator('.hub-nav-item')).toHaveCount(4)
    // 配置管理只剩三个配置页签：部署向导抽屉与 quick-setup 页签都已下线
    await page.goto('/system/config?tab=runtime-config')
    await expect(page.locator('.hub-nav-item')).toHaveCount(3)
    await expect(page.getByRole('button', { name: '重新运行部署向导' })).toHaveCount(0)

    expect(pageErrors).toEqual([])
  })

  test('首次接入保留显著入口，总线/设备/点位齐备后收起提示卡', async ({ page }) => {
    await loginViaForm(page)

    await page.goto('/system/config?tab=runtime-config')
    await expect(page.getByRole('button', { name: '打开首次接入向导' })).toBeVisible()
    // 唯一入口：跳设备域的接入工作台，admin 与 operator 走同一页面
    await page.getByRole('button', { name: '打开首次接入向导' }).click()
    await expect(page).toHaveURL(/\/devices\?tab=quick-setup$/)

    await page.route('**/api/system/status', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      body.data = { ...body.data, bus_count: 1, total_devices: 2, total_points: 3 }
      await route.fulfill({ response, json: body })
    })
    await page.goto('/system/config?tab=runtime-config')
    await expect(page.getByText('开始接入：按总线 → 设备 → 点位完成配置')).toHaveCount(0)
  })
})

/**
 * 概览纳入 Hub 壳（C2）：运行总览 / 实时数据由独立路由页变为页签，
 * 旧地址与旧页签名深链必须仍落到实时数据页签，且不丢收藏筛选参数。
 */
test.describe('概览 Hub（旧独立页并入页签）', () => {
  test('旧 /overview/realtime 与旧页签名深链都落到实时数据页签', async ({ page }) => {
    await loginViaForm(page)
    const pageErrors = trackPageErrors(page)

    await page.goto('/overview/realtime')
    await expect(page).toHaveURL(/\/overview\?tab=realtime$/)
    await expect(page.locator('.hub-nav-item')).toHaveCount(2)

    // 旧地址带的页面筛选参数不能被重定向吞掉（参数顺序由重定向实现决定，这里按值断言）
    await page.goto('/overview/realtime?fav=1')
    await expect
      .poll(() => page.evaluate(() => {
        const url = new URL(window.location.href)
        return { path: url.pathname, tab: url.searchParams.get('tab'), fav: url.searchParams.get('fav') }
      }))
      .toEqual({ path: '/overview', tab: 'realtime', fav: '1' })

    // 旧独立页名被当作 tab 值写入时，由 aliases 落到实时数据，而不是静默回退运行总览
    await page.goto('/overview?tab=realtime-monitor')
    await expect(page).toHaveURL(/\/overview\?tab=realtime&sub=realtime-monitor$/)
    await expect(page.locator('.hub-nav-item.active')).toHaveText('实时数据')

    expect(pageErrors).toEqual([])
  })
})

/**
 * 点位读写已并入采集调试台：作为 Hub 页签，批量命令仍是页内分段。
 * 旧一级路径保留重定向，避免书签、诊断报告与外部链接失效。
 */
test.describe('点位读写（采集调试台页签 + 页内分段）', () => {
  test('旧 /acquisition/tester 深链改道到统一调试台，且不丢批量命令分段', async ({ page }) => {
    await loginViaForm(page)
    const pageErrors = trackPageErrors(page)

    await page.goto('/acquisition/tester')
    await expect(page).toHaveURL(/\/acquisition\/console\?tab=tester$/)
    await expect(page.locator('.hub-nav')).toBeVisible()
    await expect(page.locator('.subtab-bar')).toBeVisible()
    await expect(page.locator('.subtab-bar').getByText('点位读写', { exact: true })).toBeVisible()

    // 页内分段：切到「批量命令」，分段名写入 ?sub=
    await page.locator('.subtab-bar').getByText('批量命令', { exact: true }).click()
    await expect(page).toHaveURL(/\/acquisition\/console\?tab=tester&sub=batch-command$/)

    // 旧页签名 ?tab=batch-command 改道为「宿主页签 + 分段」
    await page.goto('/acquisition/tester?tab=batch-command')
    await expect(page).toHaveURL(/\/acquisition\/console\?tab=tester&sub=batch-command$/)
    await expect(page.locator('.subtab-bar').getByText('批量命令', { exact: true })).toBeVisible()

    // 旧地址 /devices/batch-command 的重定向仍然可用
    await page.goto('/devices/batch-command')
    await expect(page).toHaveURL(/\/acquisition\/console\?tab=tester&sub=batch-command$/)

    expect(pageErrors).toEqual([])
  })
})
