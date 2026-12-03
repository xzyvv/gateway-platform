<template>
  <SubTabPanel :tabs="tabs" fallback="register-scan" />
</template>

<script setup lang="ts">
/**
 * 寄存器扫描 + 地址占用映射：同一地址空间的两种视图，合并为一个页签。
 *
 * 扫描负责「按区间探测哪些地址有响应」，映射负责「按从站看哪些地址已被点位占用」；
 * 现场找点时两者交替使用，页内切换比来回切页签更顺。
 * 旧深链 ?tab=modbus-map 由 HubShell aliases 转到 sub=modbus-map。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const RegisterScan = defineAsyncComponent({ loader: () => import('./RegisterScan.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ModbusAddressMap = defineAsyncComponent({ loader: () => import('./ModbusAddressMap.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'register-scan', label: '寄存器扫描', component: RegisterScan, subtitle: '按总线、从站与地址区间扫描寄存器，看响应分布并生成点位建议' },
  { name: 'modbus-map', label: '地址占用', component: ModbusAddressMap, subtitle: '按总线、从站与寄存器类型看地址占用，点格子开占用详情' },
]
</script>
