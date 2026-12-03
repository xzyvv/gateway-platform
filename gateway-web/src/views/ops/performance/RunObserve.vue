<template>
  <SubTabPanel :tabs="tabs" fallback="bus-load" />
</template>

<script setup lang="ts">
/**
 * 运行观测：总线负载 / 采集统计 / 运行指标 / 断连续传 / 磁盘健康五页合一。
 *
 * 前四者是同一批观测数据的不同粒度（实时负载 → 周期报表 → 指标采样 → 缓存侧），
 * 磁盘健康观测的是同一台网关的资源余量，同属「运行观测」。
 * 旧深链 ?tab=stats-report / ?tab=metrics-dashboard / ?tab=disk-health
 * 由 HubShell aliases 转到对应分段。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const BusLoad = defineAsyncComponent({ loader: () => import('../bus/BusLoad.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const StatsReport = defineAsyncComponent({ loader: () => import('./StatsReport.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const MetricsDashboard = defineAsyncComponent({ loader: () => import('./MetricsDashboard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DataBuffering = defineAsyncComponent({ loader: () => import('../../data/pipeline/DataBuffering.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DiskHealthChart = defineAsyncComponent({ loader: () => import('../health/DiskHealthChart.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'bus-load', label: '总线负载', component: BusLoad, subtitle: '各总线使用率、收发速率、错误率与平均延迟，附收发负载趋势图' },
  { name: 'stats-report', label: '采集统计', component: StatsReport, subtitle: '日报周报月报的总采集次数、成功率与延迟，含设备与总线汇总和错误分布' },
  { name: 'metrics-dashboard', label: '运行指标', component: MetricsDashboard, subtitle: '上行总数、队列长度、在线设备与错误总数，及按指标分组的采样明细' },
  { name: 'data-buffering', label: '断连续传', component: DataBuffering, subtitle: '断网期间的队列积压、内存占用与在线设备（缓存行为由网关内核决定，本页只做观测）' },
  { name: 'disk-health', label: '磁盘健康', component: DiskHealthChart, subtitle: '剩余空间、采样点数与危险阈值趋势' },
]
</script>
