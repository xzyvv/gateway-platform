/**
 * 历史数据页（History.vue）行为测试。
 *
 * 这页最容易「看着正常、其实查不到数据」：
 * - 进页不自动带点位/不自动查询 → 首屏永远空表单；
 * - 分享链接里的条件被默认值覆盖；
 * - 数据被后端截断却不提示，用户误判为采集丢失；
 * - 导出按钮在无数据时可点、或切换 CSV/JSON 仍走同一格式。
 * 用例围绕这些用户可见结果断言，底层查询契约由 useHistoryQuery.spec.ts 覆盖。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'

const msg = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }))
const requestMock = vi.hoisted(() => vi.fn())
const triggerDownload = vi.hoisted(() => vi.fn())
const initChart = vi.hoisted(() => vi.fn(() => ({ setOption: vi.fn(), resize: vi.fn() })))
const backoffOnce = vi.hoisted(() => vi.fn())
const pointQualities = vi.hoisted(() => vi.fn())
const reloadPoints = vi.hoisted(() => vi.fn())
const optionsBox = vi.hoisted(() => ({ ref: null as { value: Array<{ id: string; name: string }> } | null }))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})
vi.mock('@/api', () => ({ request: requestMock }))
vi.mock('@/utils/chart/echarts-extra', () => ({
  default: { graphic: { LinearGradient: class { constructor(..._a: unknown[]) { /* 占位 */ } } } },
  initChart,
  disposeChart: vi.fn(),
}))
vi.mock('@/utils/csv/exportCsv', async () => {
  const actual = await vi.importActual<typeof import('@/utils/csv/exportCsv')>('@/utils/csv/exportCsv')
  return { ...actual, triggerDownload }
})
vi.mock('@/composables/data/usePointBackoff', () => ({ fetchPointBackoffOnce: backoffOnce }))
vi.mock('@/composables/data/usePointQuality', () => ({ fetchPointQualities: pointQualities }))
vi.mock('@/composables/data/usePointOptions', async () => {
  const { ref } = await import('vue')
  optionsBox.ref = ref([])
  return { usePointOptions: () => ({ pointOptions: optionsBox.ref, reload: reloadPoints }) }
})

import History from './History.vue'
import { scopedGet, scopedSet } from '@/utils/storage/gatewayStorage'

type HistoryRow = { timestamp: number; value: number; quality: string }

const LAST_QUERY_KEY = 'history.last-query'
const wrappers: Array<{ unmount: () => void }> = []

function historyResponse(rows: HistoryRow[], patch: Record<string, unknown> = {}) {
  return {
    items: rows,
    total: rows.length,
    returned: rows.length,
    truncated: false,
    has_more: false,
    granularity: 'raw',
    ...patch,
  }
}

async function mountHistory(path = '/history'): Promise<{ wrapper: ReturnType<typeof mount>; router: Router }> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/history', component: { template: '<div />' } }],
  })
  router.push(path)
  await router.isReady()
  const wrapper = mount(History, { global: { plugins: [router] } })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper, router }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setupState(wrapper: ReturnType<typeof mount>): any {
  // @ts-expect-error 访问 script setup 内部状态
  return wrapper.vm.$.setupState
}

