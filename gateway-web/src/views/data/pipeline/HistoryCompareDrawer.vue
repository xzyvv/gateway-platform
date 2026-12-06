<template>
  <el-drawer v-model="visible" title="区间对比" :size="DRAWER_SIZE_LG" @opened="render" @closed="onClosed">
    <div class="cmp">
      <el-alert
        type="info"
        :closable="false"
        show-icon
        class="cmp-tip"
        :title="pointId ? `对比点位：${pointId}` : '请先在上方查询点位'"
      >
        对照区间与当前区间按长度等比对齐起点，便于比较走势形状；两段数据分别查询，不新增后端接口。
      </el-alert>

      <div class="cmp-bar">
        <div class="cmp-field">
          <span class="cmp-label">对照开始</span>
          <el-date-picker v-model="baseStart" type="datetime" value-format="x" style="width: 190px" />
        </div>
        <div class="cmp-field">
          <span class="cmp-label">对照结束</span>
          <el-date-picker v-model="baseEnd" type="datetime" value-format="x" style="width: 190px" />
        </div>
        <el-button-group>
          <el-button v-for="p in presets" :key="p.key" size="small" @click="applyPreset(p.key)">
            {{ p.label }}
          </el-button>
        </el-button-group>
        <el-button type="primary" :loading="loading" :disabled="!pointId" @click="runCompare">
          开始对比
        </el-button>
      </div>

      <el-alert
        v-if="baselineTruncated"
        type="warning"
        :closable="false"
        show-icon
        title="对照区间数据已截断，均值、极值和曲线只代表最近返回的一部分"
      >
        窗口内共 {{ baselineTotal }} 条，实际返回 {{ baselineReturned }} 条。请缩小对照时间范围，或提高「降采样(秒)」后重新对比。
      </el-alert>
      <el-alert
        v-if="currentTruncated"
        type="warning"
        :closable="false"
        show-icon
        :title="`当前区间数据也已截断（仅最近 ${currentTruncated.returned} / ${currentTruncated.total} 条），两侧对比口径均不完整`"
      >
        当前区间的完整度以主查询提示为准；建议先缩小当前时间范围或提高降采样，再进行对比。
      </el-alert>

      <template v-if="result">
        <div class="cmp-stats">
          <StatCard label="当前均值" :value="currentAvgText" />
          <StatCard label="对照均值" :value="baselineAvgText" />
          <StatCard label="均值变化" :value="deltaText" color="var(--color-primary)" />
        </div>

        <el-descriptions :column="2" border size="small" class="cmp-meta">
          <el-descriptions-item label="当前区间">{{ currentRangeText }}</el-descriptions-item>
          <el-descriptions-item label="对照区间">{{ baseRangeText }}</el-descriptions-item>
          <el-descriptions-item label="当前最少 / 最多">{{ currentStats.min }} / {{ currentStats.max }}</el-descriptions-item>
          <el-descriptions-item label="对照最少 / 最多">{{ baseline.min }} / {{ baseline.max }}</el-descriptions-item>
          <el-descriptions-item label="当前样本">{{ currentData.length }}</el-descriptions-item>
          <el-descriptions-item label="对照样本">{{ baseline.count }}</el-descriptions-item>
        </el-descriptions>

        <div ref="chartEl" class="cmp-chart" data-chart-label="历史数据区间对比图"></div>
      </template>

      <empty-state v-else description="选择对照时间段后点「开始对比」" />
    </div>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import StatCard from '@/components/StatCard.vue'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { fetchHistorySamples, type HistorySample } from '@/composables/data/useHistoryQuery'
import {
  computeBaselineStats,
  alignBaselineSeries,
  resolvePresetRange,
  formatNum,
  type ComparePreset,
} from './historyCompareMath'
import { initChart } from '@/utils/chart/echarts-extra'
import { formatTimestamp } from '@/utils/time/datetime'
import { extractErrorReason } from '@/utils/error/errorHandler'
import type { ECharts } from 'echarts/core'

const props = defineProps<{
  modelValue: boolean
  pointId: string
  currentStart: number
  currentEnd: number
  downsample: number
  currentStats: { min: string; max: string; avg: string }
  currentData: { timestamp: number; value: number }[]
  /** 主查询的截断信息；不传表示当前区间未截断（兼容旧调用/单测） */
  currentTruncation?: { pointId: string; total: number; returned: number } | null
}>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()

const visible = computed({
  get: () => props.modelValue,
  set: (v) => emit('update:modelValue', v),
})

const baseStart = ref<number | string>(0)
const baseEnd = ref<number | string>(0)
const loading = ref(false)
const chartEl = ref<HTMLElement>()
let chart: ECharts | null = null
let rows: HistorySample[] = []

const presets: { key: ComparePreset; label: string }[] = [
  { key: 'prev', label: '前一周期' },
  { key: 'yesterday', label: '昨日同期' },
  { key: 'lastweek', label: '上周同期' },
]

const currentSpan = computed(() => props.currentEnd - props.currentStart)

