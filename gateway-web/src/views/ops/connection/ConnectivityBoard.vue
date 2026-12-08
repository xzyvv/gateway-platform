<template>
  <SubTabPanel :tabs="tabs" fallback="link-test" />
</template>

<script setup lang="ts">
/**
 * 连通与探测：连接测试 / 从站扫描 / 参数探测三段合一。
 *
 * 三段回答同一个问题的三个阶段：「链路通不通」（连接测试）→「总线上有哪些从站」
 * （从站扫描）→「这台设备的通信参数对不对」（参数探测）。后两段原先挂在
 * 「采集调试 › 从站探测」页签下，与连接测试分属两个 Hub，现场排查要来回跳页；
 * 合并到「运维监控 › 连通与探测」后同一页内分段切换。
 *
 * 旧深链 /acquisition/console?tab=slave-scan|auto-detect 由路由守卫归一化到本分段
 * （跨 Hub 迁移不能在 Hub 内用 aliases 兼容）。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const LinkTest = defineAsyncComponent({ loader: () => import('./ConnectionTest.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const SlaveScan = defineAsyncComponent({ loader: () => import('@/views/acquisition/scan/SlaveScan.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AutoDetect = defineAsyncComponent({ loader: () => import('@/views/acquisition/scan/AutoDetect.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'link-test', label: '连接测试', component: LinkTest, subtitle: '逐个测试设备采集链路与上行通道，汇总通过数、失败数与平均耗时；失败原因与处置建议逐行给出' },
  { name: 'slave-scan', label: '从站扫描', component: SlaveScan, subtitle: '按总线与地址范围扫描 1–247 从站，用于发现未知从站地址；页内可打开「从站模拟」按需工具' },
  { name: 'auto-detect', label: '参数探测', component: AutoDetect, subtitle: '对已知地址的设备逐项确认通信参数（波特率/校验位等），成功项可复制或跳转应用' },
]
</script>
