import { test, expect, type Page, type Response as PlaywrightResponse } from '@playwright/test'
import { loginViaForm, stubLanDiscovery } from './helpers'

/**
 * 全量 Hub 页签巡游（10 Hub / 72 页签）。
 *
 * tabs 的 name/label 与各 Hub 组件中的 tabs/allTabs 定义一一对应；这里保留一份
 * E2E 清单而非从 DOM 动态发现，才能拦住「页签意外消失」。每组只做只读 GET，
 * 深链进入后检查 URL、面包屑中的当前页签名、实际 tab 内容与未捕获异常。
 * 空配置下的空表格/空态说明属于正常内容，不用接口是否返回业务数据判断渲染成败。
 */

interface PlatformCapability {
  endpoint: string
  field: 'platform_supported' | 'enabled'
}

interface HubTabDefinition {
  name: string
  label: string
  capability?: PlatformCapability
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
    route: '/devices',
    title: '设备管理',
    tabs: [
      { name: 'devices', label: '设备清单' },
      // 空配置无分组卡片；标题与「新建分组」操作区已证明组件正常挂载
      { name: 'device-groups', label: '设备分组', emptyStateMarker: '新建分组' },
      { name: 'batch-command', label: '批量命令' },
      { name: 'health-score', label: '设备健康评分' },
      { name: 'remote-control', label: '远程控制' },
      { name: 'device-templates', label: '设备模板' },
      { name: 'batch-import', label: '批量导入' },
      { name: 'discover-wizard', label: '设备发现' },
    ],
  },
  {
    route: '/points',
    title: '点位管理',
    tabs: [
      { name: 'points', label: '点位清单' },
      { name: 'point-trash', label: '已删除点位' },
      { name: 'formula-points', label: '虚拟点位' },
      { name: 'point-clone', label: '点位克隆' },
      { name: 'find-replace', label: '查找替换' },
      { name: 'addr-calculator', label: '地址换算' },
      { name: 'address-offset', label: '地址偏移' },
    ],
  },
  {
    route: '/acquisition/tester',
    title: '点位读写',
    tabs: [
      { name: 'tester', label: '点位读写' },
      { name: 'batch-read-test', label: '读取性能' },
    ],
  },
  {
    route: '/acquisition/console',
    title: '协议调试台',
    tabs: [
      { name: 'debug-wizard', label: '现场调试向导' },
      { name: 'modbus-map', label: 'Modbus 地址映射' },
      { name: 'register-scan', label: '寄存器扫描' },
      { name: 'slave-scan', label: '从站扫描' },
      { name: 'auto-detect', label: '参数探测' },
      { name: 'packet-capture', label: '报文捕获' },
      { name: 'packet-editor', label: '报文编辑' },
      // 空配置无回放会话；左侧「回放文件列表」面板仍应正常渲染
      { name: 'packet-replay', label: '报文回放', emptyStateMarker: '回放文件列表' },
      { name: 'step-debug', label: '单步调试' },
      { name: 'slave-simulator', label: '从站模拟' },
      { name: 'protocol-convert', label: '协议转换' },
    ],
  },
  {
    route: '/acquisition/comm-tuning',
    title: '采集调优',
    tabs: [
      { name: 'comm-params', label: '通信参数' },
      { name: 'comm-profile', label: '通信画像' },
      { name: 'schedule-optimize', label: '调度优化' },
    ],
  },
  {
    route: '/data',
    title: '数据流水',
    tabs: [
      { name: 'history', label: '历史数据' },
      { name: 'data-compare', label: '区间对比' },
      { name: 'data-compression', label: '数据压缩' },
      { name: 'data-buffering', label: '断连续传' },
      { name: 'data-flow-trace', label: '链路追踪' },
      { name: 'data-quality', label: '质量概览' },
      { name: 'backoff-monitor', label: '采集退避' },
    ],
  },
  {
    route: '/system/config',
    title: '配置管理',
    tabs: [
      { name: 'wizard', label: '部署向导' },
      { name: 'runtime-config', label: '运行参数' },
      { name: 'config-versions', label: '版本历史' },
      { name: 'config-health', label: '配置体检' },
      { name: 'config-io', label: '导入导出' },
      { name: 'fragment-import', label: '片段导入' },
    ],
  },
  {
    route: '/system',
    title: '系统设置',
    tabs: [
      { name: 'overview', label: '网关信息' },
      { name: 'scheduled-tasks', label: '计划任务' },
      { name: 'watchdog', label: '看门狗' },
      { name: 'webhook-tester', label: 'Webhook 测试' },
      { name: 'ota', label: '固件升级' },
      {
        name: 'cellular-status',
        label: '蜂窝网络',
        capability: { endpoint: '/api/cellular/status', field: 'enabled' },
      },
      {
        name: 'gpio-control',
        label: 'GPIO 控制',
        capability: { endpoint: '/api/io/status', field: 'platform_supported' },
      },
      { name: 'logs', label: '实时日志' },
      { name: 'log-archive', label: '日志归档' },
      { name: 'api-keys', label: 'API 密钥' },
      { name: 'certificates', label: '证书签发' },
      { name: 'audit-log', label: '配置审计' },
      { name: 'api-rate-limit', label: '限流规则' },
    ],
  },
  {
    route: '/uplink',
    title: '上行转发',
    tabs: [
      { name: 'forward-config', label: '上行配置' },
      { name: 'north-status', label: '上行状态' },
      { name: 'passthrough-sessions', label: '透传会话' },
      { name: 'uplink-tester', label: '上行测试' },
    ],
  },
  {
    route: '/ops',
    title: '运维监控',
    tabs: [
      // 空配置没有总线卡片；负载页的「刷新」工具栏是其正常短空态锚点
      { name: 'bus-load', label: '总线负载', emptyStateMarker: '刷新' },
      { name: 'task-diagnosis', label: '采集诊断' },
      { name: 'stats-report', label: '采集统计' },
      { name: 'metrics-dashboard', label: '运行指标' },
      { name: 'queue-triage', label: '队列排障' },
      { name: 'gantt-chart', label: '采集甘特图' },
      { name: 'connection-test', label: '连接测试' },
      { name: 'disk-health', label: '磁盘健康' },
      { name: 'gateway-diag', label: '自诊断' },
      { name: 'health-report', label: '健康报告' },
      { name: 'delivery-check', label: '交付验收' },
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
 * GPIO 与蜂窝页签由 SystemHub 按真实能力响应动态隐藏（Windows/未配置时常见）。
 * 不 mock 能力、不静默 skip：明确返回 false 时，验证入口消失并回退「网关信息」，
 * 同时写入测试 annotation 与运行日志；返回 true 时仍执行完整的页签渲染断言。
 */
async function isCapabilityHidden(
  page: Page,
  hub: HubDefinition,
  tab: HubTabDefinition,
  responsePromise?: Promise<PlaywrightResponse>,
): Promise<boolean> {
  const capability = tab.capability
  if (!capability || !responsePromise) return false

  const response = await responsePromise
  expect(response.ok(), `${capability.endpoint} 能力探测请求失败`).toBeTruthy()
  const envelope = (await response.json()) as { code?: number; data?: Record<string, unknown> }
  expect(envelope.code, `${capability.endpoint} 应返回成功信封`).toBe(0)
  const value = envelope.data?.[capability.field]
  expect(typeof value, `${capability.endpoint} 缺少布尔字段 ${capability.field}`).toBe('boolean')
  if (value !== false) return false

  const fallback = hub.tabs[0]
  await assertTabRendered(page, hub, fallback)
  await expect(page.locator('.hub-nav-item').getByText(tab.label, { exact: true })).toHaveCount(0)

  const description = `${hub.route}?tab=${tab.name}：${capability.endpoint} 返回 ${capability.field}=false，页签按设计隐藏并回退「${fallback.label}」`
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
          const capabilityResponse = tab.capability
            ? page.waitForResponse(
                (item) =>
                  new URL(item.url()).pathname === tab.capability?.endpoint && item.request().method() === 'GET',
              )
            : undefined

          await page.goto(`${hub.route}?tab=${tab.name}`)

          if (!(await isCapabilityHidden(page, hub, tab, capabilityResponse))) {
            await assertTabRendered(page, hub, tab)
          }

          expect(pageErrors.splice(0), `${tab.label} 存在未捕获异常`).toEqual([])
        })
      }
    })
  })
}
