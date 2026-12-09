<template>
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    fallback-tab="overview"
  />
</template>

<script setup lang="ts">
/** 系统 Hub：按「运维 / 日志 / 安全」三类语义归组。
 *  - 运维（ops）：网关信息、自动化（计划任务 + 看门狗）；
 *  - 日志（logs）：日志与审计（实时日志 + 配置审计，审计分段仅管理员可见）；
 *  - 安全（security）：安全凭据（证书签发）。
 *  R5：原「模拟消费者」页签已迁至「上行转发 › 上行状态」的队列排障抽屉，系统域不再保留该入口。
 *  原「运行日志」Hub（实时日志 / 日志归档 / 配置审计）已并入本 Hub：三者同属系统域，
 *  与网关信息一起构成「出了事从哪看」的同一条动线。
 *  「帮助」页已下线：页面内容为硬编码常量，文档迁至文档站（F-15）。
 *  「用户与角色」页已下线（W1）：本网关是单 token 模型，后端 role_id / lastLoginAt 不参与
 *  任何鉴权判定，页面上建的账号登录时不会被校验。A8 起后端 `/api/users` 路由组也已删除，
 *  避免「登记了账号却不生效」的误导。
 *
 * 权限口径：路由不整体限管理员（否则非管理员连日志页也进不来）。
 * 运维项、安全项和配置审计的角色规则集中在 router/access/tabPermissions，
 * 由全局守卫与 HubShell / SubTabPanel 统一执行；日志页签对所有角色开放。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const SystemOverview = defineAsyncComponent({ loader: () => import('./overview/SystemOverview.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AutomationBoard = defineAsyncComponent({ loader: () => import('./maintenance/AutomationBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const SecurityCredentialsBoard = defineAsyncComponent({ loader: () => import('./access/SecurityCredentialsBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const LogsBoard = defineAsyncComponent({ loader: () => import('./logs/LogsBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const groupLabels = { ops: '运维', logs: '日志', security: '安全' }

const tabs: HubTab[] = [
  { name: 'overview', label: '网关信息', group: 'ops', component: SystemOverview, subtitle: '版本与资源占用、组件健康、NTP 同步、诊断报告与系统备份' },
  // 计划任务（cron 自动动作）与看门狗（服务守护/自愈）同属「无人值守自动化」入口
  { name: 'scheduled-tasks', label: '自动化', group: 'ops', component: AutomationBoard, aliases: ['watchdog'], subtitle: '计划任务按 cron 定时读取/备份/同步；看门狗展示服务状态、自愈执行器参数与事件' },
  // 实时日志与配置审计合并为一个页签：日志对所有角色开放（logs.read 全角色都有），
  // 审计分段由 SubTabPanel 按集中权限表过滤，故本页签对所有角色可见
  { name: 'logs', label: '日志与审计', group: 'logs', component: LogsBoard, aliases: ['audit-log'], subtitle: '实时日志流与配置审计（审计仅管理员可见），按时间与关键词排查' },
  // 证书签发属「网关对外身份与凭据」，归入安全入口
  { name: 'api-keys', label: '安全凭据', group: 'security', component: SecurityCredentialsBoard, aliases: ['certificates'], subtitle: 'TLS 证书：签发、查看有效期、删除与重新生成' },
]
</script>
