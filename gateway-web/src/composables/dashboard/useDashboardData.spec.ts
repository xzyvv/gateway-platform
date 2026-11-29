/**
 * Dashboard 数据层契约。
 *
 * 这里钉住的是「总览页看到什么取决于哪条数据流」：
 * - 状态流（3s）只认 getStatusSnapshot，且必须区分「新数据 / SW 离线旧快照」；
 * - 辅助流（30s）拉版本 / 设备 / 指标，指标只认后端 gateway_* 稳定名；
 * - 健康组件表与异常信号统一来自聚合报告，前端不再各算一套；
 * - 首次加载才显示整页遮罩，后续轮询不得反复遮挡。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

const routerPush = vi.hoisted(() => vi.fn())
const mocks = vi.hoisted(() => ({
  reportRef: null as { value: unknown } | null,
  refreshHealth: vi.fn(),
  sections: null as { value: Array<{ key: string; visible: boolean }> } | null,
  layoutToggle: vi.fn(),
  layoutReset: vi.fn(),
  statusSnapshot: vi.fn(),
  version: vi.fn(),
  metrics: vi.fn(),
  parsePrometheus: vi.fn(),
  listDevices: vi.fn(),
  getConfig: vi.fn(),
  listTemplates: vi.fn(),
  configIssues: vi.fn(),
  pushMetrics: vi.fn(),
  getMetricsHistory: vi.fn(),
  clearMetricsHistory: vi.fn(),
}))

vi.mock('vue-router', () => ({ useRouter: () => ({ push: routerPush }) }))

vi.mock('@/api/system/status', () => ({
  getStatusSnapshot: mocks.statusSnapshot,
  getVersion: mocks.version,
  getMetrics: mocks.metrics,
  parsePrometheusText: mocks.parsePrometheus,
}))
vi.mock('@/api/acquisition/devices', () => ({ listDevices: mocks.listDevices }))
vi.mock('@/api/uplink/config', () => ({ getConfig: mocks.getConfig }))
vi.mock('@/api/acquisition/templates', () => ({ listTemplates: mocks.listTemplates }))
vi.mock('@/composables/config/configHealth', () => ({ loadConfigHealthIssues: mocks.configIssues }))
vi.mock('@/utils/metricsHistory', () => ({
  pushMetrics: mocks.pushMetrics,
  getMetricsHistory: mocks.getMetricsHistory,
  clearMetricsHistory: mocks.clearMetricsHistory,
}))
// 轮询与共享 tick 在单测里不真正起表：用例通过 refresh() 显式驱动数据流
vi.mock('@/composables/core/usePolling', () => ({ usePolling: vi.fn() }))
vi.mock('@/composables/core/useSharedTick', () => ({ useSharedTick: vi.fn() }))

vi.mock('@/composables/system/useHealthReport', async () => {
  const { ref, computed } = await import('vue')
  mocks.reportRef = ref(null)
  return {
    useHealthReport: () => ({
      report: mocks.reportRef,
      overallStatus: computed(() => 'ok'),
      refresh: mocks.refreshHealth,
    }),
  }
})

vi.mock('@/composables/dashboard/useDashboardLayout', async () => {
  const { ref } = await import('vue')
  mocks.sections = ref([
    { key: 'metrics', label: '指标卡片', visible: true, order: 0 },
    { key: 'trend', label: '健康趋势', visible: false, order: 1 },
  ])
  return {
    useDashboardLayout: () => ({
      sections: mocks.sections,
      toggle: mocks.layoutToggle,
      reset: mocks.layoutReset,
    }),
  }
})

import { useDashboardData } from './useDashboardData'
import { useGatewayStore } from '@/stores/gateway'
import type { HealthReport } from '@/api/system/status'
import type { RunStatus } from '@/api/types'

function runStatus(patch: Partial<RunStatus> = {}): RunStatus {
  return {
    online_devices: 8,
    queue_length: 120,
    cpu_usage: 42.36,
    mem_usage: 61.2,
    total_devices: 10,
    total_points: 250,
    bus_count: 3,
    today_alerts: 2,
    collect_today: 12_345,
    point_rows: [],
    ...patch,
  }
}

function healthReport(patch: Partial<HealthReport> = {}): HealthReport {
  return {
    generated_at_ms: 1,
    status: 'ok',
    components: { process: 'ok', mqtt: 'ok', queue: 'ok', ota: 'ok', storage: 'ok' },
    summary: {
      total_devices: 10,
      collecting_devices: 10,
      online_devices: 8,
      bus_count: 3,
      queue_len: 120,
      total_reads: 100,
      success_rate: 99,
      disk_level: 'ok',
      disk_free_pct: 70,
      disk_thresholds: { warn: 25, critical: 15, blocking: 10 },
    },
    buses: [],
    problems: [],
    ...patch,
  }
}

function mountApi() {
  setActivePinia(createPinia())
  return useDashboardData()
}

describe('useDashboardData — 状态流 / 辅助流', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.statusSnapshot.mockResolvedValue({
      status: runStatus(),
      stale: false,
      ageSeconds: null,
    })
    mocks.version.mockResolvedValue({ version: '1.2.3', build_time: '2026-11-29', git_hash: 'abc123' })
    mocks.metrics.mockResolvedValue({
      gateway_collect_total: 100,
      gateway_collect_failures: 5,
      gateway_point_write_total: 10,
      gateway_point_write_error_total: 2,
    })
    mocks.listDevices.mockResolvedValue([{ id: 'd1', name: '电表 1' }])
    mocks.getConfig.mockResolvedValue({ buses: [], devices: [], points: [] })
    mocks.listTemplates.mockResolvedValue([{ name: '三相电表' }])
    mocks.configIssues.mockResolvedValue([])
    mocks.getMetricsHistory.mockReturnValue([])
    if (mocks.reportRef) mocks.reportRef.value = healthReport()
  })

  it('初始值：零汇总、版本占位符、无组件时健康档为 empty', () => {
    if (mocks.reportRef) mocks.reportRef.value = null
    const api = mountApi()

    expect(api.summary).toMatchObject({ onlineDevices: 0, totalDevices: 0, alerts: 0, gatewayOnline: true })
    expect(api.version.version).toBe('-')
    expect(api.loading.value).toBe(false)
    expect(api.healthRows.value).toEqual([])
    expect(api.overallHealthClass.value).toBe('empty')
    expect(api.overallHealthText.value).toBe('暂无组件数据')
    expect(api.lastUpdateText.value).toBe('')
    expect(api.dataStaleText.value).toBe('离线旧数据')
  })

  it('refresh：状态写入汇总，辅助流写入版本/设备/指标', async () => {
    const api = mountApi()
    await api.refresh()

    expect(mocks.statusSnapshot).toHaveBeenCalled()
    expect(mocks.version).toHaveBeenCalled()
    expect(mocks.listDevices).toHaveBeenCalled()
    expect(api.summary).toMatchObject({
      onlineDevices: 8,
      totalDevices: 10,
      totalPoints: 250,
      buses: 3,
      alerts: 2,
      collectToday: 12_345,
      gatewayOnline: true,
    })
    expect(api.status.cpu_usage).toBe(42.36)
    expect(api.version.version).toBe('1.2.3')
    expect(api.deviceList.value).toHaveLength(1)
    // gateway_* 指标 → 读/写成功数派生
    expect(api.metrics.read_total).toBe(100)
    expect(api.metrics.read_error).toBe(5)
    expect(api.metrics.read_success).toBe(95)
    expect(api.metrics.write_total).toBe(10)
    expect(api.metrics.write_error).toBe(2)
    expect(api.metrics.write_success).toBe(8)
    expect(api.readSuccessRate.value).toBe(95)
    expect(api.loading.value).toBe(false)
    expect(api.lastUpdate.value).toBeInstanceOf(Date)
  })

  it('首次加载后才允许静默轮询：第二次 refresh 不再显示整页遮罩', async () => {
    const api = mountApi()
    const first = api.refresh()
    expect(api.loading.value).toBe(true)
    await first
    expect(api.loading.value).toBe(false)

    let release: (v: unknown) => void = () => {}
    mocks.statusSnapshot.mockReturnValue(new Promise((r) => { release = r }))
    const second = api.refresh()
    expect(api.loading.value).toBe(false)
    release({ status: runStatus(), stale: false, ageSeconds: null })
    await second
  })

  it('SW 离线旧快照：标记为陈旧、不刷新最后更新时刻、不写趋势', async () => {
    mocks.statusSnapshot.mockResolvedValue({
      status: runStatus({ online_devices: 0 }),
      stale: true,
      ageSeconds: 125,
    })
    const api = mountApi()
    await api.refresh()

    expect(api.dataStale.value).toBe(true)
    expect(api.dataStaleText.value).toBe('离线旧数据（2 分钟前）')
    expect(api.lastUpdate.value).toBeNull()
    expect(mocks.pushMetrics).not.toHaveBeenCalled()
    expect(api.trendData.value).toEqual([])
    // 但状态本身已写入（入口仍要能显示离线前的数值）
    expect(api.summary.onlineDevices).toBe(0)
  })

  it('新数据写入趋势：按后端时间序列映射出 CPU/内存/队列', async () => {
    const ts = new Date('2026-11-29T14:32:00+08:00').getTime()
    mocks.getMetricsHistory.mockReturnValue([
      { ts, cpu: 10, mem: 20, queue: 3, online: 5 },
    ])
    const api = mountApi()
    await api.refresh()

    expect(mocks.pushMetrics).toHaveBeenCalledWith({ cpu: 42.36, mem: 61.2, queue: 120, online: 8 })
    expect(api.trendData.value).toHaveLength(1)
    expect(api.trendData.value[0]).toMatchObject({ cpu: 10, mem: 20, queue: 3, online: 5 })
    expect(api.trendData.value[0]!.time).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('gateway store 健康探针失败时，网关状态判为离线', async () => {
    const api = mountApi()
    const gateway = useGatewayStore()
    gateway.errors.health = '网络不可达'
    await api.refresh()

    expect(api.summary.gatewayOnline).toBe(false)
    expect(api.loading.value).toBe(false)
  })

  it('状态请求失败时保留原汇总并复位 loading', async () => {
    mocks.statusSnapshot.mockRejectedValue(new Error('offline'))
    const api = mountApi()
    await api.refresh()

    expect(api.summary.onlineDevices).toBe(0)
    expect(api.loading.value).toBe(false)
    expect(api.lastUpdate.value).toBeNull()
  })

  it('辅助流失败不影响状态流：版本/设备保持占位或空', async () => {
    mocks.version.mockRejectedValue(new Error('x'))
    mocks.listDevices.mockRejectedValue(new Error('y'))
    mocks.metrics.mockRejectedValue(new Error('z'))
    const api = mountApi()
    await api.refresh()

    expect(api.version.version).toBe('-')
    expect(api.deviceList.value).toEqual([])
    expect(api.metrics.read_total).toBe(0)
    expect(api.summary.totalDevices).toBe(10)
  })
})

describe('useDashboardData — 健康派生与格式化', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.statusSnapshot.mockResolvedValue({ status: runStatus(), stale: false, ageSeconds: null })
    mocks.version.mockResolvedValue({ version: '-', build_time: '-', git_hash: '-' })
    mocks.metrics.mockResolvedValue({})
    mocks.listDevices.mockResolvedValue([])
    mocks.getConfig.mockResolvedValue({ buses: [], devices: [], points: [] })
    mocks.listTemplates.mockResolvedValue([])
    mocks.configIssues.mockResolvedValue([])
    mocks.getMetricsHistory.mockReturnValue([])
  })

  it('组件表与健康档位统一由聚合报告派生（err > warn > ok）', async () => {
    if (mocks.reportRef) {
      mocks.reportRef.value = healthReport({
        status: 'degraded',
        components: { process: 'ok', mqtt: 'down', queue: 'degraded' },
      })
    }
    const api = mountApi()
    await nextTick()

    expect(api.healthRows.value).toHaveLength(3)
    expect(api.healthSummary.value).toEqual({ ok: 1, err: 1, warn: 1, total: 3 })
    expect(api.overallHealthClass.value).toBe('err')
    expect(api.overallHealthText.value).toBe('1 个组件异常')

    if (mocks.reportRef) {
      mocks.reportRef.value = healthReport({ components: { process: 'ok', queue: 'degraded' } })
    }
    await nextTick()
    expect(api.overallHealthClass.value).toBe('warn')
    expect(api.overallHealthText.value).toBe('部分组件降级或未就绪')

    if (mocks.reportRef) mocks.reportRef.value = healthReport()
    await nextTick()
    expect(api.overallHealthClass.value).toBe('ok')
    expect(api.overallHealthText.value).toBe('系统运行正常')
  })

  it('配置体检结果并入异常信号（不需要额外请求）', async () => {
    mocks.configIssues.mockResolvedValue([
      {
        id: 'dup|addr|重复',
        level: 'warning',
        category: '重复地址',
        target: '设备A',
        description: '地址重复',
        suggestion: '修改地址',
        autoFixable: false,
      },
    ])
    mocks.listTemplates.mockResolvedValue([{ name: '三相电表' }])
    if (mocks.reportRef) mocks.reportRef.value = healthReport()
    const api = mountApi()
    await api.refresh()

    expect(mocks.configIssues).toHaveBeenCalledWith(expect.anything(), new Set(['三相电表']))
    expect(api.healthSignals.value.some((s) => s.id.startsWith('cfg-'))).toBe(true)
  })

  it('环形进度 / 数字缩写 / 百分比宽度等展示函数口径', () => {
    const api = mountApi()

    expect(api.ringBg(80, 100)).toContain('var(--color-success)')
    expect(api.ringBg(50, 100)).toContain('var(--color-warning)')
    expect(api.ringBg(10, 100)).toContain('var(--color-danger)')
    expect(api.ringBg(0, 0)).toContain('var(--color-danger)')

    expect(api.formatNum(150_000_000)).toBe('1.5亿')
    expect(api.formatNum(15_000)).toBe('1.5万')
    expect(api.formatNum(999)).toBe('999')
    expect(api.formatNumber(1234)).toBe('1,234')
    expect(api.formatNumber(Number.NaN)).toBe('0')

    expect(api.fmtPct(null)).toBe('-')
    expect(api.fmtPct('12.345')).toBe('12.3%')
    expect(api.fmtPct('abc')).toBe('-')
    expect(api.pctWidth(null)).toBe('0%')
    expect(api.pctWidth(-5)).toBe('0%')
    expect(api.pctWidth(150)).toBe('100%')
    expect(api.pctWidth('33')).toBe('33%')
  })

  it('CPU / 内存 / 队列告警分档与后端阈值同口径', () => {
    const api = mountApi()

    api.status.cpu_usage = 85
    expect(api.cpuStatusClass.value).toBe('metric-danger')
    api.status.cpu_usage = 65
    expect(api.cpuStatusClass.value).toBe('metric-warning')
    api.status.cpu_usage = 10
    expect(api.cpuStatusClass.value).toBe('')

    api.status.mem_usage = 90
    expect(api.memStatusClass.value).toBe('metric-danger')
    api.status.mem_usage = 75
    expect(api.memStatusClass.value).toBe('metric-warning')
    api.status.mem_usage = 20
    expect(api.memStatusClass.value).toBe('')

    api.status.queue_length = 100_000
    expect(api.queueStatusClass.value).toBe('metric-danger')
    api.status.queue_length = 10_000
    expect(api.queueStatusClass.value).toBe('metric-warning')
    api.status.queue_length = 9_999
    expect(api.queueStatusClass.value).toBe('')
    expect(api.cpuGaugeVal.value).toBe(10)
    expect(api.memGaugeVal.value).toBe(20)
  })

  it('最后更新文案：1 分钟内显示相对时间，超过后显示绝对时刻', () => {
    const api = mountApi()

    api.lastUpdate.value = new Date()
    expect(api.lastUpdateText.value).toBe('刚刚')

    api.lastUpdate.value = new Date(Date.now() - 120_000)
    expect(api.lastUpdateText.value).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('布局可见性与跳转：不可见区块不再渲染，设备跳转带 id', () => {
    const api = mountApi()

    expect(api.isVisible('metrics')).toBe(true)
    expect(api.isVisible('trend')).toBe(false)
    expect(api.isVisible('unknown')).toBe(true)

    api.goDevice({ id: 'd9', name: '设备 9' } as never)
    expect(routerPush).toHaveBeenCalledWith({ path: '/devices', query: { id: 'd9' } })
    expect(api.showLayout.value).toBe(false)
  })

  it('clearTrend 清空曲线并清空本地采样缓存', () => {
    const api = mountApi()
    api.trendData.value = [{ time: '14:00', cpu: 1, mem: 2, queue: 0, online: 1 }]

    api.clearTrend()

    expect(api.trendData.value).toEqual([])
    expect(mocks.clearMetricsHistory).toHaveBeenCalledTimes(1)
  })
})
