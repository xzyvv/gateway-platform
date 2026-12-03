<template>
  <SubTabPanel :tabs="tabs" fallback="config-io" />
</template>

<script setup lang="ts">
/**
 * 导入导出 + 片段导入：同属「把配置搬进来/搬出去」，合并为一个入口。
 *
 * 整份导入与工程文件导入会覆盖较大范围；片段导入只按主键合并变更节。
 * 页签内分段保留两种粒度，旧深链 ?tab=fragment-import 由 HubShell aliases 转分段。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const ConfigIo = defineAsyncComponent({ loader: () => import('./ConfigIo.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigFragmentImport = defineAsyncComponent({ loader: () => import('./ConfigFragmentImport.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'config-io', label: '整份配置与工程文件', component: ConfigIo, subtitle: '导入导出完整配置，以及总线、上行通道、变量映射工程文件' },
  { name: 'fragment-import', label: '片段导入', component: ConfigFragmentImport, subtitle: '粘贴或上传配置片段，按主键合并进当前配置，其余节原样保留' },
]
</script>