/** 默认对照区间：紧邻当前区间的上一段（长度相同） */
function resetToPrevious() {
  const { start, end } = resolvePresetRange('prev', props.currentStart, props.currentEnd)
  baseStart.value = start
  baseEnd.value = end
}

function applyPreset(key: ComparePreset) {
  const { start, end } = resolvePresetRange(key, props.currentStart, props.currentEnd)
  baseStart.value = start
  baseEnd.value = end
}

/** 打开抽屉时若还没有对照区间，默认填「前一周期」 */
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    if (!Number(baseStart.value) || !Number(baseEnd.value)) resetToPrevious()
  },
  { immediate: true },
)

const baseline = ref({ min: '-', max: '-', avg: '-', count: 0 })
const baselineTruncated = ref(false)
const baselineTotal = ref(0)
const baselineReturned = ref(0)
const result = ref(false)
// 多点位主查询会取“截断最严重”的点位；只有对比的正是该点位时才能直接套用。
const currentTruncated = computed(() =>
  props.currentTruncation?.pointId === props.pointId ? props.currentTruncation : null,
)

function toNum(v: string): number | null {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const currentAvg = computed(() => toNum(props.currentStats.avg))
const baselineAvg = computed(() => toNum(baseline.value.avg))
const currentAvgText = computed(() => props.currentStats.avg)
const baselineAvgText = computed(() => formatNum(baselineAvg.value))

const deltaText = computed(() => {
  if (currentAvg.value === null || baselineAvg.value === null || baselineAvg.value === 0) return '-'
  const delta = ((currentAvg.value - baselineAvg.value) / Math.abs(baselineAvg.value)) * 100
  return `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%`
})

function fmtRange(start: number, end: number): string {
  return `${formatTimestamp(start, { unit: 'ms', fallback: '-' })} ~ ${formatTimestamp(end, { unit: 'ms', fallback: '-' })}`
}
const currentRangeText = computed(() => fmtRange(props.currentStart, props.currentEnd))
const baseRangeText = computed(() => {
  const s = Number(baseStart.value)
  const e = Number(baseEnd.value)
  return s > 0 && e > 0 ? fmtRange(s, e) : '-'
})

async function runCompare() {
  if (!props.pointId) {
    ElMessage.warning('请先在上方查询点位')
    return
  }
  const start = Number(baseStart.value)
  const end = Number(baseEnd.value)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    ElMessage.warning('对照开始时间必须早于结束时间')
    return
  }
  loading.value = true
  try {
    const res = await fetchHistorySamples({
      pointId: props.pointId,
      start,
      end,
      downsample: props.downsample,
    })
    rows = res.items ?? []
    baseline.value = computeBaselineStats(rows)
    // 旧后端可能不带截断字段：只有显式为 true 时才警告，避免误报。
    baselineTruncated.value = res.truncated === true || res.has_more === true
    baselineTotal.value = Number(res.total ?? rows.length)
    baselineReturned.value = Number(res.returned ?? rows.length)
    result.value = true
    await nextTick()
    render()
  } catch (e) {
    ElMessage.error(extractErrorReason(e, '对照区间查询失败'))
  } finally {
    loading.value = false
  }
}

function render() {
  if (!result.value || !chartEl.value) return
  if (!chart) chart = initChart(chartEl.value)
  const curStart = props.currentStart
  const span = currentSpan.value
  const baseSpan = Number(baseEnd.value) - Number(baseStart.value)
  const baseOrigin = Number(baseStart.value)
  const currentSeries = props.currentData.map((d) => [d.timestamp, d.value])
  const baselineSeries = alignBaselineSeries(rows, baseOrigin, curStart, span, baseSpan)

  chart.setOption({
    tooltip: { trigger: 'axis' },
    legend: { data: ['当前区间', '对照区间'], top: 0 },
    grid: { left: 48, right: 16, top: 36, bottom: 32 },
    xAxis: { type: 'time' },
    yAxis: { type: 'value', scale: true },
    series: [
      { name: '当前区间', type: 'line', showSymbol: false, data: currentSeries, lineStyle: { width: 2 } },
      { name: '对照区间', type: 'line', showSymbol: false, data: baselineSeries, lineStyle: { width: 2, type: 'dashed' } },
    ],
  }, true)
}

function handleResize() {
  chart?.resize()
}

function onClosed() {
  if (chart) {
    chart.dispose()
    chart = null
  }
}

onMounted(() => window.addEventListener('resize', handleResize))
onUnmounted(() => {
  window.removeEventListener('resize', handleResize)
  onClosed()
})
</script>

<style scoped>
.cmp { display: flex; flex-direction: column; gap: 12px; }
.cmp-tip { margin-bottom: 0; }
.cmp-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.cmp-field { display: flex; align-items: center; gap: 6px; }
.cmp-label { font-size: 0.8125rem; color: var(--text-secondary); }
.cmp-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.cmp-meta { margin-top: 0; }
.cmp-chart { width: 100%; height: 320px; }
</style>
