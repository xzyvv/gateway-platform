<template>
  <HubShell :tabs="tabs" fallback-tab="comm-params" />
</template>

<script setup lang="ts">
/** 采集调优 Hub（原「通信优化」，采集域）：通信参数、调度优化。
 *  与「链路诊断」（抓包/连通/异常码）的边界：本 Hub 是参数与调度优化，不做现场诊断。
 *  点位模板已并入「设备模板」页（同一后端 /api/templates 实体），不再单独成页。
 *  原「通信画像」页签已下线：与运维监控的「采集统计」同一数据源（stats-report），
 *  设备级成功率与响应时间统一到采集统计查看，避免两页给出不一致的口径。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const CommParams = defineAsyncComponent({ loader: () => import('./CommParams.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ScheduleOptimize = defineAsyncComponent({ loader: () => import('./ScheduleOptimize.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: HubTab[] = [
  { name: 'comm-params', label: '通信参数', component: CommParams, subtitle: '按设备编辑字节序，超时与重试为总线级参数，改动影响同总线全部设备' },
  { name: 'schedule-optimize', label: '调度优化', component: ScheduleOptimize, subtitle: '合并相邻地址段（间隔不超过 5）的点位读取，给出优化率与合并组' },
]
</script>
