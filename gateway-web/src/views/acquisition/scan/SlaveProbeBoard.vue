<template>
  <SubTabPanel :tabs="tabs" fallback="slave-scan" />
</template>

<script setup lang="ts">
/**
 * 从站探测：从站扫描 + 参数探测两页合并。
 *
 * 同一动线的两个互补动作：不知道地址 → 从站扫描；已知地址 → 参数探测。
 * 两页原本已在文案里互相指路，合并后省掉一次左栏切换。
 * 旧深链 ?tab=auto-detect 由 HubShell aliases 转到 sub=auto-detect。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const SlaveScan = defineAsyncComponent({ loader: () => import('./SlaveScan.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AutoDetect = defineAsyncComponent({ loader: () => import('./AutoDetect.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'slave-scan', label: '从站扫描', component: SlaveScan, subtitle: '按总线与地址范围扫描 1–247 从站，用于发现未知从站地址；页内可打开「从站模拟」按需工具' },
  { name: 'auto-detect', label: '参数探测', component: AutoDetect, subtitle: '对已知地址的设备逐项确认通信参数（波特率/校验位等），成功项可复制或跳转应用' },
]
</script>
