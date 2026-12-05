<template>
  <SubTabPanel :tabs="tabs" fallback="tester" />
</template>

<script setup lang="ts">
/**
 * 点位读写 + 批量命令：同属「按点位下发」的写值入口，合并为一个 Hub 页签内的分段。
 *
 * 点位读写验证单个点位，批量命令对多点位批量读写；现场通常是先单点确认，
 * 再批量执行。旧 ?tab=batch-command 由 HubShell aliases 归一化为
 * ?tab=tester&sub=batch-command，分段定位交给本组件的 SubTabPanel。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const Tester = defineAsyncComponent({ loader: () => import('./simulate/Tester.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const BatchCommand = defineAsyncComponent({ loader: () => import('@/views/devices/DeviceBatchCommand.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'tester', label: '点位读写', component: Tester, subtitle: '选设备与点位读当前值、下发写入或发起协议诊断；每次收发都记录原始报文，可导出为 CSV' },
  { name: 'batch-command', label: '批量命令', component: BatchCommand, subtitle: '按点位批量读取或写入，确认后向所有选中点位真实下发并查看各目标结果与历史' },
]
</script>
