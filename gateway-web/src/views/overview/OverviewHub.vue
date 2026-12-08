<template>
  <!-- 概览只有两个页签且都是高频入口：全部常驻，不声明默认折叠分组。 -->
  <HubShell :tabs="tabs" fallback-tab="overview" />
</template>

<script setup lang="ts">
/**
 * 概览 Hub：运行总览 + 实时数据。
 *
 * 原先是两个独立路由页（/overview、/overview/realtime），是全站唯一不套 HubShell 的
 * 业务域：既没有左侧页签导航，也没有第三栏检查器挂载点，与其它 9 个 Hub 的布局范式
 * 不一致。现统一收进 Hub 壳，两个页面作为页签内容原样挂载（布局设置、异常入口条、
 * 健康结论与入口卡、实时表格/图表/空态行动全部留在各自页面里，Hub 只做导航）。
 *
 * 旧地址 /overview/realtime 由路由重定向到 ?tab=realtime，旧书签与外部深链不失效。
 *
 * 运行总览用静态引入：它是首屏默认页签，异步化只会把一次 chunk 请求拆成两次；
 * 实时数据（ECharts + WebSocket 订阅）保持异步，切到该页签才下载，不占首屏。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'
import Overview from './Overview.vue'

const RealtimeMonitor = defineAsyncComponent({ loader: () => import('./RealtimeMonitor.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: HubTab[] = [
  { name: 'overview', label: '运行总览', component: Overview, subtitle: '设备、点位、总线与告警汇总；异常只给一行结论与处理入口' },
  // aliases：实时数据并入 Hub 前是独立页，外部深链若按旧组件名写成 ?tab=realtime-monitor，
  // 由 aliases 落到本页签，而不是被当成无效页签静默回退到运行总览。
  { name: 'realtime', label: '实时数据', component: RealtimeMonitor, aliases: ['realtime-monitor'], subtitle: '点位实时值、趋势图与收藏筛选；断连时明确标注旧值不是实时值' },
]
</script>
