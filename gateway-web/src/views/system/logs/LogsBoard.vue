<template>
  <SubTabPanel :tabs="tabs" fallback="realtime" />
</template>

<script setup lang="ts">
/**
 * 日志与审计：实时日志 + 配置审计两个同域入口合并为一个页签。
 *
 * 两者的查询口径相近（时间 / 来源 / 关键词），现场排查通常是「先看运行日志，
 * 再对时间点查配置变更」。合并在同一页内切换可少一次导航。
 *
 * 权限口径不同：实时日志所有角色可读；配置审计仅管理员可见（原页签 requireAdmin）。
 * 因此页签本身不再限管理员，改由本组件按角色过滤内部分段——
 * 非管理员直接落到实时日志，地址栏残留的 sub=audit-log 会在 SubTabPanel 回退。
 */
import { computed, defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'
import { useAuthStore } from '@/stores/auth'

const Logs = defineAsyncComponent({ loader: () => import('./Logs.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigAuditLog = defineAsyncComponent({ loader: () => import('./ConfigAuditLog.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const auth = useAuthStore()

const tabs = computed<SubTab[]>(() => {
  const list: SubTab[] = [
    { name: 'realtime', label: '实时日志', component: Logs, subtitle: '实时日志流、级别与关键词过滤、诊断命令执行' },
  ]
  // 配置审计含全量变更凭据，沿用原页签的 requireAdmin 口径
  if (auth.roleId === 'admin') {
    list.push({ name: 'audit-log', label: '配置审计', component: ConfigAuditLog, subtitle: '记录配置变更的时间、来源、操作对象与详情' })
  }
  return list
})
</script>
