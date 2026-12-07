<template>
  <SubTabPanel :tabs="tabs" fallback="attention" />
</template>

<script setup lang="ts">
/**
 * 日志与审计：当前异常 + 日志（实时日志 / 配置审计）两个同域入口。
 *
 * 「当前异常」原为运行总览的「需要关注」面板：现场判断「现在有没有问题」要先回总览，
 * 定位细节又要跳到日志页，异常与日志分在两处。收敛后同页，
 * 「有没有问题 → 日志里发生了什么 → 谁改过配置」是一条连续动线。
 *
 * 实时日志与配置审计现在是同一个视图（LogView.vue）的两个来源：分段条即来源切换，
 * 过滤条与导出入口由视图壳统一提供，各来源只提供数据适配器（logSources.ts）。
 *
 * 权限口径不同：当前异常与实时日志所有角色可读；配置审计仅管理员可见，
 * 规则集中在 tabPermissions。因此页签本身不再限管理员，分段角色规则由
 * SubTabPanel 统一隐藏无权分段；直接输入审计深链会由守卫带到 403。
 */
import { defineAsyncComponent, defineComponent, h } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const AttentionBoard = defineAsyncComponent({ loader: () => import('./AttentionBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const LogView = defineAsyncComponent({ loader: () => import('./LogView.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

// 同一视图按来源各挂一次：来源在一次挂载内固定，切分段即卸载重建
const RealtimeLogView = defineComponent({ render: () => h(LogView, { source: 'realtime' }) })
const AuditLogView = defineComponent({ render: () => h(LogView, { source: 'audit' }) })

const tabs: SubTab[] = [
  // 异常放首位：进入本页的默认诉求就是「现在有没有问题」
  { name: 'attention', label: '当前异常', component: AttentionBoard, subtitle: '网关健康与配置体检的当前异常清单，每条直达处置页面' },
  { name: 'realtime', label: '实时日志', component: RealtimeLogView, subtitle: '实时日志流、级别与关键词过滤' },
  // 配置审计含全量变更凭据；角色过滤由 SubTabPanel 查集中权限表完成。
  { name: 'audit-log', label: '配置审计', component: AuditLogView, subtitle: '记录配置变更的时间、来源、操作对象与详情' },
]
</script>
