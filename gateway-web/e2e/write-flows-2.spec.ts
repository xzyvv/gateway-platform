import { test, expect, type Page, type Route } from '@playwright/test'
import { loginViaForm, stubLanDiscovery } from './helpers'

async function fulfillJson(route: Route, body: unknown, status = 200): Promise<void> {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
}

function trackConsoleErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })
  return errors
}

test.beforeEach(async ({ page }) => {
  await stubLanDiscovery(page)
})

test('上行连接参数抽屉：修改 Topic 后 POST 完整配置并提示成功', async ({ page }) => {
  const config = {
    buses: [],
    devices: [],
    points: [],
    mqtt: {
      enabled: true,
      broker: 'tcp://localhost:1883',
      topic: 'factory/old-topic',
      publish_interval: 5,
      qos: 1,
      keep_alive: 30,
      ack_timeout_secs: 10,
      username: '',
      password: '',
      compression: null,
      compression_threshold: null,
      resume_rate_limit: null,
      payload_template: null,
      tls: null,
      reconnect_backoff: { seconds: [2, 4, 8, 16, 32, 60], jitter_ratio: 0.4 },
      report_mode: 'stream',
    },
  }
  const captured: {
    method?: string
    body?: { buses?: unknown[]; mqtt?: { topic?: string } }
  } = {}

  await page.route('**/api/config', async (route) => {
    if (route.request().method() === 'GET') return fulfillJson(route, config)
    if (route.request().method() === 'POST') {
      captured.method = 'POST'
      captured.body = route.request().postDataJSON() as typeof captured.body
      return fulfillJson(route, { status: 'ok', applied: ['mqtt'], restart_required: [] })
    }
    await fulfillJson(route, { message: 'method not allowed' }, 405)
  })
  // 真实端点由 src/api/uplink/uplink.ts 确认为 /api/north/status。
  await page.route('**/api/north/status', (route) => fulfillJson(route, {
    healthy: true,
    channels: [{ name: 'MQTT', type: 'mqtt', enabled: true, connected: true, extra: {} }],
    aggregated: {
      mqtt: 1,
      http: 0,
      mqtt_connected: 1,
      http_connected: 0,
      pending_messages: 0,
      total_messages_sent: 0,
    },
    servers: [],
  }))
  await page.route('**/api/uplink/config', (route) => fulfillJson(route, {
    enabled: false,
    template: '{"value":${value}}',
    encoding: 'json',
    max_bytes: 4096,
  }))
  await page.route('**/api/uplink/vars', (route) => fulfillJson(route, []))

  await loginViaForm(page)
  const consoleErrors = trackConsoleErrors(page)
  await page.goto('/uplink?tab=forward-config')

  const mqttRow = page.locator('.el-table__row').filter({ hasText: 'MQTT 转发' }).first()
  await expect(mqttRow).toBeVisible()
  await mqttRow.getByRole('button', { name: '参数', exact: true }).click()

  const drawer = page.getByRole('dialog', { name: 'MQTT 连接参数' })
  await expect(drawer).toBeVisible()
  const newTopic = 'factory/line-1/e2e'
  await drawer.getByPlaceholder('gateway/data').fill(newTopic)
  await drawer.getByRole('button', { name: '保存并应用' }).click()

  await expect(page.getByText('MQTT 参数已保存', { exact: true })).toBeVisible()
  expect(captured.method).toBe('POST')
  expect(captured.body?.mqtt?.topic).toBe(newTopic)
  expect(captured.body).toHaveProperty('buses')
  expect(consoleErrors).toEqual([])
})

test('配置版本回滚：确认后写回并刷新列表，取消不发写请求', async ({ page }) => {
  const versions = [
    { id: 3, created_at: 1_760_000_300, message: '当前版本', size: 300, is_current: true },
    { id: 2, created_at: 1_760_000_200, message: '待回滚版本', size: 200, is_current: false },
    { id: 1, created_at: 1_760_000_100, message: '初始版本', size: 100, is_current: false },
  ]
  let versionRequests = 0
  const rollbackRequests: string[] = []

  await page.route('**/api/config/versions', async (route) => {
    versionRequests += 1
    await fulfillJson(route, { versions })
  })
  await page.route('**/api/config/versions/*/rollback', async (route) => {
    if (route.request().method() !== 'POST') {
      return fulfillJson(route, { message: 'method not allowed' }, 405)
    }
    rollbackRequests.push(new URL(route.request().url()).pathname)
    await fulfillJson(route, { status: 'ok', applied: ['mqtt'], restart_required: [] })
  })

  await loginViaForm(page)
  const consoleErrors = trackConsoleErrors(page)
  await page.goto('/system/config?tab=config-versions')

  await expect(page.locator('.version-card')).toHaveCount(3)
  expect(versionRequests).toBe(1)
  const target = page.locator('.version-card').filter({ hasText: 'v2' })
  await target.getByRole('button', { name: '回滚到此版本' }).click()

  const confirm = page.getByRole('dialog', { name: '回滚确认' })
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: '确定', exact: true }).click()

  await expect(page.getByText('已回滚到 v2', { exact: true })).toBeVisible()
  expect(rollbackRequests).toEqual(['/api/config/versions/2/rollback'])
  await expect.poll(() => versionRequests).toBe(2)

  await target.getByRole('button', { name: '回滚到此版本' }).click()
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  await expect(confirm).toBeHidden()
  expect(rollbackRequests).toHaveLength(1)
  expect(versionRequests).toBe(2)
  expect(consoleErrors).toEqual([])
})
