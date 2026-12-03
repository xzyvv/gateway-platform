<template>
  <HubShell :tabs="tabs" fallback-tab="comm-params" />
</template>

<script setup lang="ts">
/** 采集调优 Hub（原「通信优化」，采集域）：通信参数（页内含调度优化建议）。
 *  与「链路诊断」（抓包/连通/异常码）的边界：本 Hub 是参数与调度优化，不做现场诊断。
 *  点位模板已并入「设备模板」页（同一后端 /api/templates 实体），不再单独成页。
 *  「调度优化」页已并入通信参数页内的折叠区块：建议直接作用于本页的超时/重试参数。
 *  原「通信画像」页签已下线：与运维监控的「采集统计」同一数据源（stats-report），
 *  设备级成功率与响应时间统一到采集统计查看，避免两页给出不一致的口径。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const CommParams = defineAsyncComponent({ loader: () => import('./CommParams.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: HubTab[] = [
  { name: 'comm-params', label: '通信参数', component: CommParams, aliases: ['schedule-optimize'], subtitle: '按设备编辑字节序，超时与重试为总线级参数；页内展开可看调度优化建议' },
]
</script>
