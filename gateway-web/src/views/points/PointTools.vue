<template>
  <div class="point-tools">
    <p class="point-tools-subtitle">按 Modbus 地址与功能码换算系统地址，并输出请求报文</p>
    <AddrCalculator :initial-address="initialAddress" :initial-slave-id="initialSlaveId" />
  </div>
</template>

<script setup lang="ts">
/**
 * 地址换算。
 *
 * R10：克隆 / 查找替换 / 地址偏移已并入统一的「批量」面板（PointBatchDrawer），
 * 这里只剩换算这一个只读计算器——它不改点位数据，不属于批量能力。
 * 入口仍由点位清单页持有（?tool=addr-calculator 直达）。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'

withDefaults(defineProps<{
  initialAddress?: string
  initialSlaveId?: number
}>(), {
  initialAddress: '',
  initialSlaveId: undefined,
})

const AddrCalculator = defineAsyncComponent({ loader: () => import('./AddrCalculator.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
</script>

<style scoped>
.point-tools-subtitle {
  margin: 0 0 var(--spacing-card-gap);
  font-size: 0.8125rem;
  color: var(--text-secondary);
}
</style>
