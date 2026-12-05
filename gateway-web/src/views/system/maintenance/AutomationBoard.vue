<template>
  <SubTabPanel :tabs="tabs" fallback="scheduled-tasks" />
</template>

<script setup lang="ts">
/**
 * 自动化：计划任务 + 看门狗 + 诊断命令三页合并。
 *
 * 前两者是「无人值守时网关自动做什么、结果如何」：计划任务按 cron 读取/备份/同步，
 * 看门狗负责服务状态与自愈执行器。合并后共用同一入口，旧 ?tab=watchdog 由 aliases 转入。
 *
 * 诊断命令从「日志与审计 › 实时日志」移来：日志页对所有角色开放，而命令执行是高危能力，
 * 放在普通查看路径上等于把高危入口摆在所有角色面前。移到本页后受「自动化」页签的
 * 管理员限制覆盖，无需额外权限规则。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const ScheduledTasks = defineAsyncComponent({ loader: () => import('./ScheduledTasks.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const Watchdog = defineAsyncComponent({ loader: () => import('./Watchdog.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DiagnosticConsole = defineAsyncComponent({ loader: () => import('./DiagnosticConsole.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'scheduled-tasks', label: '计划任务', component: ScheduledTasks, subtitle: '按 cron 定时读取点位、备份配置或同步 NTP，并记录执行结果' },
  { name: 'watchdog', label: '看门狗', component: Watchdog, subtitle: '服务状态与手动重启、自愈执行器参数、自愈事件时间线' },
  { name: 'diagnostic-console', label: '诊断命令', component: DiagnosticConsole, subtitle: '在白名单内执行网关诊断命令并查看输出' },
]
</script>
