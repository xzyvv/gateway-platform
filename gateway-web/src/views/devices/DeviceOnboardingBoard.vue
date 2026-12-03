<template>
  <SubTabPanel :tabs="tabs" fallback="batch-import" />
</template>

<script setup lang="ts">
/**
 * 批量接入：批量导入 + 设备发现两页合并。
 *
 * 两者都是建站期「一次写入多台设备/点位」的动作：已有清单走 CSV/JSON 导入，
 * 现场未知设备走总线扫描发现。合并后共用同一入口，旧 ?tab=discover-wizard 由 aliases 转入。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const BatchImport = defineAsyncComponent({ loader: () => import('./DeviceBatchImport.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DiscoverWizard = defineAsyncComponent({ loader: () => import('./DeviceDiscovery.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'batch-import', label: '批量导入', component: BatchImport, subtitle: '可批量导入设备或点位：下载 CSV 模板上传校验（点位另支持粘贴 JSON），确认后批量写入网关配置' },
  { name: 'discover-wizard', label: '设备发现', component: DiscoverWizard, subtitle: '按总线与扫描范围查找设备，批量导入设备清单' },
]
</script>
