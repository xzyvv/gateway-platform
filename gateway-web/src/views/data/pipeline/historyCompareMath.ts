/**
 * 历史区间对比的纯计算：与组件/图表解耦，便于单测。
 * 三段逻辑容易算错且此前零覆盖：降采样桶的加权统计、不等长区间的等比映射、对照区间预设。
 */
import type { HistorySample } from '@/composables/data/useHistoryQuery'

export function formatNum(v: number | null): string {
  if (v === null) return '-'
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}

export interface BaselineStats {
  min: string
  max: string
  avg: string
  count: number
}

/** 加权统计：降采样桶按 sample_count 加权，桶内极值优先用后端 min/max_value */
export function computeBaselineStats(samples: HistorySample[]): BaselineStats {
  let weight = 0
  let weightedSum = 0
  let min = Infinity
  let max = -Infinity
  for (const s of samples) {
    if (!Number.isFinite(s.value)) continue
    const w = s.sample_count && s.sample_count > 0 ? s.sample_count : 1
    weight += w
    weightedSum += s.value * w
    if (typeof s.min_value === 'number' && s.min_value < min) min = s.min_value
    if (typeof s.max_value === 'number' && s.max_value > max) max = s.max_value
    if (s.value < min) min = s.value
    if (s.value > max) max = s.value
  }
  if (weight === 0) return { min: '-', max: '-', avg: '-', count: 0 }
  return { min: formatNum(min), max: formatNum(max), avg: formatNum(weightedSum / weight), count: weight }
}

/**
 * 对照区间映射到当前区间的时间轴：起点对齐，长度不等时等比拉伸，
 * 保证两条曲线可比较形状而非绝对时刻。
 */
export function alignBaselineSeries(
  rows: HistorySample[],
  baseStart: number,
  currentStart: number,
  currentSpan: number,
  baseSpan: number,
): [number, number][] {
  const ratio = baseSpan > 0 ? currentSpan / baseSpan : 1
  return rows.map((d) => [currentStart + (d.timestamp - baseStart) * ratio, d.value])
}

export type ComparePreset = 'prev' | 'yesterday' | 'lastweek'

/** 对照区间预设：前一周期=紧邻的等长上一段；昨日/上周同期=整段平移 */
export function resolvePresetRange(
  preset: ComparePreset,
  currentStart: number,
  currentEnd: number,
): { start: number; end: number } {
  if (preset === 'prev') {
    const span = currentEnd - currentStart > 0 ? currentEnd - currentStart : 3_600_000
    return { start: currentStart - span, end: currentStart }
  }
  const shift = preset === 'yesterday' ? 86_400_000 : 604_800_000
  return { start: currentStart - shift, end: currentEnd - shift }
}
