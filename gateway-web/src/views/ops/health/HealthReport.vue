<template>
  <div class="hr">
    <SectionHeader title="健康报告">
      <template #extra>
        <el-tag :type="statusMeta.type" effect="dark" size="small">{{ statusMeta.label }}</el-tag>
      </template>
      <el-button size="small" :loading="loading" @click="refresh(true)">刷新</el-button>
    </SectionHeader>

    <!-- 1. 一句话结论：先回答「现在正常吗、有没有要处理的」，数字与表格向下展开 -->
    <el-alert
      :type="conclusion.type"
      :closable="false"
      show-icon
      class="conclusion"
      :title="conclusion.title"
      :description="conclusion.summary"
    />

    <!-- 容量淘汰：与「队列存量」正交。存量说"现在积压多少"，淘汰说"已经删掉多少"。
         删掉的不可恢复，且上行恢复后存量会归零——只存量一个指标会让用户
         误以为一切正常，所以单独用 error 级提示占位。 -->
    <el-alert
      v-if="evictedRows > 0"
      type="error"
      show-icon
      :closable="false"
      class="evicted-alert"
      :title="`队列容量已淘汰 ${evictedRows} 行数据，不可恢复`"
      :description="`其中 ${evictedUndeliveredRows} 行从未上传。淘汰发生在队列触达硬上限时（多为上行通道长期不通）。请尽快排查 MQTT / Webhook 连通性，并考虑通过「历史数据 → 导出」做外部归档。`"
    />

    <!-- 2. KPI：四个全网汇总指标 -->
    <el-row :gutter="16" class="cards">
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="mcard">
          <div class="l">设备在线</div>
          <div class="v" :class="summary.online_devices === 0 && summary.total_devices > 0 ? 'bad' : ''">
            {{ summary.online_devices }}/{{ summary.total_devices }}
          </div>
        </el-card>
      </el-col>
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="mcard">
          <div class="l">队列存量</div>
          <div class="v" :class="queueBad ? 'warn' : ''">{{ summary.queue_len }} 条</div>
        </el-card>
      </el-col>
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="mcard">
          <div class="l">近 24h 成功率</div>
          <div class="v">{{ fmtPct(summary.success_rate) }}</div>
        </el-card>
      </el-col>
      <el-col :xs="12" :sm="12" :md="6">
        <el-card shadow="never" class="mcard">
          <div class="l">总线 / 采集次数</div>
          <div class="v">{{ summary.bus_count }} / {{ summary.total_reads }}</div>
        </el-card>
      </el-col>
    </el-row>

    <!-- B1：问题清单是结论的证据，紧跟在 KPI 之后；分级与文案与自诊断 / 网关信息页同源 -->
    <HealthProblemList :problems="report?.problems ?? []" />

    <!-- 3. 主表：逐总线明细，排障时按行定位 -->
    <el-card shadow="never" class="section-card">
      <template #header>
        <div class="card-head">
          <strong>总线明细（近 24h）</strong>
          <span class="card-sub">在线设备 / 采集次数 / 成功率 / 延迟与重连</span>
        </div>
      </template>
      <DataTable :data="buses" :columns="busColumns" row-key="bus" max-height="280px" empty-text="暂无总线" />
    </el-card>

    <!-- 4. 折叠明细：磁盘水位与组件状态属于辅助判断，默认收起 -->
    <el-collapse class="detail-collapse">
      <el-collapse-item name="disk">
        <template #title>磁盘水位（剩余 {{ diskFreeText }}）</template>
        <div class="disk-row">
          <el-tag :type="diskTagType" effect="dark" size="small">{{ diskLevelLabel }}</el-tag>
          <span class="disk-pct">{{ diskFreeText }}</span>
          <span class="disk-hint">
            剩余空间；预警 {{ summary.disk_thresholds.warn }}% / 严重 {{ summary.disk_thresholds.critical }}% / 阻断 {{ summary.disk_thresholds.blocking }}%
          </span>
        </div>
      </el-collapse-item>
      <el-collapse-item name="components">
        <template #title>组件状态（{{ componentChips.length }} 项）</template>
        <div class="chips">
          <el-tag v-for="c in componentChips" :key="c.key" :type="c.tag" size="small">
            {{ c.name }}：{{ c.label }}
          </el-tag>
          <span class="generated">{{ generatedAt }}</span>
        </div>
      </el-collapse-item>
    </el-collapse>
  </div>
