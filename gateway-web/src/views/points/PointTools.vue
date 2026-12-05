<template>
  <div class="point-tools">
    <div class="point-tools-bar">
      <el-radio-group :model-value="active" size="small" aria-label="点位工具" @update:model-value="select">
        <el-radio-button v-for="t in tabs" :key="t.name" :value="t.name">{{ t.label }}</el-radio-button>
      </el-radio-group>
      <p v-if="current?.subtitle" class="point-tools-subtitle">{{ current.subtitle }}</p>
    </div>
    <component
      :is="current.component"
      v-if="current"
      :initial-address="active === 'addr-calculator' ? initialAddress : undefined"
      :initial-slave-id="active === 'addr-calculator' ? initialSlaveId : undefined"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 点位工具：点位克隆 / 查找替换 / 地址换算 / 地址偏移。
 *
 * 四个都是「按现有点位批量生成或改写」的一次性工具，使用频率低但能力要保留。
 * 现已从独立页签收进点位清单页的右侧抽屉（`?tool=` 直达），与列表同屏：
 * 用克隆/偏移时能直接看到当前设备与点位。旧深链（?tab=point-tools&sub=xxx、
 * ?tab=addr-calculator 等）由 HubShell toolAliases 迁移为 ?tab=points&tool=xxx。
 */
import { computed, defineAsyncComponent, watch } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import { useQueryState } from '@/composables/core/useQueryState'

withDefaults(defineProps<{
  initialAddress?: string
  initialSlaveId?: number
}>(), {
  initialAddress: '',
  initialSlaveId: undefined,
})

const PointClone = defineAsyncComponent({ loader: () => import('./PointClone.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const PointFindReplace = defineAsyncComponent({ loader: () => import('./PointFindReplace.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AddrCalculator = defineAsyncComponent({ loader: () => import('./AddrCalculator.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const AddressOffset = defineAsyncComponent({ loader: () => import('./AddressOffset.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs = [
  { name: 'point-clone', label: '点位克隆', component: PointClone, subtitle: '按现有点位批量复制生成同类点位' },
  { name: 'find-replace', label: '查找替换', component: PointFindReplace, subtitle: '按名称、地址或单位查找匹配项后批量替换' },
  { name: 'addr-calculator', label: '地址换算', component: AddrCalculator, subtitle: '按 Modbus 地址与功能码换算系统地址，并输出请求报文' },
  { name: 'address-offset', label: '地址偏移', component: AddressOffset, subtitle: '对选中点位批量应用地址偏移' },
] as const

/** 工具名同步到 ?tool=，抽屉由点位清单页持有，关闭时清空 */
const tool = useQueryState('tool')

function normalize(name: unknown): string | null {
  // 旧容器名 point-tools 落到默认工具，避免地址栏残留一个不存在的工具
  if (name === 'point-tools') return 'point-clone'
  return typeof name === 'string' && tabs.some((t) => t.name === name) ? name : null
}

const active = computed(() => normalize(tool.value) ?? 'point-clone')
const current = computed(() => tabs.find((t) => t.name === active.value) ?? tabs[0])

// 旧的 point-tools 容器名迁移成具体工具，保证刷新后地址栏语义明确
watch(tool, (v) => {
  if (v === 'point-tools') tool.value = 'point-clone'
}, { immediate: true })

function select(name: string | number | boolean | undefined): void {
  if (typeof name === 'string' && name !== active.value) tool.value = name
}
</script>

<style scoped>
.point-tools-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: var(--spacing-card-gap);
}
.point-tools-subtitle {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}
</style>
