import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { HealthReport } from '@/api/system/status'
import type { GatewayDiagView } from '@/api/diagnostics/view'

const mocks = vi.hoisted(() => ({
  getDiag: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
}))

const healthState = vi.hoisted(() => ({
  report: null as import('@/api/system/status').HealthReport | null,
  loading: false,
  overall: { label: '正常', type: 'success', value: 'ok' },
  counts: { critical: 0, warning: 0, info: 0 },
}))

// 只截断诊断 API；健康报告 composable 用可控快照驱动加载、空态与问题分级分支。
vi.mock('@/api/diagnostics/view', () => ({ getGatewayDiagView: mocks.getDiag }))
vi.mock('@/composables/system/useHealthReport', async () => {
  const { ref } = await vi.importActual<typeof import('vue')>('vue')
  return {
    useHealthReport: () => ({
      report: ref(healthState.report),
      loading: ref(healthState.loading),
      refresh: mocks.refresh,
      overallStatus: ref(healthState.overall),
      problemCounts: ref(healthState.counts),
    }),
  }
})
vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.push }) }))

import GatewayDiag from './health/GatewayDiag.vue'
import DataTable from '@/components/DataTable.vue'
import HealthStatus from '@/views/overview/HealthStatus.vue'
import { getGatewayDiagView } from '@/api/diagnostics/view'

function makeDiag(patch: Partial<GatewayDiagView> = {}): GatewayDiagView {
  return {
    cpuTemp: 68,
    cpuUsage: 42.5,
    memUsage: 61,
    diskUsage: 73,
    hostUptime: '12 天 3 小时',
    processUptime: '2 天 4 小时',
    netInterfaces: [
      { name: 'eth0', ip: '192.168.1.10', status: 'up', rx: 1024, tx: 2048 },
      { name: 'eth1', ip: '—', status: 'down', rx: 0, tx: 0 },
    ],
    serialPorts: [
      { name: 'ttyS0', desc: 'RS485-1', status: 'ok' },
      { name: 'ttyS1', desc: 'RS485-2', status: 'error' },
    ],
    loadAvg: 1.25,
    processes: 128,
    ...patch,
  }
}

function makeReport(patch: Partial<HealthReport> = {}): HealthReport {
  return {
    generated_at_ms: Date.UTC(2026, 11, 2, 8, 0, 0),
    status: 'critical',
    components: { process: 'ok', mqtt: 'down', queue: 'backpressure' },
    summary: {
      total_devices: 8,
      collecting_devices: 7,
      online_devices: 6,
      bus_count: 2,
      queue_len: 20,
      total_reads: 100,
      success_rate: 95,
      disk_level: 'ok',
      disk_free_pct: 50,
      disk_thresholds: { warn: 25, critical: 15, blocking: 10 },
    },
    buses: [],
    problems: [
      { level: 'warning', code: 'QUEUE_BACKPRESSURE', message: '上行队列出现积压', hint: '检查 Broker 连接与网络' },
      { level: 'critical', code: 'MQTT_DISCONNECTED', message: 'MQTT 客户端不可用', hint: '检查 Broker 地址与认证配置' },
    ],
    ...patch,
  }
}

async function settle() {
  await flushPromises()
  await nextTick()
}

const wrappers: VueWrapper[] = []

