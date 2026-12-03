<template>
  <!-- 常用优先：首屏直出日常诊断、连通测试与健康诊断；运行观测与明细默认折叠。 -->
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    :default-collapsed-groups="['advanced']"
    fallback-tab="task-diagnosis"
  />
</template>

<script setup lang="ts">
/**
 * 运维监控 Hub：日常诊断（采集诊断 / 队列排障）、连通诊断（连接测试）、
 * 健康与诊断（自诊断 / 健康报告 / 配置体检）、运行观测（总线负载 / 采集统计 / 运行指标）、
 * 时序分析（采集甘特图）、资源（磁盘健康）。
 *
 * 原「性能监控 / 链路诊断 / 健康巡检」三个 Hub 已合并：三者的排查动线是
 * 「看负载 → 测连通 → 查自诊断 → 出健康报告」，分散在三个入口只会让现场反复跳页。
 *
 * 计划任务只在「系统 → 计划任务」保留唯一入口（同一组件挂两处会让用户以为有两套任务）。
 * 页签若用横向标签栏必然换行溢出，且 el-tabs 的 lazy 是「首次激活后永久常驻」，
 * 点一遍就是多套轮询/图表/定时器常驻。分组后左侧竖排不换行，切走即卸载。
 *
 * 「性能压测」页已下线：压测依赖外挂施压端，网关侧只能做被动观测，
 * 仓库内已有 gateway-core/scripts/perf_baseline.py + nightly-load CI 承担该职责。
 * 「波形观测」页已下线（W1）：它对同一批 /api/devices/point-quality 历史点在前端二次绘图，
 * 与「运行总览 › 实时数据」的趋势图同源；实时数据页还多提供值/质量/收藏筛选。
 * 原「链路诊断」Hub 的总线抓包 / 时延分析 / 异常码速查已并入其它页或下线（见历史提交）。
 * 原「健康巡检」Hub 的「实时订阅」「MTBF」两页已下线：前者只暴露常量性指标，
 * 后者统计口径是调度器内存态、重启即清零，可靠性判断以「健康报告」的分级处置为准。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const HealthDiagnosis = defineAsyncComponent({ loader: () => import('./health/HealthDiagnosis.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const RunObserve = defineAsyncComponent({ loader: () => import('./performance/RunObserve.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const TaskDiagnosis = defineAsyncComponent({ loader: () => import('./performance/TaskDiagnosis.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const QueueTriage = defineAsyncComponent({ loader: () => import('./queue/QueueTriage.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const GanttChart = defineAsyncComponent({ loader: () => import('./performance/GanttChart.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConnectionTest = defineAsyncComponent({ loader: () => import('./connection/ConnectionTest.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DiskHealthChart = defineAsyncComponent({ loader: () => import('./health/DiskHealthChart.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

// 分组按「先诊断 → 测连通 → 出报告」的主路径排列；运行观测收进默认折叠区
const groupLabels = {
  monitor: '日常诊断',
  connection: '连通诊断',
  reliability: '健康与诊断',
  advanced: '运行观测与明细',
}

const tabs: HubTab[] = [
  { name: 'task-diagnosis', label: '采集诊断', group: 'monitor', component: TaskDiagnosis, subtitle: '选择点位运行诊断，按诊断项查看真实诊断结果、状态与处理建议' },
  // R5：模拟消费者从系统域迁入此处，与队列长度指标同一排查动线（先看积压，再用兜底消费者消歧）
  { name: 'queue-triage', label: '队列排障', group: 'monitor', component: QueueTriage, subtitle: '上行队列积压排查：查看兜底消费者运行态与消费指标，无 MQTT 通道时可启动模拟消费者排空队列' },
  { name: 'connection-test', label: '连接测试', group: 'connection', component: ConnectionTest, subtitle: '逐个测试设备采集链路与上行通道，汇总通过数、失败数与平均耗时；原始帧请用「采集 › 报文调试 › 报文捕获」，失败原因可在页内「异常码速查」对照' },
  // 自诊断 / 健康报告 / 配置体检三页合并：同一排查动线的连续三步
  { name: 'gateway-diag', label: '健康诊断', group: 'reliability', component: HealthDiagnosis, aliases: ['health-report', 'config-health'], subtitle: '自诊断、健康报告与配置体检：硬件与网络状态 → 综合结论 → 配置风险' },
  // 总线负载 / 采集统计 / 运行指标三页合并：同一批观测数据的不同粒度
  { name: 'bus-load', label: '运行观测', group: 'advanced', component: RunObserve, aliases: ['stats-report', 'metrics-dashboard'], subtitle: '总线负载、采集统计与运行指标的分层视图' },
  { name: 'gantt-chart', label: '采集甘特图', group: 'advanced', component: GanttChart, subtitle: '10秒窗口内各设备采集任务时序，标出时间冲突与总线负载建议' },
  { name: 'disk-health', label: '磁盘健康', group: 'advanced', component: DiskHealthChart, subtitle: '剩余空间、采样点数与危险阈值趋势' },
]
</script>