</template>

<script setup lang="ts">
/**
 * 健康报告页签（P1-3）
 *
 * 后端 `/api/health/report` 早就实现了「组件状态 + 汇总 + 逐总线 + 分级问题清单」，
 * 但前端一直没有入口，现场只能自己对比 `/api/status`、`/api/watchdog/services`、
 * `/api/north/status` 三份 JSON 才能发现「队列背压」。这里把它接成一个页签，
 * problems 按 critical → warning → info 分级列出，处置提示（hint）直接展示。
 *
 * 信息分层（第三批）：一句话结论 → KPI → 问题清单 / 总线主表 → 折叠明细（磁盘、组件），
 * 首屏先回答「正常吗」，再给数字与逐项证据，低频细节默认收起。
 */
import { computed, h, onMounted } from 'vue'
import { ElTag } from 'element-plus'
import type { ColumnDef } from '@/components/DataTable.vue'
import type { HealthBusRow } from '@/api/system/status'
import { useHealthReport } from '@/composables/system/useHealthReport'
import { busSuccessTag, QUEUE_BACKLOG_WARN } from '@/utils/health/healthVerdict'
import { diskLevelMeta, healthComponentLabel, healthStatusInfo } from '@/utils/health/healthStatus'
import { formatTimeOfDay } from '@/utils/time/datetime'
import HealthProblemList from './HealthProblemList.vue'

// 与运行总览 / 自诊断 / 网关信息共享同一份模块级快照；手动刷新强制绕过 10s TTL
const { report, loading, refresh, overallStatus, problemCounts } = useHealthReport()

const summary = computed(
  () =>
    report.value?.summary ?? {
      total_devices: 0,
      collecting_devices: 0,
      online_devices: 0,
      bus_count: 0,
      queue_len: 0,
      total_reads: 0,
      success_rate: null as number | null,
      disk_level: 'ok' as const,
      disk_free_pct: null as number | null,
      disk_thresholds: { warn: 25, critical: 15, blocking: 10 },
    },
)
const components = computed(() => report.value?.components ?? {})
const buses = computed(() => report.value?.buses ?? [])

const statusMeta = computed(() => {
  // 首次加载时沿用「读取中」，避免把「还没数据」显示成「暂无数据」
  if (overallStatus.value.value === 'unknown' && loading.value) {
    return { label: '读取中', type: 'info' as const }
  }
  return overallStatus.value
})

/**
 * 一句话结论：把综合状态、问题分级计数与关键汇总压成一句。
 * 没有 problem 时也说清楚关键数字，避免「结论正常但用户仍要自己找队列存量」。
 */
const conclusion = computed(() => {
  const meta = statusMeta.value
  const type = meta.type === 'success' ? 'success' : meta.type === 'danger' ? 'error' : meta.type === 'warning' ? 'warning' : 'info'
  const counts = problemCounts.value
  const total = counts.critical + counts.warning + counts.info

  if (!report.value) {
    return {
      type,
      title: `${meta.label}｜正在读取健康报告`,
      summary: '首次进入会复用 10 秒内的健康快照；也可点右上角「刷新」强制重新采集。',
    }
  }

  const kpi = `设备在线 ${summary.value.online_devices}/${summary.value.total_devices}，队列存量 ${summary.value.queue_len} 条，近 24h 成功率 ${fmtPct(summary.value.success_rate)}。`

  if (total === 0) {
    return { type, title: `${meta.label}｜未发现需要处置的问题`, summary: kpi }
  }

  const parts = [
    counts.critical ? `严重 ${counts.critical}` : '',
    counts.warning ? `警告 ${counts.warning}` : '',
    counts.info ? `提示 ${counts.info}` : '',
  ].filter(Boolean).join(' / ')

  return {
    type,
    title: `${meta.label}｜${total} 项待处置问题（${parts}）`,
    summary: `${kpi} 下方问题清单按严重程度排序，并给出每项的处置提示。`,
  }
})

/** 队列存量 ≥ 预警阈值时标黄；具体分级以后端 problems 为准，这里只做视觉提示 */
const queueBad = computed(() => summary.value.queue_len >= QUEUE_BACKLOG_WARN)

