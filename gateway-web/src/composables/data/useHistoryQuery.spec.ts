/**
 * 历史查询数据层契约。
 *
 * 这层负责把「多点位并发查询 / 截断提示 / 聚合视图 / 三种导出」收敛到一处。
 * 用例重点钉住容易回归的口径：
 * - 只有最新一轮查询能写状态（旧响应不得覆盖新查询）；
 * - 截断提示取「丢失最多」的点位，而不是最后一个；
 * - 聚合视图的统计按桶内样本数加权，不是「平均的平均」；
 * - 导出失败必须显式提示并保留原始后端响应，不得静默回退成本地缓存。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'

const msg = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }))
const showCopyable = vi.hoisted(() => vi.fn())
const requestMock = vi.hoisted(() => vi.fn())
const triggerDownload = vi.hoisted(() => vi.fn())
const downloadCsvText = vi.hoisted(() => vi.fn())
const chartMock = vi.hoisted(() => ({ setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn() }))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})
vi.mock('@/api', () => ({ request: requestMock }))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showCopyable }),
}))
vi.mock('@/utils/chart/echarts-extra', () => ({
  default: { graphic: { LinearGradient: class { constructor(..._a: unknown[]) { /* 占位 */ } } } },
  initChart: () => ({ setOption: chartMock.setOption, resize: chartMock.resize }),
  disposeChart: chartMock.dispose,
}))
vi.mock('@/utils/csv/exportCsv', async () => {
  const actual = await vi.importActual<typeof import('@/utils/csv/exportCsv')>('@/utils/csv/exportCsv')
  return { ...actual, triggerDownload, downloadCsvText }
})

import { useHistoryQuery } from './useHistoryQuery'
import type { HistoryResponse, HistorySample } from './useHistoryQuery'

type Api = ReturnType<typeof useHistoryQuery>
const mounted: Array<{ unmount: () => void }> = []

function harness(): { api: Api; wrapper: ReturnType<typeof mount> } {
  let api!: Api
  const Comp = defineComponent({
    setup() {
      api = useHistoryQuery()
      return () => h('div', { ref: api.chartRef })
    },
  })
  const wrapper = mount(Comp)
  mounted.push(wrapper)
  return { api, wrapper }
}

function sample(timestamp: number, value: number, quality = 'Good'): HistorySample {
  return { timestamp, value, quality }
}

function response(items: HistorySample[], patch: Partial<HistoryResponse> = {}): HistoryResponse {
  return {
    items,
    total: items.length,
    returned: items.length,
    truncated: false,
    has_more: false,
    granularity: 'raw',
    ...patch,
  }
}

/** request 分流：/api/history 按 point_id 返回，/api/history/export 返回导出 Blob */
function routeRequest(byPoint: Record<string, HistoryResponse | Promise<HistoryResponse>>, blob?: Blob) {
  requestMock.mockImplementation(({ url, params }: { url: string; params?: Record<string, unknown> }) => {
    if (url === '/api/history') return Promise.resolve(byPoint[String(params!.point_id)])
    if (url === '/api/history/export') return Promise.resolve(blob)
    return Promise.reject(new Error(`unexpected url ${url}`))
  })
}

