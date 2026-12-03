<template>
  <SubTabPanel :tabs="tabs" fallback="points" />
</template>

<script setup lang="ts">
/**
 * 点位清单 + 回收站：把「已删除点位」从独立页签收进清单页的视图切换。
 *
 * 回收站是低频的恢复操作，与点位清单共享同一实体，放在同一入口内切换更自然。
 * 旧深链 ?tab=point-trash 由 HubShell aliases 转到本页的回收站分段。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const PointList = defineAsyncComponent({ loader: () => import('./PointList.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const PointTrash = defineAsyncComponent({ loader: () => import('./PointTrash.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'points', label: '点位清单', component: PointList, subtitle: '单点增删改查、批量操作与允许写入设置' },
  { name: 'point-trash', label: '已删除点位', component: PointTrash, subtitle: '已删除点位可恢复或彻底删除（保留 30 天）' },
]
</script>
