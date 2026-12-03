<template>
  <SubTabPanel :tabs="tabs" fallback="gateway-diag" />
</template>

<script setup lang="ts">
/**
 * 健康与诊断：自诊断 / 健康报告 / 配置体检三页合一。
 *
 * 排查动线本来连续（看硬件与网络 → 看综合结论 → 查配置风险），此前却拆在
 * 「运维监控」与「配置管理」两个 Hub 三处入口。合并后只保留本页签，
 * 旧深链 ?tab=health-report / ?tab=config-health 由 HubShell aliases 转到对应分段。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const GatewayDiag = defineAsyncComponent({ loader: () => import('./GatewayDiag.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const HealthReport = defineAsyncComponent({ loader: () => import('./HealthReport.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigHealth = defineAsyncComponent({ loader: () => import('../../system/config/ConfigHealth.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'gateway-diag', label: '自诊断', component: GatewayDiag, subtitle: 'CPU 温度与使用率、内存磁盘占用，网络、串口与系统信息' },
  { name: 'health-report', label: '健康报告', component: HealthReport, subtitle: '综合状态、组件状态、逐总线明细与分级处置问题' },
  { name: 'config-health', label: '配置体检', component: ConfigHealth, subtitle: '扫描配置中的矛盾项与高风险写法' },
]
</script>