/**
 * 已发生的容量淘汰行数（不可恢复）。
 *
 * 与 queue_len 正交：上行恢复后 queue_len 会回落到 0，但淘汰过的数据
 * 永远回不来。旧后端不返回该字段，这里按 0 处理以保持兼容。
 */
const evictedRows = computed(() => summary.value.queue_evicted_rows ?? 0)
const evictedUndeliveredRows = computed(() => summary.value.queue_evicted_undelivered_rows ?? 0)

const componentChips = computed(() =>
  Object.entries(components.value).map(([name, status]) => {
    // 组件名 / 状态名 / 徽章色统一走 utils/healthStatus：那里登记的是后端
    // /health/ready 的真实取值（process/mqtt/queue/ota、ok/down/backpressure/
    // degraded），本页不再自建一套映射。
    const info = healthStatusInfo(status)
    return {
      key: name,
      name: healthComponentLabel(name),
      label: info.label,
      tag: info.tag,
    }
  }),
)

const diskLevel = computed(() => diskLevelMeta(summary.value.disk_level))

const diskLevelLabel = computed(() => diskLevel.value.label)
const diskTagType = computed(() => diskLevel.value.type)
const diskFreeText = computed(() =>
  summary.value.disk_free_pct === null ? '—' : `${summary.value.disk_free_pct.toFixed(1)}%`,
)

const fmtPct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v}%`)

const generatedAt = computed(() => {
  const ms = report.value?.generated_at_ms
  if (!ms) return ''
  return `生成于 ${formatTimeOfDay(ms)}`
})

const busColumns: ColumnDef<HealthBusRow>[] = [
  { key: 'bus', title: '总线', minWidth: 160, mono: true },
  { key: 'protocol', title: '协议', width: 90 },
  {
    key: 'online_devices',
    title: '在线/设备',
    width: 100,
    cell: (row) =>
      h(
        'span',
        { class: row.online_devices === 0 && row.total_devices > 0 ? 'bad' : '' },
        `${row.online_devices}/${row.total_devices}`,
      ),
  },
  { key: 'total_reads', title: '采集次数', width: 100, align: 'right', mono: true },
  {
    key: 'success_rate',
    title: '成功率',
    width: 100,
    align: 'right',
    cell: (row) => {
      const v = row.success_rate
      if (v === null || v === undefined) return '—'
      // 标色阈值与交付自检共用 healthVerdict，避免两页对同一总线给出不同颜色/结论
      return h(ElTag, { size: 'small', type: busSuccessTag(v) }, () => `${v}%`)
    },
  },
  { key: 'avg_latency_ms', title: '平均延迟', width: 100, align: 'right', cell: (row) => (row.avg_latency_ms === null ? '—' : `${row.avg_latency_ms}ms`) },
  { key: 'timeout_rate', title: '超时率', width: 90, align: 'right', cell: (row) => fmtPct(row.timeout_rate) },
  { key: 'last_error_code', title: '最近错误', width: 110, cell: (row) => row.last_error_code ?? '—' },
  { key: 'reconnect_count', title: '重连次数', width: 100, align: 'right', mono: true },
]

onMounted(() => {
  // 首次进入复用模块级快照（10s 内其它页面已拉过就直接显示，不再重复请求）
  refresh()
})
</script>

<style scoped>
.hr { padding: 16px; }
.conclusion { margin-bottom: 12px; }
.cards { margin: 12px 0 16px; }
.mcard .l { color: var(--text-secondary); font-size: 0.8rem; }
.mcard .v { font-size: 1.35rem; font-weight: 600; margin-top: 2px; }
.mcard .v.bad { color: var(--text-danger); }
.mcard .v.warn { color: var(--text-warning); }
/* 容量淘汰是"已发生的数据丢失"，视觉上要与磁盘预警区分开 */
.evicted-alert { margin-top: 12px; margin-bottom: 4px; }
.section-card { margin-bottom: 16px; }
.card-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.card-sub { font-size: 0.75rem; font-weight: 400; color: var(--text-secondary); }
.detail-collapse { margin-top: 4px; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.generated { margin-left: auto; color: var(--text-placeholder); font-size: 0.78rem; }
.bad { color: var(--text-danger); }
.disk-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.disk-pct { font-size: 1.35rem; font-weight: 600; }
.disk-hint { color: var(--text-secondary); font-size: 0.8rem; }
</style>