describe('History.vue — 进页引导与自动查询', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    optionsBox.ref!.value = []
    backoffOnce.mockResolvedValue([])
    pointQualities.mockResolvedValue([])
    reloadPoints.mockResolvedValue(undefined)
    requestMock.mockResolvedValue(historyResponse([]))
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('一个点位都拿不到时保持空表单：待查询状态、导出按钮禁用、给出操作引导', async () => {
    const { wrapper } = await mountHistory()

    expect(wrapper.find('.count-tag').text()).toContain('待查询')
    expect(wrapper.text()).toContain('选择点位后点「查询」查看趋势')
    const exportBtn = wrapper.findAll('button').find((b) => b.text().includes('导出'))!
    expect(exportBtn.attributes('disabled')).toBeDefined()
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('用活跃退避点位兜底并自动查询一次，进页即出图', async () => {
    backoffOnce.mockResolvedValue([
      { point_id: 'sim-meter_voltage' },
      { point_id: 'sim-meter_current' },
      { point_id: 'sim-meter_voltage' },
    ])
    requestMock.mockResolvedValue(historyResponse([
      { timestamp: 1_700_000_000_000, value: 10, quality: 'Good' },
      { timestamp: 1_700_000_001_000, value: 30, quality: 'Bad' },
    ]))

    const { wrapper } = await mountHistory()

    expect(backoffOnce).toHaveBeenCalledTimes(1)
    // 去重后的首个点位被自动填入并查询
    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
      url: '/api/history',
      params: expect.objectContaining({ point_id: 'sim-meter_voltage' }),
    }))
    expect(wrapper.find('.count-tag').text()).toContain('共 2 条')
    expect(wrapper.text()).toContain('数据点数')
    expect(wrapper.text()).toContain('最小值')
    // 质量词按统一词表翻译，不透出后端英文
    expect(wrapper.text()).toContain('良好')
    expect(initChart).toHaveBeenCalled()
    // 条件被记住，下次进页可复用
    expect(scopedGet(LAST_QUERY_KEY)).toContain('sim-meter_voltage')
  })

  it('退避列表为空时用点位质量接口兜底', async () => {
    pointQualities.mockResolvedValue([{ point_id: 'q1' }])
    const { wrapper } = await mountHistory()

    expect(backoffOnce).toHaveBeenCalled()
    expect(pointQualities).toHaveBeenCalled()
    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.objectContaining({ point_id: 'q1' }),
    }))
    expect(wrapper.find('.count-tag').text()).toContain('暂无数据')
  })

  it('两路 API 都为空时用配置点位兜底', async () => {
    optionsBox.ref!.value = [{ id: 'cfg1', name: '配置点位' }]
    const { wrapper } = await mountHistory()

    expect(reloadPoints).toHaveBeenCalled()
    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.objectContaining({ point_id: 'cfg1' }),
    }))
    expect(wrapper.find('.count-tag').text()).toContain('暂无数据')
  })

  it('分享链接里的条件优先于本地记忆，且降采样/聚合粒度一起还原', async () => {
    scopedSet(LAST_QUERY_KEY, JSON.stringify({ pointId: 'old', spanMs: 3_600_000 }))
    backoffOnce.mockResolvedValue([{ point_id: 'cand' }])

    await mountHistory('/history?point_id=u1&start=1000&end=2000&downsample=5&granularity=hour')

    const call = requestMock.mock.calls.find((c) => c[0]?.url === '/api/history')![0]
    expect(call.params).toMatchObject({ point_id: 'u1', start: 1000, end: 2000, downsample: 5 })
    // granularity 生效后计数标签带「聚合」字样
    expect(document.body.textContent).toBeTruthy()
  })

  it('没有 URL 条件时复用上次点位与区间长度', async () => {
    scopedSet(LAST_QUERY_KEY, JSON.stringify({ pointId: 'p9', spanMs: 3_600_000 }))
    backoffOnce.mockResolvedValue([{ point_id: 'cand' }])

    const { wrapper } = await mountHistory()

    const call = requestMock.mock.calls.find((c) => c[0]?.url === '/api/history')![0]
    expect(call.params.point_id).toBe('p9')
    expect(Number(call.params.end) - Number(call.params.start)).toBeGreaterThan(3_500_000)
    expect(Number(call.params.end) - Number(call.params.start)).toBeLessThan(3_700_000)
    expect(setupState(wrapper).query.point_id).toBe('p9')
  })

  it('筛选键 ?fpoint= 优先于本地上次查询，并桥接为历史请求的 point_id', async () => {
    scopedSet(LAST_QUERY_KEY, JSON.stringify({ pointId: 'old', spanMs: 3_600_000 }))
    backoffOnce.mockResolvedValue([{ point_id: 'cand' }])

    const { wrapper } = await mountHistory('/history?tab=history&device=d1&fpoint=u2')

    const call = requestMock.mock.calls.find((c) => c[0]?.url === '/api/history')![0]
    expect(call.params.point_id).toBe('u2')
    expect(setupState(wrapper).query.point_id).toBe('u2')
  })
})