describe('useHistoryQuery — 查询', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    routeRequest({})
  })

  afterEach(() => {
    for (const w of mounted.splice(0)) w.unmount()
  })

  it('缺少点位 ID / 非法时间戳 / 开始不早于结束 / 全是空标识时给出明确提示', async () => {
    const { api } = harness()

    api.query.point_id = ''
    await api.queryHistory()
    expect(msg.warning).toHaveBeenCalledWith('请输入点位 ID')

    api.query.point_id = 'p1'
    api.query.start = 'abc' as unknown as number
    await api.queryHistory()
    expect(msg.warning).toHaveBeenCalledWith('请输入有效的时间戳')

    api.query.start = 2000
    api.query.end = 1000
    await api.queryHistory()
    expect(msg.warning).toHaveBeenCalledWith('开始时间必须早于结束时间')

    api.query.point_id = ' , '
    api.query.start = 1000
    api.query.end = 2000
    await api.queryHistory()
    expect(msg.warning).toHaveBeenCalledWith('请输入有效的点位 ID')
    expect(requestMock).not.toHaveBeenCalled()
  })

  it('多点位并发查询：写入序列、行键、默认选中与最严重截断提示', async () => {
    routeRequest({
      p1: response([sample(1500, 10), sample(1800, 30)]),
      p2: response([sample(1600, 5, 'Bad')], { total: 50, truncated: true, returned: 1 }),
    })
    const { api } = harness()
    api.query.point_id = 'p1, p2'
    api.query.start = 1000
    api.query.end = 2000
    api.query.downsample = 5

    await api.queryHistory()

    expect(requestMock).toHaveBeenCalledTimes(2)
    expect(requestMock).toHaveBeenCalledWith({
      url: '/api/history',
      method: 'GET',
      params: { point_id: 'p1', start: 1000, end: 2000, downsample: 5 },
    })
    expect(api.multiHistory.value.map((m) => m.pointId)).toEqual(['p1', 'p2'])
    expect(api.activePointId.value).toBe('p1')
    expect(api.history.value).toHaveLength(2)
    expect(api.history.value[0]!.rowKey).toBe('p1:1500')
    expect(api.displayHistory.value).toEqual(api.history.value)
    expect(api.truncation.value).toEqual({ pointId: 'p2', total: 50, returned: 1 })
    expect(api.queried.value).toBe(true)
    expect(api.loading.value).toBe(false)
    expect(api.stats.value).toEqual({ min: '10', max: '30', avg: '20' })
    expect(chartMock.setOption).toHaveBeenCalled()
  })

  it('截断提示取丢失最多的点位（按 total 排序，不是最后一个）', async () => {
    routeRequest({
      a: response([sample(1, 1)], { total: 10, truncated: true }),
      b: response([sample(2, 2)], { total: 900, truncated: true }),
      c: response([sample(3, 3)], { total: 100, truncated: true }),
    })
    const { api } = harness()
    api.query.point_id = 'a,b,c'
    api.query.start = 1
    api.query.end = 9

    await api.queryHistory()

    expect(api.truncation.value).toMatchObject({ pointId: 'b', total: 900 })
  })

  it('单点失败不拖垮其它点位：失败点位落空数组、无截断', async () => {
    requestMock.mockImplementation(({ params }: { params: Record<string, unknown> }) => {
      if (params.point_id === 'bad') return Promise.reject(new Error('boom'))
      return Promise.resolve(response([sample(1000, 1)]))
    })
    const { api } = harness()
    api.query.point_id = 'ok,bad'
    api.query.start = 1
    api.query.end = 2000

    await api.queryHistory()

    const bad = api.multiHistory.value.find((m) => m.pointId === 'bad')!
    expect(bad.data).toEqual([])
    expect(api.multiHistory.value.find((m) => m.pointId === 'ok')!.data).toHaveLength(1)
    expect(api.truncation.value).toBeNull()
    expect(api.queried.value).toBe(true)
  })

  it('只接受最新一轮查询：旧响应晚到不得覆盖新结果', async () => {
    let resolveOld: (v: HistoryResponse) => void = () => {}
    let resolveNew: (v: HistoryResponse) => void = () => {}
    requestMock.mockImplementation(({ params }: { params: Record<string, unknown> }) => {
      if (params.point_id === 'old') return new Promise((r) => { resolveOld = r })
      return new Promise((r) => { resolveNew = r })
    })
    const { api } = harness()

    api.query.point_id = 'old'
    api.query.start = 1
    api.query.end = 2
    const first = api.queryHistory()

    api.query.point_id = 'new'
    const second = api.queryHistory()

    resolveNew(response([sample(2, 22)]))
    await second
    resolveOld(response([sample(1, 11)]))
    await first

    expect(api.multiHistory.value).toHaveLength(1)
    expect(api.multiHistory.value[0]!.pointId).toBe('new')
    expect(api.multiHistory.value[0]!.data[0]!.value).toBe(22)
    expect(api.loading.value).toBe(false)
  })

  it('切换活跃点位时只切换当前展示序列', async () => {
    routeRequest({
      p1: response([sample(1000, 1)]),
      p2: response([sample(1000, 2)]),
    })
    const { api } = harness()
    api.query.point_id = 'p1,p2'
    api.query.start = 1
    api.query.end = 2000
    await api.queryHistory()

    api.activePointId.value = 'p2'
    await nextTick()
    expect(api.history.value[0]!.value).toBe(2)
  })

  it('聚合视图：按小时分桶、行键带点位前缀、统计按样本数加权', async () => {
    routeRequest({
      p1: response([
        { timestamp: 3_600_000, value: 10, quality: 'Good' },
        { timestamp: 3_600_500, value: 30, quality: 'Good' },
      ]),
    })
    const { api } = harness()
    api.query.point_id = 'p1'
    api.query.start = 1
    api.query.end = 7_200_000
    await api.queryHistory()

    api.granularity.value = 'hour'
    await nextTick()

    expect(api.displayHistory.value).toHaveLength(1)
    expect(api.displayHistory.value[0]).toMatchObject({
      timestamp: 3_600_000,
      value: 20,
      quality: 'Aggregated',
      rowKey: 'agg_p1_3600000',
    })
    expect(api.stats.value).toEqual({ min: '10', max: '30', avg: '20' })
  })

  it('快捷区间与激活态：60 秒容差内保持选中，超差后取消', () => {
    const { api } = harness()
    api.setQuickRange(3_600_000)
    expect(Number(api.query.end) - Number(api.query.start)).toBe(3_600_000)
    expect(api.activeQuickKey.value).toBe(3_600_000)

    api.query.start = Number(api.query.start) - 30_000
    expect(api.activeQuickKey.value).toBe(3_600_000)

    api.query.end = Number(api.query.end) + 120_000
    expect(api.activeQuickKey.value).toBeNull()
  })

  it('formatTime：毫秒时间戳正常展示，空值回落破折号', () => {
    const { api } = harness()
    expect(api.formatTime(1_700_000_000_000)).not.toBe('-')
    expect(api.formatTime(0)).toBe('-')
    expect(api.formatTime(undefined as unknown as number)).toBe('-')
  })
})

