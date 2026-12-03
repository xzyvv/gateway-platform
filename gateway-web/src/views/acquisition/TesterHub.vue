<template>
  <HubShell :tabs="tabs" fallback-tab="tester" keep-alive />
</template>

<script setup lang="ts">
/** 读写测试 Hub：点位读写（单点读写 + 批量写入）。
 *  原「读取性能」页签已下线：与采集统计/调试台的链路压测能力重叠，单点连续读取压测
 *  可在「点位读写」内用协议诊断替代。
 *
 * ## 与「协议调试台」的分工
 * 调试台的目标条是 ConsoleTargetBar（**总线**维度），因为那边的动作（扫描/抓包/回放）
 * 都以总线为单位。本页以「设备 → 点位」为单位，在卡片里带 DevicePointSelector，
 * 并共用 `useSharedDebugTarget().selectedDeviceId`——在这里再挂一条按总线选的工具条
 * 会是一个对本页毫无作用、却看起来能改选目标的死控件，因此有意不传 #toolbar。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const Tester = defineAsyncComponent({ loader: () => import('./simulate/Tester.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: HubTab[] = [
  {
    name: 'tester',
    label: '点位读写',
    component: Tester,
    subtitle: '选设备与点位读当前值、下发写入或发起协议诊断；每次收发都记录原始报文，可导出为 CSV',
  },
]
</script>
