<template>
  <SubTabPanel :tabs="tabs" fallback="attention" />
</template>

<script setup lang="ts">
/**
 * 日志与审计：当前异常 + 实时日志 + 配置审计三个同域入口合并为一个页签。
 *
 * 「当前异常」原为运行总览的「需要关注」面板：现场判断「现在有没有问题」要先回总览，
 * 定位细节又要跳到日志页，异常与日志分在两处。收敛后三段同页，
 * 「有没有问题 → 日志里发生了什么 → 谁改过配置」是一条连续动线。
 *
 * 权限口径不同：当前异常与实时日志所有角色可读；配置审计仅管理员可见，
 * 规则集中在 tabPermissions。因此页签本身不再限管理员，分段角色规则由
 * SubTabPanel 统一隐藏无权分段；直接输入审计深链会由守卫带到 403。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const AttentionBoard = defineAsyncComponent({ loader: () => import('./AttentionBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const Logs = defineAsyncComponent({ loader: () => import('./Logs.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigAuditLog = defineAsyncComponent({ loader: () => import('./ConfigAuditLog.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  // 异常放首位：进入本页的默认诉求就是「现在有没有问题」
  { name: 'attention', label: '当前异常', component: AttentionBoard, subtitle: '网关健康与配置体检的当前异常清单，每条直达处置页面' },
  { name: 'realtime', label: '实时日志', component: Logs, subtitle: '实时日志流、级别与关键词过滤' },
  // 配置审计含全量变更凭据；角色过滤由 SubTabPanel 查集中权限表完成。
  { name: 'audit-log', label: '配置审计', component: ConfigAuditLog, subtitle: '记录配置变更的时间、来源、操作对象与详情' },
]
</script>
