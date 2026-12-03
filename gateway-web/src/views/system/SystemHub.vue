<template>
  <!-- 常用优先：首屏直出网关信息、计划任务、固件升级、实时日志与安全凭据；
       看门狗、Webhook、平台相关页与低频运维项统一收进「高级与低频」并默认折叠。
       其中蜂窝网络 / GPIO 会在探测到平台无对应能力时整页隐藏（W1-3）。 -->
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    :default-collapsed-groups="['advanced']"
    fallback-tab="overview"
  />
</template>

<script setup lang="ts">
/** 系统 Hub：按「运维 / 日志 / 安全 / 高级」四类语义归组。
 *  - 运维（ops）：网关信息、自动化（计划任务 + 看门狗）、固件升级；
 *  - 日志（logs）：实时日志、日志归档；
 *  - 安全（security）：安全凭据（API 密钥 + 证书签发）、配置审计；
 *  - 高级（advanced）：平台外设（蜂窝网络 + GPIO，默认收起，两者都不支持时整页隐藏）。
 *  R4：限流规则从「API 密钥」页内卡片收进「高级」分组——现场网关多为局域网直连，
 *  限流属低频配置，不该占一级安全入口；保留全部能力，仅调整入口层级。
 *  R5：原「模拟消费者」页签已迁至「运维监控 › 队列排障」，系统域不再保留该入口。
 *  固件升级 / 证书签发原为「固件与证书」独立 Hub，已并入本 Hub 归并同域功能。
 *  原「运行日志」Hub（实时日志 / 日志归档 / 配置审计）已并入本 Hub：三者同属系统域，
 *  与网关信息一起构成「出了事从哪看」的同一条动线。
 *  「帮助」页已下线：页面内容为硬编码常量，文档迁至文档站（F-15）。
 *  「用户与角色」页已下线（W1）：本网关是单 token 模型，后端 role_id / lastLoginAt 不参与
 *  任何鉴权判定，页面上建的账号登录时不会被校验。A8 起后端 `/api/users` 路由组也已删除，
 *  避免「登记了账号却不生效」的误导。
 *
 * 权限口径：路由不再整体限管理员（否则非管理员会连日志页都进不来），
 * 改由页签级 requireAdmin 承接——运维项与安全项仅管理员可见，
 * 日志项对所有角色开放（所有角色均有 logs.read）。
 */
import { defineAsyncComponent, computed, onMounted, ref } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'
import { getIoStatus } from '@/api/acquisition/devices'
import { getCellularStatus } from '@/api/system/network'

const SystemOverview = defineAsyncComponent({ loader: () => import('./overview/SystemOverview.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AutomationBoard = defineAsyncComponent({ loader: () => import('./maintenance/AutomationBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const PlatformPeripheralsBoard = defineAsyncComponent({ loader: () => import('./maintenance/PlatformPeripheralsBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const Ota = defineAsyncComponent({ loader: () => import('./certs/Ota.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const SecurityCredentialsBoard = defineAsyncComponent({ loader: () => import('./access/SecurityCredentialsBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const Logs = defineAsyncComponent({ loader: () => import('./logs/Logs.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigAuditLog = defineAsyncComponent({ loader: () => import('./logs/ConfigAuditLog.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const groupLabels = { ops: '运维', logs: '日志', security: '安全', advanced: '高级与低频' }

/**
 * 平台能力探测（W1）：GPIO 与蜂窝网络是硬件相关页，当前平台不具备时整页隐藏，
 * 避免现场用户点进去只看到「不支持」的空壳。
 * 默认按「支持」展示——探测失败（离线 / 老版本后端无该字段）时不能误隐藏真实可用的页，
 * 只有后端明确返回「不支持 / 未启用」才收敛。
 */
const gpioSupported = ref(true)
const cellularEnabled = ref(true)

const allTabs: HubTab[] = [
  { name: 'overview', label: '网关信息', group: 'ops', requireAdmin: true, component: SystemOverview, subtitle: '版本与资源占用、组件健康、NTP 同步、Webhook、登录会话与诊断报告' },
  // 计划任务（cron 自动动作）与看门狗（服务守护/自愈）同属「无人值守自动化」入口
  { name: 'scheduled-tasks', label: '自动化', group: 'ops', requireAdmin: true, component: AutomationBoard, aliases: ['watchdog'], subtitle: '计划任务按 cron 定时读取/备份/同步；看门狗展示服务状态、自愈执行器参数与事件' },
  { name: 'ota', label: '固件升级', group: 'ops', requireAdmin: true, component: Ota, subtitle: '上传固件包并执行在线升级或回滚' },
  // 日志对所有角色开放（logs.read 全角色都有），不设 requireAdmin
  { name: 'logs', label: '实时日志', group: 'logs', component: Logs, subtitle: '实时日志流、级别与关键词过滤、诊断命令执行' },
  // API 密钥与证书同属「网关对外身份与凭据」，合并为一个安全入口
  { name: 'api-keys', label: '安全凭据', group: 'security', requireAdmin: true, component: SecurityCredentialsBoard, aliases: ['certificates'], subtitle: 'API 密钥与 TLS 证书：签发、查看权限/有效期、删除与重新生成' },
  { name: 'audit-log', label: '配置审计', group: 'security', requireAdmin: true, component: ConfigAuditLog, subtitle: '记录配置变更的时间、来源、操作对象与详情' },
  // 蜂窝网络与 GPIO 都是硬件 SKU 能力，合并为一页；两者都不支持时整页隐藏
  { name: 'peripherals', label: '平台外设', group: 'advanced', requireAdmin: true, component: PlatformPeripheralsBoard, aliases: ['cellular-status', 'gpio-control'], subtitle: '4G/5G 模块信号、流量与拨号状态，以及 4 路数字输入 / 4 路数字输出（按硬件能力显示）' },
]

const tabs = computed<HubTab[]>(() =>
  allTabs.filter((t) => {
    if (t.name === 'peripherals') return gpioSupported.value || cellularEnabled.value
    return true
  }),
)

onMounted(async () => {
  const [io, cellular] = await Promise.allSettled([getIoStatus(), getCellularStatus()])
  if (io.status === 'fulfilled' && io.value.platform_supported === false) gpioSupported.value = false
  if (cellular.status === 'fulfilled' && cellular.value.enabled === false) cellularEnabled.value = false
})
</script>
