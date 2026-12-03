<template>
  <!-- 「常用优先」：首屏直出「数据查询」「传输与压缩」，质量治理默认折叠。 -->
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    :default-collapsed-groups="['quality']"
    fallback-tab="history"
  />
</template>

<script setup lang="ts">
/**
 * 数据流水 Hub：历史数据 / 数据压缩 / 断连续传 / 质量概览。
 * 原「数据质量」Hub 已并入本 Hub 的「质量与治理」分组：查询、传输、质量同属一条数据流水线，
 * 分两个 Hub 会让「查历史 → 看质量 → 处理退避」跨页跳转。
 *
 * 页签用横向标签栏必然换行溢出，且 el-tabs 的 lazy 是「首次激活后永久常驻」，
 * 点一遍就是多套查询/图表常驻。分组后左侧竖排不换行，切走即卸载。
 * 「快照对比」页已下线：与版本历史页的对比弹窗同源（同一对端点、同一渲染逻辑）。
 * 「导出格式」页已下线：导出选择并入历史数据页工具条，且假的 xlsx 选项不再提供。
 * 「数据插值」页已下线（W1）：插值结果只在浏览器内计算、不写回网关历史，现场拿不到
 *   任何可留存或可上行的结论。
 * 「基线对比」页已下线（W1）：基准值/阈值只存在当前浏览器的 localStorage，网关不加载
 *   也不执行，换一台电脑或网关重装即丢失，无法承担「与昨日基线对比」这个真实场景。
 *  「区间对比」「链路追踪」「采集退避」页已下线：分别属 BI 型分析、低频取证与队列排障重复，
 *   能力由历史数据、实时日志 + 报文捕获、队列排障承接。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const History = defineAsyncComponent({ loader: () => import('./pipeline/History.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DataCompression = defineAsyncComponent({ loader: () => import('./pipeline/DataCompression.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DataBuffering = defineAsyncComponent({ loader: () => import('./pipeline/DataBuffering.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DataQuality = defineAsyncComponent({ loader: () => import('./quality/DataQuality.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

// 分组沿用声明顺序，左侧导航即为 查询 → 传输 → 质量 的数据生命周期顺序
const groupLabels = { query: '数据查询', transfer: '传输与压缩', quality: '质量与治理' }

const tabs: HubTab[] = [
  { name: 'history', label: '历史数据', group: 'query', component: History, subtitle: '按点位与时间范围查询，支持降采样与聚合' },
  { name: 'data-compression', label: '数据压缩', group: 'transfer', component: DataCompression, subtitle: '按设备对比压缩前后的采集点数与压缩率，配置死区阈值和变化上传' },
  { name: 'data-buffering', label: '断连续传', group: 'transfer', component: DataBuffering, subtitle: '断网期间的队列积压、内存占用与在线设备（缓存行为由网关内核决定，本页只做观测）' },
  // 原「数据质量」Hub 的两个页签（原「质量分布」已并入通信画像，「数据清洗」已迁入协议转换）
  { name: 'data-quality', label: '质量概览', group: 'quality', component: DataQuality, subtitle: '质量等级分布、规则配置与点位实时状态' },
]
</script>