function mountPage(options: { errorHandler?: (error: unknown) => void } = {}) {
  const wrapper = mount(GatewayDiag, {
    global: options.errorHandler ? { config: { errorHandler: options.errorHandler } } : undefined,
  })
  wrappers.push(wrapper)
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getGatewayDiagView).mockResolvedValue(makeDiag())
  mocks.refresh.mockResolvedValue(undefined)
  healthState.report = makeReport()
  healthState.loading = false
  healthState.overall = { label: '严重', type: 'danger', value: 'critical' }
  healthState.counts = { critical: 1, warning: 1, info: 0 }
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('GatewayDiag 网关自诊断', () => {
  it('加载后展示真实资源指标、系统信息及网络/串口诊断状态与问题详情', async () => {
    // 现场风险：指标或接口明细错绑会让运维误判高温、断网、串口故障；问题提示也必须给出可执行处置。
    const wrapper = mountPage()
    await settle()

    expect(getGatewayDiagView).toHaveBeenCalledTimes(1)
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    const values = wrapper.findAll('.mcard .v')
    expect(values.map((item) => item.text())).toEqual(['68℃', '42.5%', '61%', '73%'])
    expect(values[0]!.classes()).toContain('warn')
    expect(wrapper.text()).toContain('2 天 4 小时')
    expect(wrapper.text()).toContain('12 天 3 小时')
    expect(wrapper.text()).toContain('2 条总线 · 6/8 台设备在线')

    const tables = wrapper.findAllComponents(DataTable)
    expect(tables).toHaveLength(3)
    expect((tables[1]!.props() as unknown as { data: GatewayDiagView['netInterfaces'] }).data).toEqual(makeDiag().netInterfaces)
    expect((tables[2]!.props() as unknown as { data: GatewayDiagView['serialPorts'] }).data).toEqual(makeDiag().serialPorts)
    for (const text of ['eth0', '192.168.1.10', 'up', 'down', 'ttyS0', 'RS485-2', 'ok', 'error']) {
      expect(wrapper.text()).toContain(text)
    }
    expect(wrapper.text()).toContain('MQTT 客户端')
    expect(wrapper.text()).toContain('不可用')
    expect(wrapper.text()).toContain('队列积压')
    expect(wrapper.text()).toContain('MQTT_DISCONNECTED')
    expect(wrapper.text()).toContain('检查 Broker 地址与认证配置')
    expect(wrapper.text()).toContain('严重 1')
    expect(wrapper.text()).toContain('警告 1')
  })

  it('空接口与不可采集指标显示明确空态和占位符，不用 0 冒充真实值', async () => {
    // 现场风险：Windows 等平台不支持温度/负载采集，显示 0℃ 或 0% 会把“未知”伪装成健康数据。
    vi.mocked(getGatewayDiagView).mockResolvedValue(makeDiag({
      cpuTemp: null,
      cpuUsage: null,
      memUsage: null,
      diskUsage: null,
      loadAvg: null,
      processes: null,
      netInterfaces: [],
      serialPorts: [],
    }))
    healthState.report = makeReport({ components: {}, problems: [] })
    healthState.counts = { critical: 0, warning: 0, info: 0 }

    const wrapper = mountPage()
    await settle()

    const values = wrapper.findAll('.mcard .v')
    expect(values.map((item) => item.text())).toEqual(['—', '—', '—', '—'])
    expect(values[0]!.classes()).not.toContain('warn')
    expect(wrapper.text()).toContain('暂无接口')
    expect(wrapper.text()).toContain('暂无串口')
    expect(wrapper.text()).toContain('暂无组件状态数据')
    expect(wrapper.text()).toContain('未发现需要处置的问题')
    expect(wrapper.text()).not.toContain('NaN')
    expect(wrapper.text()).not.toContain('undefined')
  })

  it('健康报告与诊断请求未返回时保留加载语义，响应到达后再填充指标', async () => {
    // 现场风险：首屏慢请求若提前落入空态，用户会把“正在读取”误当成网关没有接口或没有健康数据。
    let resolveDiag!: (value: GatewayDiagView) => void
    vi.mocked(getGatewayDiagView).mockReturnValue(new Promise<GatewayDiagView>((resolve) => {
      resolveDiag = resolve
    }))
    healthState.report = null
    healthState.loading = true
    healthState.overall = { label: '读取中', type: 'info', value: 'unknown' }
    healthState.counts = { critical: 0, warning: 0, info: 0 }

    const wrapper = mountPage()
    await nextTick()
    expect(wrapper.findComponent(HealthStatus).props('loading')).toBe(true)
    expect(wrapper.text()).toContain('读取中')
    expect(wrapper.findAll('.mcard .v').map((item) => item.text())).toEqual(['—', '—', '—', '—'])

    resolveDiag(makeDiag({ cpuTemp: 55, cpuUsage: 20 }))
    await settle()
    expect(wrapper.findAll('.mcard .v').map((item) => item.text())).toEqual(['55℃', '20%', '61%', '73%'])
    expect(wrapper.findComponent(HealthStatus).props('loading')).toBe(true)
  })

  it('诊断接口失败显示页内原因与重试，重试成功后恢复真实指标', async () => {
    // 现场风险：失败若只剩 toast，整页「—」会让运维误以为平台不支持采集，也不知道该重试。
    vi.mocked(getGatewayDiagView)
      .mockRejectedValueOnce(new Error('diagnostics offline'))
      .mockResolvedValueOnce(makeDiag({ cpuTemp: 55 }))

    const wrapper = mountPage()
    await settle()

    expect(wrapper.text()).toContain('自诊断数据读取失败')
    expect(wrapper.text()).toContain('diagnostics offline')
    expect(wrapper.findAll('.mcard .v').map((item) => item.text())).toEqual(['—', '—', '—', '—'])
    expect(wrapper.text()).not.toContain('0℃')

    const retry = wrapper.findAll('button').find((b) => b.text().includes('重试'))
    expect(retry, '必须提供页内重试入口').toBeTruthy()
    await retry!.trigger('click')
    await settle()

    expect(getGatewayDiagView).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).not.toContain('自诊断数据读取失败')
    expect(wrapper.findAll('.mcard .v').map((item) => item.text())).toEqual(['55℃', '42.5%', '61%', '73%'])
  })
})
