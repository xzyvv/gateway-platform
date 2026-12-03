<template>
  <SubTabPanel :tabs="tabs" fallback="bus-load" />
</template>

<script setup lang="ts">
/**
 * 运行观测：总线负载 / 采集统计 / 运行指标三页合一。
 *
 * 三者是同一批观测数据的不同粒度（实时负载 → 周期报表 → 指标采样），
 * 此前作为三个并列页签让用户在同一条排查动线上来回切换。
 * 旧深链 ?tab=stats-report / ?tab=metrics-dashboard 由 HubShell aliases 转到对应分段。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const BusLoad = defineAsyncComponent({ loader: () => import('../bus/BusLoad.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const StatsReport = defineAsyncComponent({ loader: () => import('./StatsReport.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const MetricsDashboard = defineAsyncComponent({ loader: () => import('./MetricsDashboard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'bus-load', label: '总线负载', component: BusLoad, subtitle: '各总线使用率、收发速率、错误率与平均延迟，附收发负载趋势图' },
  { name: 'stats-report', label: '采集统计', component: StatsReport, subtitle: '日报周报月报的总采集次数、成功率与延迟，含设备与总线汇总和错误分布' },
  { name: 'metrics-dashboard', label: '运行指标', component: MetricsDashboard, subtitle: '上行总数、队列长度、在线设备与错误总数，及按指标分组的采样明细' },
]
</script>
