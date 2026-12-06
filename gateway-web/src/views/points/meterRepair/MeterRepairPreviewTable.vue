<template>
  <div class="repair-table-section">
    <p class="repair-page-summary" aria-live="polite">
      筛选命中 {{ items.length }} 项，当前第 {{ page }} / {{ pageCount }} 页，每页 {{ pageSize }} 项；
      已跨页勾选 {{ selectedCount }} 项。
    </p>
    <DataTable
      ref="tableRef"
      :data="pagedItems"
      :columns="columns"
      :row-key="rowKey"
      :virtual="false"
      :max-height="440"
      selectable
      preserve-selection
      :row-selectable="isSelectable"
      :page="page"
      :page-size="pageSize"
      :page-sizes="[20, 50, 100, 200]"
      :total="items.length"
      caption="表计地址修复候选预览"
      empty-text="当前设备/筛选条件下没有记录"
      @update:page="onPageChange"
      @update:page-size="onPageSizeChange"
      @selection-change="onSelectionChange"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, h, ref, watch } from 'vue'
import { ElTag } from 'element-plus'
import DataTable, { type ColumnDef } from '@/components/DataTable.vue'
import type { MeterRepairItem } from './meterAddressRepair'

const props = defineProps<{
  /** 已应用设备/人工核对筛选的完整结果；分页只切片，不再次扫描或过滤。 */
  items: MeterRepairItem[]
  selectedCount: number
  isSelectable: (item: MeterRepairItem) => boolean
}>()

const emit = defineEmits<{
  /** 当前完整选中行；父组件以 DataTable 的跨页保留结果为准。 */
  selectionChange: [items: MeterRepairItem[]]
}>()

const page = ref(1)
const pageSize = ref(50)
const pageCount = computed(() => Math.max(1, Math.ceil(props.items.length / pageSize.value)))
const pagedItems = computed(() => {
  const start = (page.value - 1) * pageSize.value
  return props.items.slice(start, start + pageSize.value)
})

const columns: ColumnDef<MeterRepairItem>[] = [
  {
    key: 'point', title: '点位 / 设备', minWidth: 180, ellipsis: false,
    cell: (item) => h('div', [
      h('div', { class: 'point-name' }, item.pointName),
      h('div', { class: 'point-mono' }, item.pointId),
      h('div', { class: 'point-muted' }, `${item.deviceName} · ${item.protocol}`),
    ]),
  },
  { key: 'currentAddress', title: '当前 address', width: 135, mono: true,
    cell: (item) => item.currentAddress || '—' },
  { key: 'deviceAddress', title: '设备通信地址（纠正值）', width: 175, mono: true,
    cell: (item) => item.deviceAddress || '未知，不能自动纠正' },
  { key: 'inferredDataId', title: '推断 data_id', width: 145, mono: true,
    cell: (item) => item.inferredDataId || '无法推断' },
  {
    key: 'reason', title: '结论与原因', minWidth: 260, ellipsis: false,
    cell: (item) => h('div', [
      h(ElTag, {
        type: item.status === 'ready' ? 'success' : 'danger',
        size: 'small', effect: 'plain',
      }, () => item.status === 'ready' ? '可勾选修复' : '需人工核对'),
      h('div', { class: 'repair-reason' }, item.reason),
    ]),
  },
]

function rowKey(item: MeterRepairItem): string {
  return item.key
}

function onPageChange(next: number): void {
  page.value = next
}

function onPageSizeChange(next: number): void {
  pageSize.value = next
  page.value = 1
}

function onSelectionChange(rows: MeterRepairItem[]): void {
  emit('selectionChange', rows)
}

function clearSelection(): void {
  tableRef.value?.clearSelection()
}

function setSelectedRows(rows: MeterRepairItem[]): void {
  tableRef.value?.setSelectedRows(rows)
}

const tableRef = ref<{
  clearSelection: () => void
  setSelectedRows: (rows: MeterRepairItem[]) => void
} | null>(null)

defineExpose({ clearSelection, setSelectedRows })

// 新扫描、设备或人工核对筛选都会产生新的 items 数组：回到第一页，避免停留在空页。
watch(() => props.items, () => { page.value = 1 })
watch(pageCount, (count) => {
  if (page.value > count) page.value = count
})
</script>

<style scoped>
.repair-table-section { min-width: 0; }
.repair-page-summary {
  margin: 0 0 8px;
  color: var(--text-secondary);
  font-size: 0.75rem;
  line-height: 1.5;
}
.point-mono {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
  overflow-wrap: anywhere;
}
.point-name { color: var(--text-primary); font-weight: 600; }
.point-muted { color: var(--text-secondary); margin-top: 3px; }
.repair-reason {
  max-width: 390px;
  margin-top: 6px;
  color: var(--text-secondary);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
:deep(.el-table .cell) {
  /* 长原因在单元格内换行，而不是把整张表撑到数千像素宽。 */
  white-space: normal;
  overflow-wrap: anywhere;
}
:deep(.el-table) {
  max-width: 100%;
}
:deep(.table-pager) {
  overflow-x: auto;
}
:deep(.table-pager .el-pagination) {
  flex-wrap: wrap;
  row-gap: 8px;
  justify-content: flex-end;
}
</style>
