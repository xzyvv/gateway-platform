import { describe, it, expect } from 'vitest'
import {
  computeBaselineStats,
  alignBaselineSeries,
  resolvePresetRange,
  formatNum,
} from './historyCompareMath'
import type { HistorySample } from '@/composables/data/useHistoryQuery'

function row(value: number, extra: Partial<HistorySample> = {}): HistorySample {
  return { timestamp: 0, value, ...extra } as HistorySample
}

describe('computeBaselineStats', () => {
  it('降采样桶按 sample_count 加权，而不是简单平均', () => {
    // 10×1 + 30×3 → 加权 25，简单平均则是 20
    const stats = computeBaselineStats([
      row(10, { sample_count: 1 }),
      row(30, { sample_count: 3 }),
    ])
    expect(stats.avg).toBe('25')
    expect(stats.count).toBe(4)
  })

  it('极值优先取后端 min_value/max_value（桶内真实极值可能≠桶均值）', () => {
    const stats = computeBaselineStats([
      row(20, { min_value: 5, max_value: 40, sample_count: 2 }),
    ])
    expect(stats.min).toBe('5')
    expect(stats.max).toBe('40')
  })

  it('无 sample_count 时按 1 计；空数据返回占位', () => {
    expect(computeBaselineStats([row(7)]).count).toBe(1)
    expect(computeBaselineStats([])).toEqual({ min: '-', max: '-', avg: '-', count: 0 })
  })

  it('非有限值被跳过，不污染均值', () => {
    const stats = computeBaselineStats([row(NaN), row(12)])
    expect(stats.avg).toBe('12')
  })
})

describe('alignBaselineSeries', () => {
  it('等长区间只做起点平移', () => {
    const out = alignBaselineSeries(
      [{ timestamp: 1000, value: 1 } as HistorySample],
      1000, 5000, 4000, 4000,
    )
    expect(out).toEqual([[5000, 1]])
  })

  it('不等长区间按比例拉伸，形状可比', () => {
    // 当前区间 2000ms，对照区间 1000ms → ratio=2
    const out = alignBaselineSeries(
      [{ timestamp: 1500, value: 2 } as HistorySample],
      1000, 5000, 2000, 1000,
    )
    expect(out).toEqual([[5000 + 500 * 2, 2]])
  })

  it('baseSpan ≤ 0 时退化为不平移比例（ratio=1），不产生 NaN', () => {
    const out = alignBaselineSeries(
      [{ timestamp: 1200, value: 3 } as HistorySample],
      1000, 5000, 2000, 0,
    )
    expect(out).toEqual([[5200, 3]])
    expect(Number.isFinite(out[0]![0])).toBe(true)
  })
})

describe('resolvePresetRange', () => {
  const start = 1_700_000_000_000
  const cur = { start, end: start + 3_600_000 } // 1 小时

  it('前一周期 = 紧邻的等长上一段', () => {
    expect(resolvePresetRange('prev', cur.start, cur.end)).toEqual({
      start: cur.start - 3_600_000,
      end: cur.start,
    })
  })

  it('昨日/上周同期 = 整段平移，长度不变', () => {
    const y = resolvePresetRange('yesterday', cur.start, cur.end)
    expect(y.end - y.start).toBe(cur.end - cur.start)
    expect(cur.start - y.start).toBe(86_400_000)
    const w = resolvePresetRange('lastweek', cur.start, cur.end)
    expect(cur.start - w.start).toBe(604_800_000)
  })

  it('当前区间长度非法时，前一周期退化为 1 小时', () => {
    const r = resolvePresetRange('prev', 5000, 5000)
    expect(r).toEqual({ start: 5000 - 3_600_000, end: 5000 })
  })
})

describe('formatNum', () => {
  it('整数不带小数、非整数两位、null 占位', () => {
    expect(formatNum(25)).toBe('25')
    expect(formatNum(25.126)).toBe('25.13')
    expect(formatNum(null)).toBe('-')
  })
})
