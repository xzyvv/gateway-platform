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
 * 运维监控 Hub：日常诊断（采集诊断）、连通诊断（连通与探测：连接测试 / 从站扫描 / 参数探测）、
 * 健康与诊断（自诊断 / 健康报告 / 配置体检）、运行观测（总线负载 / 采集统计 / 运行指标 / 磁盘健康）。
 * 队列排障与断连续传（采集队列观测）已并入「上行转发 › 上行状态」：看积压与治积压同页。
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
const ConnectivityBoard = defineAsyncComponent({ loader: () => import('./connection/ConnectivityBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

// 分组按「先诊断 → 测连通 → 出报告」的主路径排列；运行观测收进默认折叠区
const groupLabels = {
  monitor: '日常诊断',
  connection: '连通诊断',
  reliability: '健康与诊断',
  advanced: '运行观测与明细',
}

const tabs: HubTab[] = [
  { name: 'task-diagnosis', label: '采集诊断', group: 'monitor', component: TaskDiagnosis, subtitle: '点位级诊断：这个点位为什么读不到 / 变慢，按诊断项给出真实结果、状态与处理建议；只想主动读一次或写值请到「采集调试 › 点位读写」' },
  // R9：连接测试与原「采集调试 › 从站探测」合并为页内三段（连接测试 / 从站扫描 / 参数探测）
  { name: 'connection-test', label: '连通与探测', group: 'connection', component: ConnectivityBoard, subtitle: '先测链路与上行通道是否连通，再按总线扫描从站、对已知地址逐项确认通信参数；原始帧请用「采集 › 报文调试 › 报文捕获」' },
  // 自诊断 / 健康报告 / 配置体检三页合并：同一排查动线的连续三步
  { name: 'gateway-diag', label: '健康诊断', group: 'reliability', component: HealthDiagnosis, aliases: ['health-report', 'config-health'], subtitle: '自诊断、健康报告与配置体检：硬件与网络状态 → 综合结论 → 配置风险' },
  // 总线负载 / 采集统计 / 运行指标 / 磁盘健康合并：同一批观测数据与同一台网关资源
  // 「断连续传」已移出：采集队列观测与队列处置并入「上行转发 › 上行状态」同页
  { name: 'bus-load', label: '运行观测', group: 'advanced', component: RunObserve, aliases: ['stats-report', 'metrics-dashboard', 'disk-health'], subtitle: '总线负载、采集统计、运行指标与磁盘健康的分层视图；采集队列积压与断连续传见「上行转发 › 上行状态」' },
]
</script>
