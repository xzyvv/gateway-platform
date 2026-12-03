<template>
  <SubTabPanel :tabs="tabs" fallback="point-clone" />
</template>

<script setup lang="ts">
/**
 * 点位工具：点位克隆 / 查找替换 / 地址换算 / 地址偏移四页合一。
 *
 * 四个都是「按现有点位批量生成或改写」的一次性工具，使用频率低但能力要保留；
 * 并列成四个页签只会拉长导航。旧深链（?tab=point-clone 等）由 HubShell aliases 转分段。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const PointClone = defineAsyncComponent({ loader: () => import('./PointClone.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const PointFindReplace = defineAsyncComponent({ loader: () => import('./PointFindReplace.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AddrCalculator = defineAsyncComponent({ loader: () => import('./AddrCalculator.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AddressOffset = defineAsyncComponent({ loader: () => import('./AddressOffset.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'point-clone', label: '点位克隆', component: PointClone, subtitle: '按现有点位批量复制生成同类点位' },
  { name: 'find-replace', label: '查找替换', component: PointFindReplace, subtitle: '按名称、地址或单位查找匹配项后批量替换' },
  { name: 'addr-calculator', label: '地址换算', component: AddrCalculator, subtitle: '按 Modbus 地址与功能码换算系统地址，并输出请求报文' },
  { name: 'address-offset', label: '地址偏移', component: AddressOffset, subtitle: '对选中点位批量应用地址偏移' },
]
</script>
