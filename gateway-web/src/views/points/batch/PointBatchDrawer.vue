<template>
  <el-drawer
    v-model="visible"
    title="批量"
    :size="DRAWER_SIZE_LG"
    :close-on-click-modal="false"
    destroy-on-close
  >
    <!-- R10：7 个批量入口（工具栏 / 更多下拉 / 工具抽屉 / 导入抽屉）收敛为单一入口 + 页内分段 -->
    <div class="batch-seg-bar">
      <el-radio-group v-model="segment" size="small" aria-label="批量能力">
        <el-radio-button v-for="s in SEGMENTS" :key="s.name" :value="s.name">{{ s.label }}</el-radio-button>
      </el-radio-group>
      <p class="batch-seg-subtitle">{{ current.subtitle }}</p>
    </div>

    <!-- 粘贴 / 序列：同一个批量表格，只是默认展开的录入面板不同 -->
    <PointBatchEditDrawer
      v-if="segment === 'paste' || segment === 'sequence'"
      embedded
      mode="generate"
      :model-value="true"
      :initial-panel="segment"
      :points="points"
      :devices="devices"
      :selected-device="selectedDevice"
      @submitted="emit('submitted')"
    />
    <PointImportBranch v-else-if="segment === 'csv'" embedded @imported="emit('imported', $event)" />
    <div v-else-if="segment === 'point-clone'" class="clone-seg">
      <PointClone />
      <div class="clone-seg-extra">
        <span>只需要复制到当前这一台设备？</span>
        <el-button size="small" @click="copyVisible = true">从其他设备复制到本设备</el-button>
      </div>
      <PointsCopyDialog
        v-model="copyVisible"
        :devices="devices"
        :selected-device="selectedDevice"
        :selected-device-name="selectedDeviceName"
        :points="points"
        @copied="emit('imported', 0)"
      />
    </div>
    <PointFindReplace v-else-if="segment === 'find-replace'" />
    <AddressOffset v-else-if="segment === 'address-offset'" />
    <MeterAddressRepairDrawer
      v-else-if="segment === 'meter-repair'"
      embedded
      :model-value="true"
      :devices="devices"
      :points="points"
      @repaired="emit('repaired')"
    />
  </el-drawer>
</template>

<script setup lang="ts">
/**
 * 批量能力统一入口。
 *
 * R10 之前 7 个批量能力散落在工具栏按钮、「更多」下拉、工具抽屉与导入抽屉里，
 * 用户要先猜「这个能力在哪个抽屉」；现在只有「批量」一个入口，能力按页内分段排列：
 * 粘贴 / 序列 / CSV / 克隆 / 查找替换 / 偏移 / 表计修复。
 *
 * 分段名与历史 ?tool= 深链保持一致（point-clone / find-replace / address-offset），
 * 旧书签与导航索引不需要改地址即可落到对应分段。
 */
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { useDialogVisible } from '@/composables/core/useDialogVisible'
import type { DeviceConfig, PointConfig } from '@/api/types'
import PointBatchEditDrawer from '../batchEdit/PointBatchEditDrawer.vue'
import PointImportBranch from '@/views/devices/batchImport/PointImportBranch.vue'
import MeterAddressRepairDrawer from '../meterRepair/MeterAddressRepairDrawer.vue'
import PointsCopyDialog from '../dialogs/PointsCopyDialog.vue'

// 三个工具是纯函数式面板（无副作用的挂载开销），按需异步加载即可
const PointClone = defineAsyncComponent(() => import('../PointClone.vue'))
const PointFindReplace = defineAsyncComponent(() => import('../PointFindReplace.vue'))
const AddressOffset = defineAsyncComponent(() => import('../AddressOffset.vue'))

interface Segment {
  name: string
  label: string
  subtitle: string
}

const SEGMENTS: Segment[] = [
  { name: 'paste', label: '粘贴', subtitle: '粘贴 Excel / CSV 区域，逐格校验后一次提交。' },
  { name: 'sequence', label: '序列', subtitle: '按 Modbus 地址序列批量生成点位行，再逐格校验提交。' },
  { name: 'csv', label: 'CSV', subtitle: '上传 CSV 或粘贴 JSON，校验预览后整批导入。' },
  { name: 'point-clone', label: '克隆', subtitle: '按现有点位批量克隆到多台设备；也可从其他设备复制到本设备。' },
  { name: 'find-replace', label: '查找替换', subtitle: '按名称、地址或单位查找匹配项后批量替换。' },
  { name: 'address-offset', label: '偏移', subtitle: '对选中点位批量应用地址偏移。' },
  { name: 'meter-repair', label: '表计修复', subtitle: '扫描并修复 DLT645 / CJT188 中 data_id 为空的误存地址。' },
]

const props = withDefaults(defineProps<{
  modelValue: boolean
  /** 当前清单的点位（粘贴 / 序列 / CSV / 克隆共用） */
  points?: PointConfig[]
  devices?: DeviceConfig[]
  selectedDevice?: string
  selectedDeviceName?: string
  /** 宿主指定的初始分段（?tool= 深链或向导续接场景） */
  initialSegment?: string
}>(), {
  points: () => [],
  devices: () => [],
  selectedDevice: '',
  selectedDeviceName: '',
  initialSegment: '',
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  /** 批量表格提交成功（新增 / 修改 / 删除） */
  (e: 'submitted'): void
  /** CSV 导入或跨设备复制完成 */
  (e: 'imported', count: number): void
  /** 表计地址修复写回成功 */
  (e: 'repaired'): void
}>()

const visible = useDialogVisible(props, emit)

function normalize(raw: string): string {
  if (SEGMENTS.some((s) => s.name === raw)) return raw
  // 旧「点位工具」抽屉的默认页签是克隆，落到克隆分段而不是报错
  if (raw === 'point-tools') return 'point-clone'
  return 'paste'
}

const segment = ref(normalize(props.initialSegment))
const copyVisible = ref(false)
const current = computed(() => SEGMENTS.find((s) => s.name === segment.value) ?? SEGMENTS[0]!)

watch(() => props.initialSegment, (raw) => {
  segment.value = normalize(raw)
})
</script>

<style scoped>
.batch-seg-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 12px;
}

.batch-seg-subtitle {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.clone-seg {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.clone-seg-extra {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}
</style>
