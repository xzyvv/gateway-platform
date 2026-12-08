import { test, expect, type Page, type Route } from '@playwright/test'
import { loginViaForm, stubLanDiscovery } from './helpers'

/**
 * 第三栏 + 全局会话条的浏览器验收（不保存任何业务数据）。
 *
 * 所有写接口只在前端被拦截/不触发：这里只打开新建表单、检查布局与关闭行为。
 * 页面数据统一用最小夹具，避免空配置导致按钮不可见或自动选中不确定。
 */

const device = {
  id: 'dev-1', name: '验收设备', bus: 'bus-1', protocol: 'modbus',
  address: '1', slave_id: 1, interval: 5,
}
const point = {
  id: 'p-1', name: '温度', device_id: 'dev-1', bus: 'bus-1', protocol: 'modbus',
  address: '40001', data_type: 'int16', writable: true,
}
const asset = {
  device_id: 'dev-1', asset_no: 'SN-E2E', vendor: '', model: '', location: '',
  owner: '', purchased_at: '', calibrated_at: '', tags: [],
}

/**
 * 内联第三栏的宽度下限：必须等于「默认宽」，不能沿用历史值。
 *
 * 唯一事实源是 `src/composables/layout/useInspectorResize.ts` 的 INSPECTOR_DEFAULT_WIDTH：
 * R4（f250f62）把默认宽由 380 下调到 340，以便在 980px 档给内容区多留 40px；
 * VISUAL_SPEC.md 10.2 与 docs/architecture/frontend.md 3.5 都是 340 口径。
 * 旧断言 360 是默认 380 时代的遗留（R4 只同步了实现/规范，漏改本文件），
 * 与当前设计与常量冲突，故按规范改期望而不是改实现——把默认宽改回 360+ 会让
 * VISUAL_SPEC 里「内容区 = 壳层 − 16 − 340，980 档下限 ≈ 624px」的取舍失效。
 */
const INSPECTOR_INLINE_WIDTH = 340

async function json(route: Route, body: unknown): Promise<void> {
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
}

async function installMocks(page: Page): Promise<void> {
  await page.route('**/api/devices', (route) => json(route, [device]))
  await page.route('**/api/devices/dev-1/points', (route) => json(route, [point]))
  await page.route('**/api/points*', (route) => json(route, [point]))
  await page.route('**/api/protocols', (route) => json(route, [{
    name: 'modbus', capabilities: { supports_write: true, supports_scan_slaves: true },
  }]))
  await page.route('**/api/buses*', (route) => json(route, [{ port_name: 'bus-1', protocol: 'modbus' }]))
  await page.route('**/api/device-templates*', (route) => json(route, []))
  await page.route('**/api/virtual-points*', (route) => json(route, []))
  await page.route('**/api/devices/dev-1/asset*', (route) => json(route, asset))
  await page.route('**/api/protocol-tools/**', (route) => json(route, []))
  await page.route('**/api/config*', (route) => json(route, {
    buses: [{ port_name: 'bus-1', protocol: 'modbus', timeout_ms: 1000, retry_count: 0 }],
    devices: [device], points: [point],
  }))
}

interface LayoutMetrics {
  viewport: number
  docOverflow: number
  inspectors: number
  dialogs: number
  inspectorWidth: number
  inspectorBodyOverflow: boolean
  overflowers: Array<{ tag: string; cls: string; width: number; scrollWidth: number }>
  sessionVisible: boolean
}

async function metrics(page: Page): Promise<LayoutMetrics> {
  return page.evaluate(() => {
    const inspector = document.querySelector('.side-inspector') as HTMLElement | null
    const body = inspector?.querySelector('.side-inspector-body') as HTMLElement | null
    const overflowers = body
      ? [...body.querySelectorAll<HTMLElement>('*')]
        .filter((el) => el.getBoundingClientRect().right > body.getBoundingClientRect().right + 2)
        .slice(0, 8)
        .map((el) => ({
          tag: el.tagName,
          cls: String(el.className).slice(0, 90),
          width: Math.round(el.getBoundingClientRect().width),
          scrollWidth: el.scrollWidth,
        }))
      : []
    return {
      viewport: window.innerWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      inspectors: document.querySelectorAll('.side-inspector').length,
      dialogs: document.querySelectorAll('.el-dialog').length,
      inspectorWidth: inspector ? Math.round(inspector.getBoundingClientRect().width) : 0,
      inspectorBodyOverflow: body ? body.scrollWidth > body.clientWidth + 2 : false,
      overflowers,
      sessionVisible: Boolean(document.querySelector('.global-session')),
    }
  })
}

async function openNewFormula(page: Page): Promise<void> {
  await page.goto('/points?tab=formula-points')
  await page.getByRole('button', { name: /新建虚拟点位|新增虚拟点位/ }).first().click()
  await expect(page.getByText(/新建虚拟点位/).last()).toBeVisible()
}

async function openNewTemplate(page: Page): Promise<void> {
  await page.goto('/devices?tab=device-templates')
  await page.getByRole('button', { name: /新建设备模板|新建模板/ }).first().click()
  await expect(page.getByText('新建设备模板').last()).toBeVisible()
  await page.getByRole('button', { name: /新增点位/ }).click()
}

