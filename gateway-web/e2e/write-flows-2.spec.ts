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

test('通道转发不再直写配置：行内「去配置」深链到运行参数 › MQTT，本页不发 POST', async ({ page }) => {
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
  }))
  await page.route('**/api/uplink/vars', (route) => fulfillJson(route, []))

  await loginViaForm(page)
  const consoleErrors = trackConsoleErrors(page)
  await page.goto('/uplink?tab=forward-config')

  const mqttRow = page.locator('.el-table__row').filter({ hasText: 'MQTT 转发' }).first()
  await expect(mqttRow).toBeVisible()
  // N1：参数抽屉与「启用」开关已下线，这一页不再整份直写 /api/config
  await expect(page.getByRole('button', { name: '参数', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '保存并应用', exact: true })).toHaveCount(0)
  expect(consoleErrors).toEqual([])

  await mqttRow.getByRole('button', { name: '去配置', exact: true }).click()
  await expect(page).toHaveURL(/\/system\/config\?tab=runtime-config&sub=mqtt/)
  expect(captured.method).toBeUndefined()
})