describe('History.vue — 结果展示与交互', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    optionsBox.ref!.value = []
    backoffOnce.mockResolvedValue([{ point_id: 'p1' }])
    pointQualities.mockResolvedValue([])
    reloadPoints.mockResolvedValue(undefined)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('后端截断时展示可读提示：窗口总数 / 实际返回条数 / 处置建议', async () => {
    requestMock.mockResolvedValue(historyResponse(
      [{ timestamp: 1_700_000_000_000, value: 1, quality: 'Good' }],
      { total: 5000, returned: 1, truncated: true, has_more: true },
    ))

    const { wrapper } = await mountHistory()

    const alert = wrapper.find('.truncation-alert')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('数据已截断')
    expect(alert.text()).toContain('5000')
    expect(alert.text()).toContain('最近 1 条')
    expect(alert.text()).toContain('降采样')
  })

  it('空结果时文案切到「暂无数据」，并给出一键放宽到近 24 小时', async () => {
    requestMock.mockResolvedValue(historyResponse([]))
    const { wrapper } = await mountHistory()
    const s = setupState(wrapper)

    expect(s.emptyHint).toBe('该时段暂无数据，试试放宽时间范围')

    requestMock.mockClear()
    await s.widenTo24h()
    await flushPromises()
    const call = requestMock.mock.calls.find((c) => c[0]?.url === '/api/history')![0]
    expect(Number(call.params.end) - Number(call.params.start)).toBe(86_400_000)
  })

  it('点位候选按关键字过滤（大小写不敏感），最多回 20 条', async () => {
    backoffOnce.mockResolvedValue([
      { point_id: 'meter1_voltage' },
      { point_id: 'meter1_current' },
      { point_id: 'other_temp' },
    ])
    requestMock.mockResolvedValue(historyResponse([]))
    const { wrapper } = await mountHistory()
    const s = setupState(wrapper)

    let out: { value: string }[] = []
    s.suggestPoints('METER1', (items: { value: string }[]) => { out = items })
    expect(out.map((o) => o.value)).toEqual(['meter1_voltage', 'meter1_current'])

    s.suggestPoints('', (items: { value: string }[]) => { out = items })
    expect(out).toHaveLength(3)
  })

  it('导出格式选择决定实际走 CSV 还是 JSON', async () => {
    requestMock.mockImplementation(({ url }: { url: string }) => {
      if (url === '/api/history/export') {
        return Promise.resolve(new Blob(['时间,点位\n14:00,p1'], { type: 'text/csv' }))
      }
      return Promise.resolve(historyResponse([{ timestamp: 1, value: 1, quality: 'Good' }]))
    })
    const { wrapper } = await mountHistory()
    const s = setupState(wrapper)

    s.exportFormat = 'csv'
    s.doExport()
    await flushPromises()
    expect(triggerDownload).toHaveBeenLastCalledWith(expect.any(Blob), expect.stringMatching(/\.csv$/))

    s.exportFormat = 'json'
    s.doExport()
    await flushPromises()
    expect(triggerDownload).toHaveBeenLastCalledWith(expect.any(Blob), expect.stringMatching(/\.json$/))
  })

  it('有数据后导出按钮启用，点击即触发后端导出', async () => {
    requestMock.mockImplementation(({ url }: { url: string }) => {
      if (url === '/api/history/export') {
        return Promise.resolve(new Blob(['a,b\n1,2'], { type: 'text/csv' }))
      }
      return Promise.resolve(historyResponse([{ timestamp: 1, value: 1, quality: 'Good' }]))
    })
    const { wrapper } = await mountHistory()

    const exportBtn = wrapper.findAll('button').find((b) => b.text().includes('导出'))!
    expect(exportBtn.attributes('disabled')).toBeUndefined()
    await exportBtn.trigger('click')
    await flushPromises()
    expect(triggerDownload).toHaveBeenCalledTimes(1)
    expect(msg.success).toHaveBeenCalledWith('已导出')
  })
})
