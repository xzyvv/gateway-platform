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
import { ElMessage } from 'element-plus'
import StatCard from '@/components/StatCard.vue'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { fetchHistorySamples, type HistorySample } from '@/composables/data/useHistoryQuery'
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

const presets = [
  { key: 'prev', label: '前一周期' },
  { key: 'yesterday', label: '昨日同期' },
  { key: 'lastweek', label: '上周同期' },
] as const
type PresetKey = (typeof presets)[number]['key']

const currentSpan = computed(() => props.currentEnd - props.currentStart)

/** 默认对照区间：紧邻当前区间的上一段（长度相同） */
function resetToPrevious() {
  const span = currentSpan.value > 0 ? currentSpan.value : 3_600_000
  baseStart.value = props.currentStart - span
  baseEnd.value = props.currentStart
}

function applyPreset(key: PresetKey) {
  const shift = key === 'yesterday' ? 86_400_000 : key === 'lastweek' ? 604_800_000 : 0
  if (key === 'prev') {
    resetToPrevious()
    return
  }
  baseStart.value = props.currentStart - shift
  baseEnd.value = props.currentEnd - shift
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
const result = ref(false)

function toNum(v: string): number | null {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const currentAvg = computed(() => toNum(props.currentStats.avg))
const baselineAvg = computed(() => toNum(baseline.value.avg))
const currentAvgText = computed(() => props.currentStats.avg)
const baselineAvgText = computed(() => formatNum(baselineAvg.value))

function formatNum(v: number | null): string {
  if (v === null) return '-'
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}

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

/** 加权统计：降采样桶按 sample_count 加权，桶内极值优先用后端 min/max_value */
function computeBaselineStats(samples: HistorySample[]) {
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
  // 对照区间长度与当前不一致时等比映射，保证两条曲线从同一起点可比
  const ratio = baseSpan > 0 ? span / baseSpan : 1
  const baseOrigin = Number(baseStart.value)
  const currentSeries = props.currentData.map((d) => [d.timestamp, d.value])
  const baselineSeries = rows.map((d) => [curStart + (d.timestamp - baseOrigin) * ratio, d.value])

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