describe('useHistoryQuery — 导出', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    for (const w of mounted.splice(0)) w.unmount()
  })

  it('导出 CSV：成功后触发下载并提示', async () => {
    const blob = new Blob(['时间,点位,值\n14:00,p1,1'], { type: 'text/csv' })
    requestMock.mockResolvedValue(blob)
    const { api } = harness()
    api.query.point_id = 'p1'
    api.query.start = 1
    api.query.end = 2

    await api.exportCsv()

    expect(triggerDownload).toHaveBeenCalledWith(blob, expect.stringMatching(/^p1-\d+\.csv$/))
    expect(msg.success).toHaveBeenCalledWith('已导出')
  })

  it('后端以 JSON 报错返回时：走可复制弹窗并保留原始响应，不下载', async () => {
    const blob = new Blob([JSON.stringify({ error: '权限不足' })], { type: 'application/json' })
    requestMock.mockResolvedValue(blob)
    const { api } = harness()
    api.query.point_id = 'p1'

    await api.exportCsv()

    expect(triggerDownload).not.toHaveBeenCalled()
    expect(showCopyable).toHaveBeenCalledTimes(1)
    const [err, title, detail] = showCopyable.mock.calls[0]!
    expect(err).toBeInstanceOf(Error)
    expect(title).toBe('导出失败')
    expect(detail).toContain('后端响应：{"error":"权限不足"}')
    expect(detail).toContain('点位：p1')
  })

  it('空 Blob 提示没有可导出数据', async () => {
    requestMock.mockResolvedValue(new Blob([], { type: 'text/csv' }))
    const { api } = harness()
    api.query.point_id = 'p1'

    await api.exportCsv()

    expect(msg.warning).toHaveBeenCalledWith('没有可导出的数据')
    expect(triggerDownload).not.toHaveBeenCalled()
  })

  it('请求失败且本地无数据时提示先查询；本地有数据时提示可先导出当前数据', async () => {
    requestMock.mockRejectedValue(new Error('network'))
    const { api } = harness()
    api.query.point_id = 'p1'

    await api.exportCsv()
    expect(msg.warning).toHaveBeenCalledWith('暂无可导出的数据，请先查询')

    vi.clearAllMocks()
    requestMock.mockRejectedValue(new Error('network'))
    api.history.value = [{ timestamp: 1000, value: 1, quality: 'Good' }]
    await api.exportCsv()
    expect(msg.warning).not.toHaveBeenCalled()
    expect(showCopyable).toHaveBeenCalledTimes(1)
    expect(showCopyable.mock.calls[0]![2]).toContain('可先用「导出当前数据」导出已加载的部分')
  })

  it('导出 JSON：复用后端 CSV，转成 JSON 文件并提示行数', async () => {
    const blob = new Blob(['时间,点位,值\n14:00,p1,10\n15:00,p1,20'], { type: 'text/csv' })
    requestMock.mockResolvedValue(blob)
    const { api } = harness()
    api.query.point_id = 'p1'

    await api.exportJson()

    expect(triggerDownload).toHaveBeenCalledTimes(1)
    const [out, filename] = triggerDownload.mock.calls[0]!
    expect(out).toBeInstanceOf(Blob)
    expect(filename).toMatch(/^p1-\d+\.json$/)
    expect(msg.success).toHaveBeenCalledWith('导出成功（2 行）')
  })

  it('导出当前已加载数据：走本地 CSV 拼接', async () => {
    const { api } = harness()
    api.query.point_id = 'p1'
    api.history.value = [sample(1000, 12.5, 'Good'), sample(2000, 8, 'Bad')]

    api.exportClientCsv()

    expect(downloadCsvText).toHaveBeenCalledTimes(1)
    const [csv, filename] = downloadCsvText.mock.calls[0]!
    expect(csv).toContain('"时间","点位","值","质量"')
    expect(csv).toContain('"p1"')
    expect(filename).toMatch(/^history-p1-\d+\.csv$/)
    expect(msg.success).toHaveBeenCalledWith('已导出 2 条数据')
  })

  it('卸载时销毁图表实例，避免长驻内存', async () => {
    const { api, wrapper } = harness()
    routeRequest({ p1: response([sample(1000, 1)]) })
    api.query.point_id = 'p1'
    api.query.start = 1
    api.query.end = 2000
    await api.queryHistory()

    wrapper.unmount()
    mounted.splice(0)
    expect(chartMock.dispose).toHaveBeenCalledTimes(1)
  })
})