test.beforeEach(async ({ page }) => {
  await stubLanDiscovery(page)
  await installMocks(page)
  await loginViaForm(page)
})

test('全局会话条：点位页签显示设备/点位，扫描页只显示总线且无页面级重复选择器', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.goto('/acquisition/console?tab=tester')
  await expect(page.locator('.global-session')).toBeVisible()
  await expect(page.locator('.global-session [aria-label="当前会话设备"]').first()).toBeVisible()
  await expect(page.locator('.global-session [aria-label="当前会话点位"]').first()).toBeVisible()

  const testerMetrics = await metrics(page)
  expect(testerMetrics.docOverflow).toBeLessThanOrEqual(2)

  await page.goto('/acquisition/console?tab=register-scan')
  await expect(page.locator('.global-session [aria-label="当前会话总线"]').first()).toBeVisible()
  await expect(page.locator('.global-session [aria-label="当前会话设备"]')).toHaveCount(0)
  const scanMetrics = await metrics(page)
  expect(scanMetrics.docOverflow).toBeLessThanOrEqual(2)
})

test('虚拟点位与设备模板：宽屏第三栏无横向溢出，窄屏回退弹窗', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await openNewFormula(page)
  // 第三栏有 180ms 展开动画；等宽度稳定后再量，避免把中间帧误判成布局缺陷。
  await expect.poll(async () => (await metrics(page)).inspectorWidth).toBeGreaterThanOrEqual(INSPECTOR_INLINE_WIDTH)
  let m = await metrics(page)
  expect(m.inspectors).toBe(1)
  expect(m.dialogs).toBe(0)
  expect(m.inspectorBodyOverflow, JSON.stringify(m.overflowers)).toBe(false)
  expect(m.docOverflow).toBeLessThanOrEqual(2)

  // 先改一个字段制造未保存状态，验证宽窄切换后草稿仍在。
  await page.getByPlaceholder('请输入虚拟点位名称').fill('E2E草稿')
  await page.setViewportSize({ width: 900, height: 900 })
  // 视口变化后 useInspectorMode 应回退 el-dialog；保留草稿但切换承载外壳。
  await expect(page.locator('.el-dialog').last()).toBeVisible()
  await expect(page.getByPlaceholder('请输入虚拟点位名称')).toHaveValue('E2E草稿')
  m = await metrics(page)
  expect(m.inspectors).toBe(0)

  await page.setViewportSize({ width: 1600, height: 900 })
  await expect(page.locator('.side-inspector')).toBeVisible()
  await expect(page.getByPlaceholder('请输入虚拟点位名称')).toHaveValue('E2E草稿')

  // 关闭有未保存修改的检查器：先确认，放弃后才真正关闭。
  await page.locator('.side-inspector').getByRole('button', { name: '关闭检查器' }).click()
  await expect(page.getByText('当前修改尚未保存，关闭后将丢失。')).toBeVisible()
  await page.getByRole('button', { name: '继续编辑' }).click()
  await expect(page.locator('.side-inspector')).toBeVisible()
  await page.locator('.side-inspector').getByRole('button', { name: '关闭检查器' }).click()
  await page.getByRole('button', { name: '放弃修改并关闭' }).click()
  await expect(page.locator('.side-inspector')).toHaveCount(0)

  await openNewTemplate(page)
  await expect.poll(async () => (await metrics(page)).inspectors).toBe(1)
  await expect.poll(async () => (await metrics(page)).inspectorWidth).toBeGreaterThanOrEqual(INSPECTOR_INLINE_WIDTH)
  m = await metrics(page)
  expect(m.dialogs).toBe(0)
  expect(m.inspectorBodyOverflow, JSON.stringify(m.overflowers)).toBe(false)
  expect(m.docOverflow).toBeLessThanOrEqual(2)

  await page.setViewportSize({ width: 1280, height: 800 })
  await expect.poll(async () => (await metrics(page)).viewport).toBe(1280)
  m = await metrics(page)
  expect(m.inspectorBodyOverflow, JSON.stringify(m.overflowers)).toBe(false)
  expect(m.docOverflow).toBeLessThanOrEqual(2)
})

test('设备资产：从设备行打开第三栏；关闭后消失', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.goto('/devices?tab=devices')
  const row = page.locator('.el-table__row').filter({ hasText: '验收设备' }).first()
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: '更多' }).click()
  await page.getByRole('menuitem', { name: '资产信息' }).click()
  await expect(page.locator('.side-inspector')).toBeVisible()
  await expect.poll(async () => (await metrics(page)).inspectorWidth).toBeGreaterThanOrEqual(INSPECTOR_INLINE_WIDTH)
  await expect(page.getByPlaceholder('请输入资产编号')).toHaveValue('SN-E2E')
  const m = await metrics(page)
  expect(m.inspectorBodyOverflow).toBe(false)
  await page.locator('.side-inspector').getByRole('button', { name: '取消' }).click()
  // 资产表单没有脏检查，取消应立即关闭；若出现确认框则说明误把只读操作当成脏表单。
  await expect(page.locator('.side-inspector')).toHaveCount(0)
})
