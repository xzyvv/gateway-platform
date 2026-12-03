<template>
  <SubTabPanel :tabs="tabs" fallback="devices" />
</template>

<script setup lang="ts">
/**
 * 设备清单 + 健康评分：同属设备运行视图，健康评分不再单独占页签。
 *
 * 设备清单负责配置与连通性，健康评分负责 24h 综合表现与期望/实测快照；
 * 现场排查通常先看清单状态，再切到评分看趋势，页内切换即可对照。
 * 旧深链 ?tab=health-score 由 HubShell aliases 转到 sub=health-score。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const DeviceList = defineAsyncComponent({ loader: () => import('./DeviceList.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const HealthScore = defineAsyncComponent({ loader: () => import('./HealthScore.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'devices', label: '设备清单', component: DeviceList, subtitle: '设备的新增、编辑、删除与连通性检测' },
  { name: 'health-score', label: '健康评分', component: HealthScore, subtitle: '设备平均健康分与等级分布，单台成功率/延迟/趋势，以及期望 vs 实测快照' },
]
</script>
