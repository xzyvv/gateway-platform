<template>
  <div class="batch-grid-wrap" @paste="onPaste">
    <table class="batch-grid" :class="{ 'is-compact': compact }">
      <thead>
        <tr>
          <th class="row-state-col">行 / 回执</th>
          <th v-for="spec in columns" :key="spec.column" :class="{ 'required-col': spec.required }">
            {{ spec.column }}
          </th>
          <th class="row-actions-col">操作</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="(row, index) in rows"
          :key="row.key"
          :class="{
            'row-deleted': row.deleted,
            'row-invalid': errorsByRow.get(row.key)?.size,
          }"
        >
          <td class="row-state-col">
            <span class="row-index">{{ row.sourceLine ?? index + 1 }}</span>
            <el-tag size="small" :type="row.mode === 'add' ? 'success' : 'info'" effect="plain">
              {{ row.deleted ? '删除' : row.mode === 'add' ? '新增' : '修改' }}
            </el-tag>
            <div
              v-if="receipts?.get(row.key)"
              class="row-receipt"
              :class="`receipt-${receipts.get(row.key)?.status}`"
              :title="receipts.get(row.key)?.message"
            >
              {{ receiptLabel(receipts.get(row.key)?.status) }}
            </div>
          </td>
          <td v-for="spec in columns" :key="spec.column">
            <input
              :value="row.cells[spec.column] ?? ''"
              class="cell-input"
              :class="{ 'cell-invalid': errorsByRow.get(row.key)?.has(spec.column) }"
              :disabled="row.deleted || disabled"
              :aria-label="`第 ${row.sourceLine ?? index + 1} 行 ${spec.column}`"
              :title="cellError(row.key, spec.column)"
              @input="onCellInput(row.key, spec.column, $event)"
            />
            <div v-if="cellError(row.key, spec.column)" class="cell-error">
              {{ cellError(row.key, spec.column) }}
            </div>
          </td>
          <td class="row-actions-col">
            <el-button
              v-if="row.mode === 'update'"
              link
              :type="row.deleted ? 'primary' : 'danger'"
              size="small"
              :disabled="disabled"
              @click="emit('toggle-delete', row.key)"
            >
              {{ row.deleted ? '恢复' : '删除' }}
            </el-button>
            <el-button v-else link danger size="small" :disabled="disabled" @click="emit('remove', row.key)">
              移除
            </el-button>
          </td>
        </tr>
        <tr v-if="rows.length === 0">
          <td :colspan="columns.length + 2" class="empty-cell">暂无待编辑行，可新增空白行、粘贴表格或按地址序列生成。</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<script setup lang="ts">
import { POINT_BATCH_GRID_COLUMNS } from './pointBatchGrid'
import type { PointBatchRow, RowApplyReceipt } from './pointBatchGrid'

const props = withDefaults(defineProps<{
  rows: PointBatchRow[]
  errorsByRow: Map<string, Map<string, string>>
  columns?: typeof POINT_BATCH_GRID_COLUMNS
  receipts?: Map<string, RowApplyReceipt>
  disabled?: boolean
  compact?: boolean
}>(), {
  columns: () => POINT_BATCH_GRID_COLUMNS,
  receipts: undefined,
  disabled: false,
  compact: false,
})

const emit = defineEmits<{
  edit: [rowKey: string, column: string, value: string]
  remove: [rowKey: string]
  'toggle-delete': [rowKey: string]
  'paste-table': [text: string]
}>()

function onCellInput(rowKey: string, column: string, event: Event): void {
  emit('edit', rowKey, column, (event.target as HTMLInputElement).value)
}

function onPaste(event: ClipboardEvent): void {
  if (props.disabled) return
  const text = event.clipboardData?.getData('text/plain') ?? ''
  // 单格文本不拦截；Excel 区域或多行内容交给批量解析，避免把整段 TSV 塞进一个 input。
  if (!text.includes('\t') && !/[\r\n]/.test(text)) return
  event.preventDefault()
  emit('paste-table', text)
}

function cellError(rowKey: string, column: string): string {
  return props.errorsByRow.get(rowKey)?.get(column) ?? ''
}

function receiptLabel(status: RowApplyReceipt['status'] | undefined): string {
  if (status === 'verified') return '已核对'
  if (status === 'mismatch') return '需复核'
  return '待核对'
}
</script>

<script lang="ts">
export default { name: 'PointBatchGrid' }
</script>

<style scoped>
.batch-grid-wrap {
  overflow: auto;
  max-height: min(56vh, 560px);
  border: 1px solid var(--border-lighter);
  border-radius: var(--radius-small);
  background: var(--bg-card);
}
.batch-grid {
  border-collapse: separate;
  border-spacing: 0;
  width: max-content;
  min-width: 100%;
  font-size: 0.75rem;
}
.batch-grid th,
.batch-grid td {
  padding: 4px 6px;
  border-right: 1px solid var(--border-lighter);
  border-bottom: 1px solid var(--border-lighter);
  vertical-align: top;
}
.batch-grid th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-fill);
  color: var(--text-secondary);
  font-weight: 600;
  white-space: nowrap;
  text-align: left;
}
.batch-grid tr:last-child td { border-bottom: 0; }
.batch-grid th:last-child,
.batch-grid td:last-child { border-right: 0; }
.required-col { color: var(--text-danger); }
.row-state-col {
  position: sticky;
  left: 0;
  z-index: 1;
  min-width: 82px;
  background: var(--bg-card);
  white-space: nowrap;
}
.batch-grid th.row-state-col { z-index: 3; background: var(--bg-fill); }
.row-index { display: inline-block; min-width: 24px; color: var(--text-secondary); }
.row-receipt { margin-top: 3px; font-size: 0.6875rem; white-space: nowrap; }
.receipt-verified { color: var(--text-success); }
.receipt-pending { color: var(--text-secondary); }
.receipt-mismatch { color: var(--text-danger); font-weight: 600; }
.row-actions-col { position: sticky; right: 0; background: var(--bg-card); min-width: 54px; }
.batch-grid th.row-actions-col { z-index: 3; background: var(--bg-fill); }
.cell-input {
  width: 112px;
  height: 28px;
  padding: 2px 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-small);
  background: transparent;
  color: var(--text-primary);
  font: inherit;
}
.cell-input:focus {
  outline: none;
  border-color: var(--color-primary);
  background: var(--bg-card);
}
.cell-input:hover { border-color: var(--border-base); }
.cell-invalid {
  border-color: var(--color-danger);
  background: var(--color-danger-bg);
}
.cell-error {
  max-width: 140px;
  margin-top: 2px;
  color: var(--text-danger);
  line-height: 1.35;
  white-space: normal;
}
.row-deleted td { background: var(--bg-fill); opacity: 0.62; }
.row-deleted .row-actions-col { opacity: 1; }
.row-invalid .row-state-col .row-index { color: var(--text-danger); font-weight: 700; }
.empty-cell { padding: 32px 16px !important; text-align: center; color: var(--text-secondary); }
.is-compact .cell-input { width: 96px; }
</style>
