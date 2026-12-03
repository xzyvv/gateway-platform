<template>
  <SubTabPanel v-if="ready && tabs.length" :tabs="tabs" :fallback="fallback" />
  <EmptyState v-else-if="ready" description="当前平台不支持蜂窝网络与 GPIO" :image-size="60" />
</template>

<script setup lang="ts">
/**
 * 平台外设：蜂窝网络 + GPIO 控制两页合并。
 *
 * 两者都是硬件 SKU 相关能力：没有 4G/5G 模块或非 Linux 平台时，对应分段不出现。
 * 页签本身由 SystemHub 按「两者都不支持才隐藏」过滤；这里只负责分段可见性。
 */
import { computed, onMounted, ref } from 'vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'
import EmptyState from '@/components/EmptyState.vue'
import CellularStatus from './CellularStatus.vue'
import GpioControl from './GpioControl.vue'
import { getIoStatus } from '@/api/acquisition/devices'
import { getCellularStatus } from '@/api/system/network'

/** 默认按「支持」展示，探测失败（离线 / 老版本后端无该字段）时不误隐藏真实可用项 */
const gpioSupported = ref(true)
const cellularEnabled = ref(true)
/** 能力探测完成前不渲染分段，避免先显示蜂窝再被移除的闪烁与 active 段错位 */
const ready = ref(false)

const tabs = computed<SubTab[]>(() => {
  const out: SubTab[] = []
  if (cellularEnabled.value) {
    out.push({ name: 'cellular-status', label: '蜂窝网络', component: CellularStatus, subtitle: '4G/5G 模块信号、流量与拨号状态' })
  }
  if (gpioSupported.value) {
    out.push({ name: 'gpio-control', label: 'GPIO 控制', component: GpioControl, subtitle: '4 路数字输入 / 4 路数字输出（仅 Linux）' })
  }
  return out
})

const fallback = computed(() => tabs.value[0]?.name ?? 'cellular-status')

onMounted(async () => {
  const [io, cellular] = await Promise.allSettled([getIoStatus(), getCellularStatus()])
  if (io.status === 'fulfilled' && io.value.platform_supported === false) gpioSupported.value = false
  if (cellular.status === 'fulfilled' && cellular.value.enabled === false) cellularEnabled.value = false
  ready.value = true
})
</script>
