/**
 * 首页资源趋势的本地环形缓冲。
 *
 * 后端只给实时值，趋势线完全靠前端每分钟采样落 localStorage。这类"缓存层"
 * 的典型事故是：脏数据导致整条曲线消失、或无限增长把存储写满。
 * 用例锁住：脏数据逐条过滤、字段缺失归零、最多 120 点、清空与重启后仍可恢复。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { scopedGet, scopedSet } from '@/utils/storage/gatewayStorage'

const KEY = 'gw_metrics_history'

type MetricsModule = typeof import('./metricsHistory')

async function loadModule(): Promise<MetricsModule> {
  vi.resetModules()
  return import('./metricsHistory')
}

function seed(value: unknown) {
  scopedSet(KEY, typeof value === 'string' ? value : JSON.stringify(value))
}

describe('metricsHistory — 启动时加载', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('没有历史时返回空数组', async () => {
    const m = await loadModule()
    expect(m.getMetricsHistory()).toEqual([])
  })

  it('JSON 损坏或不是数组时回退为空，不抛异常', async () => {
    seed('{坏掉的 json')
    let m = await loadModule()
    expect(m.getMetricsHistory()).toEqual([])

    localStorage.clear()
    seed({ ts: 1 })
    m = await loadModule()
    expect(m.getMetricsHistory()).toEqual([])
  })

  it('逐条过滤缺时间戳/非有限时间戳的脏数据，其余字段非法归零', async () => {
    seed([
      { ts: 1, cpu: 10, mem: 20, queue: 3, online: 2 },
      { cpu: 99, mem: 99, queue: 99, online: 99 }, // 缺 ts → 丢弃
      { ts: 'x', cpu: 1 }, // ts 非数值 → 丢弃
      { ts: Number.NaN, cpu: 1 }, // ts 非有限 → 丢弃
      null,
      { ts: 2, cpu: Number.NaN, mem: Infinity, queue: '3', online: undefined },
    ])
    const m = await loadModule()

    expect(m.getMetricsHistory()).toEqual([
      { ts: 1, cpu: 10, mem: 20, queue: 3, online: 2 },
      { ts: 2, cpu: 0, mem: 0, queue: 0, online: 0 },
    ])
  })

  it('超过 120 点时只保留最近 120 条', async () => {
    const raw = Array.from({ length: 125 }, (_, i) => ({ ts: i, cpu: i, mem: 0, queue: 0, online: 0 }))
    seed(raw)
    const m = await loadModule()

    const history = m.getMetricsHistory()
    expect(history).toHaveLength(120)
    expect(history[0]!.ts).toBe(5)
    expect(history[119]!.ts).toBe(124)
  })
})

describe('metricsHistory — 写入与清理', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('追加采样时补当前时间戳并立即落盘', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 })
    const m = await loadModule()

    m.pushMetrics({ cpu: 12, mem: 34, queue: 5, online: 7 })

    expect(m.getMetricsHistory()).toEqual([
      { ts: 1_700_000_000_000, cpu: 12, mem: 34, queue: 5, online: 7 },
    ])
    expect(JSON.parse(scopedGet(KEY)!)).toHaveLength(1)
  })

  it('写入不改动调用方传入的对象（不从外部反向补 ts）', async () => {
    const m = await loadModule()
    const sample = { cpu: 1, mem: 2, queue: 3, online: 4 }

    m.pushMetrics(sample)

    expect(sample).toEqual({ cpu: 1, mem: 2, queue: 3, online: 4 })
    expect('ts' in sample).toBe(false)
  })

  it('环形缓冲封顶 120 点：继续写入时淘汰最旧的一条', async () => {
    const m = await loadModule()
    for (let i = 0; i < 125; i++) {
      m.pushMetrics({ cpu: i, mem: 0, queue: 0, online: i })
    }

    const history = m.getMetricsHistory()
    expect(history).toHaveLength(120)
    expect(history[0]!.online).toBe(5)
    expect(history[119]!.online).toBe(124)
    // 落盘内容同样封顶，避免 localStorage 无限增长
    expect(JSON.parse(scopedGet(KEY)!)).toHaveLength(120)
  })

  it('clear 清空内存与存储', async () => {
    const m = await loadModule()
    m.pushMetrics({ cpu: 1, mem: 1, queue: 1, online: 1 })

    m.clearMetricsHistory()

    expect(m.getMetricsHistory()).toEqual([])
    expect(scopedGet(KEY)).toBe('[]')
  })

  it('写入后重新加载模块仍能恢复（刷新页面不丢趋势）', async () => {
    vi.useFakeTimers({ now: 1_700_000_111_000 })
    const first = await loadModule()
    first.pushMetrics({ cpu: 8, mem: 9, queue: 1, online: 2 })

    const second = await loadModule()
    expect(second.getMetricsHistory()).toEqual([
      { ts: 1_700_000_111_000, cpu: 8, mem: 9, queue: 1, online: 2 },
    ])
  })
})
