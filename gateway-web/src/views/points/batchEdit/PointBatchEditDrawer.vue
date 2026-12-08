<template>
  <!--
    R10：批量能力收敛为单一「批量」入口后，本组件作为「粘贴 / 序列」两段的内嵌主体
    （embedded=true 时不再自带抽屉外壳，由批量面板统一提供）。非内嵌时保持原抽屉形态。
  -->
  <component
    :is="embedded ? 'div' : ElDrawer"
    v-if="embedded || visible"
    :model-value="visible"
    v-bind="embedded ? { class: 'batch-embed' } : drawerProps"
    @update:model-value="visible = $event"
    @closed="onClosed"
  >
    <el-alert
      type="info"
      :closable="false"
      show-icon
      class="batch-info"
      title="逐格校验通过后，一次提交新增、修改和删除；网关只保存并热重载一次。"
      description="后端返回逐项 accepted / skipped / error：被跳过或拒绝的条目不会写入，接受的条目整批一次保存、保存失败则整批不生效。提交后会重新加载清单逐行核对。"
    />
    <el-alert
      v-if="preflightWarning"
      type="warning"
      :closable="false"
      show-icon
      class="batch-info"
      :title="preflightWarning"
    />

    <div class="batch-toolbar">
      <el-button size="small" @click="addBlankRow">新增空白行</el-button>
      <el-button size="small" @click="pasteVisible = !pasteVisible">
        {{ pasteVisible ? '收起粘贴' : '粘贴 Excel / CSV' }}
      </el-button>
      <el-button v-if="isModbus" size="small" @click="sequenceVisible = !sequenceVisible">按地址序列生成</el-button>
      <el-checkbox v-model="onlyChanged" size="small">只看变更</el-checkbox>
      <el-checkbox v-model="onlyErrors" size="small">只看错误</el-checkbox>
      <span class="toolbar-spacer" />
      <el-tag type="success" effect="plain" size="small">新增 {{ validation.addCount }}</el-tag>
      <el-tag type="warning" effect="plain" size="small">修改 {{ validation.updateCount }}</el-tag>
      <el-tag type="danger" effect="plain" size="small">删除 {{ validation.deleteCount }}</el-tag>
      <el-tag :type="validation.errorCount ? 'danger' : 'info'" effect="plain" size="small">
        {{ validation.errorCount ? `${validation.invalidRowCount} 行 / ${validation.errorCount} 个错误` : '校验通过' }}
      </el-tag>
    </div>

    <div v-if="pasteVisible" class="paste-panel">
      <el-input
        v-model="pasteText"
        type="textarea"
        aria-label="粘贴 Excel 或 CSV 点位数据"
        :rows="5"
        placeholder="直接粘贴 Excel 区域（Tab 分隔）或 CSV 文本。支持 id、name、device_id、bus、protocol、address、data_id、slave_id 等表头；无表头时按常用列顺序识别。"
      />
      <div class="paste-actions">
        <span class="paste-hint">已存在的 id 自动转为更新行；新 id 作为新增行。空值是否清空由 pointFields 字段口径决定。</span>
        <el-button type="primary" size="small" @click="applyPaste">解析并加入表格</el-button>
      </div>
      <div v-if="pasteMessage" class="paste-message">{{ pasteMessage }}</div>
    </div>

    <el-form v-if="sequenceVisible && isModbus" inline class="sequence-panel" @submit.prevent>
      <el-form-item label="名称前缀">
        <el-input v-model="sequence.namePrefix" size="small" style="width: 120px" />
      </el-form-item>
      <el-form-item label="从站">
        <el-input-number v-model="sequence.slaveId" :min="0" :max="247" size="small" controls-position="right" style="width: 92px" />
      </el-form-item>
      <el-form-item label="起始地址">
        <el-input v-model="sequence.startAddress" size="small" maxlength="5" style="width: 92px" />
      </el-form-item>
      <el-form-item label="数量">
        <el-input-number v-model="sequence.count" :min="1" :max="100" size="small" controls-position="right" style="width: 82px" />
      </el-form-item>
      <el-form-item label="步长">
        <el-input-number v-model="sequence.step" :min="1" :max="10" size="small" controls-position="right" style="width: 76px" />
      </el-form-item>
      <el-form-item label="寄存器数">
        <el-input-number v-model="sequence.registerCount" :min="1" :max="125" size="small" controls-position="right" style="width: 82px" />
      </el-form-item>
      <el-button type="primary" size="small" @click="generateSequence">生成到表格</el-button>
    </el-form>

    <PointBatchGrid
      :rows="visibleRows"
      :columns="gridColumns"
      :errors-by-row="validation.errorsByRow"
      :receipts="rowReceipts"
      :disabled="submitting || !!submitResult"
      @edit="onCellEdit"
      @remove="removeRow"
      @toggle-delete="toggleDelete"
      @paste-table="importPastedText"
    />

    <div v-if="submitResult" class="submit-result" data-testid="batch-result">
      <el-result :icon="verificationMismatch ? 'warning' : 'success'" :title="verificationTitle">
        <template #sub-title>
          <div class="result-counts" data-testid="batch-result-counts">
            <span>逐项结果：接受 {{ submitResult.accepted ?? 0 }}，跳过 {{ submitResult.skipped ?? 0 }}，错误 {{ submitResult.errors ?? 0 }}</span>
            <span v-if="submitResult.atomic !== false">；接受的条目整批一次保存{{ submitResult.saved === false ? '（本次没有可保存条目）' : '' }}</span>
            <span v-if="submitResult.restart_required">；需要重启后完全生效</span>
          </div>
          <div class="result-notes">
            后端计数：新增 {{ submitResult.added ?? 0 }}，修改 {{ submitResult.updated ?? 0 }}，删除 {{ submitResult.deleted ?? 0 }}
          </div>
          <div v-if="backendProblems.length" class="result-problems" data-testid="batch-result-problems">
            <div
              v-for="item in backendProblems"
              :key="`${item.action}-${item.id}-${item.reason_code}`"
              class="problem-line"
            >
              <el-tag size="small" :type="item.status === 'error' ? 'danger' : 'warning'" effect="plain">
                {{ item.action === 'add' ? '新增' : item.action === 'update' ? '修改' : '删除' }} · {{ item.status === 'error' ? '错误' : '跳过' }}
              </el-tag>
              <span class="problem-id">{{ item.id || '（空 id）' }}</span>
              <span class="problem-reason">{{ item.reason }}（{{ item.reason_code }}）</span>
            </div>
          </div>
          <div class="result-notes">{{ verificationSummary }}</div>
          <div v-if="submitResult.notes?.length" class="result-notes">
            <div v-for="note in submitResult.notes" :key="note">{{ note }}</div>
          </div>
        </template>
      </el-result>
    </div>

    <template v-if="!embedded" #footer>
      <div class="drawer-footer">
        <span class="footer-note">删除进入回收站，可在「已删除点位」恢复。</span>
        <el-button @click="dirtyGuard.close">取消</el-button>
        <el-button
          type="primary"
          :loading="submitting"
          :disabled="!validation.changedCount || validation.errorCount > 0 || !!submitResult"
          @click="submit"
        >
          一次提交 {{ validation.changedCount }} 项变更
        </el-button>
      </div>
    </template>
    <!-- 内嵌时没有抽屉 footer：提交按钮直接落在主体末尾，宿主面板负责关闭 -->
    <div v-if="embedded" class="drawer-footer">
      <span class="footer-note">删除进入回收站，可在「已删除点位」恢复。</span>
      <el-button
        type="primary"
        :loading="submitting"
        :disabled="!validation.changedCount || validation.errorCount > 0 || !!submitResult"
        @click="submit"
      >
        一次提交 {{ validation.changedCount }} 项变更
      </el-button>
    </div>
  </component>
</template>

<script setup lang="ts">
import { computed, getCurrentInstance, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ElDrawer } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { meterProtocolOf } from '@/utils/device/protocolPointAddress'
import PointBatchGrid from './PointBatchGrid.vue'
import {
  POINT_BATCH_GRID_COLUMNS,
  createAddRow,
  createRowsFromPaste,
  createUpdateRow,
  mergePastedCells,
  buildBatchEditPayload,
  normalizeConfigPoint,
  validateBatchRows,
  verifyAppliedRows,
  type PointBatchRow,
  type RowApplyReceipt,
} from './pointBatchGrid'
import { POINT_FIELDS_FULL } from '@/utils/device/pointFields'
import { batchEditPoints, exportPoints, getPointAddressIndex, type BatchEditItemResult, type BatchEditPointsResult } from '@/api/acquisition/points'
import type { DeviceConfig, PointConfig } from '@/api/types'
import type { PointRowView } from '@/composables/devices/usePoints'
import { buildModbusAddressSeries } from '@/composables/devices/usePoints/modbusAddress'
import { buildGeneratedPointPayloads } from '@/composables/devices/usePoints/generate'
import { useDialogVisible } from '@/composables/core/useDialogVisible'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'

const props = withDefaults(defineProps<{
  modelValue: boolean
  selection?: PointRowView[]
  points?: PointConfig[]
  selectedDevice?: string
  devices?: DeviceConfig[]
  mode?: 'edit' | 'generate' | 'wizard'
  /** R10：内嵌到「批量」面板时去掉抽屉外壳，提交按钮落在主体末尾 */
  embedded?: boolean
  /** R10：内嵌时默认展开哪个录入面板（粘贴 / 地址序列），宿主分段据此切换 */
  initialPanel?: 'paste' | 'sequence'
  /** 默认读取全量点位做 ID 冲突预检；无配置读取权限时自动降级为当前清单范围。 */
  checkExisting?: boolean
}>(), {
  selection: () => [],
  points: () => [],
  selectedDevice: '',
  devices: () => [],
  mode: 'edit',
  embedded: false,
  initialPanel: undefined,
  checkExisting: true,
})

/** 非内嵌时的抽屉外壳属性；内嵌时整组不传，宿主面板自己提供外壳 */
const drawerProps = computed(() => ({
  title: props.mode === 'generate' ? '批量生成 / 粘贴新增点位' : '批量编辑点位',
  size: DRAWER_SIZE_LG,
  closeOnClickModal: false,
  destroyOnClose: true,
  beforeClose: dirtyGuard.beforeClose,
}))

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  submitted: [result: BatchEditPointsResult]
}>()

const visible = useDialogVisible(props, emit)
const rows = ref<PointBatchRow[]>([])
const existingPoints = ref<PointConfig[]>([])
/**
 * 预检使用的点位 ID 集合。
 *
 * 优先来自轻量寻址索引（`/api/point-tools/address-index`）：它包含模板展开点位，
 * 且不要求配置导出权限；索引不可用时退回 export / 当前清单。
 */
const existingIds = ref<Set<string>>(new Set())
const submitting = ref(false)
const submitResult = ref<BatchEditPointsResult | null>(null)
const rowReceipts = ref<Map<string, RowApplyReceipt>>(new Map())
const verificationState = ref<'idle' | 'loading' | 'done' | 'unavailable'>('idle')
const verificationMismatch = ref(false)
const preflightWarning = ref('')
const pasteVisible = ref(false)
const pasteText = ref('')
const pasteMessage = ref('')
const sequenceVisible = ref(false)
const onlyChanged = ref(false)
const onlyErrors = ref(false)
const validationVersion = ref(0)
let disposed = false
let initializeToken = 0
const sequence = reactive({
  namePrefix: '点位',
  slaveId: 1,
  startAddress: '30001',
  count: 5,
  step: 1,
  registerCount: 1,
})

const currentDevice = computed(() => props.devices.find((d) => d.id === props.selectedDevice))
const deviceProtocol = computed(() => currentDevice.value?.protocol || 'modbus')
const isModbus = computed(() => deviceProtocol.value.toLowerCase().startsWith('modbus'))
const deviceDefaults = computed<Partial<PointConfig>>(() => ({
  device_id: props.selectedDevice || null,
  bus: currentDevice.value?.bus || '',
  protocol: deviceProtocol.value,
  // DLT645/CJT188 的点位 address 沿用表计通信地址；DI 单列 data_id。
  // 其它协议的 address 是点位/寄存器地址，不能从设备通信地址预填。
  address: meterProtocolOf(deviceProtocol.value) ? currentDevice.value?.address ?? '' : '',
  slave_id: currentDevice.value?.slave_id ?? null,
}))

const validation = computed(() => {
  // 表格直接修改嵌套 cells；读取 version 让校验在每次输入后重新计算。
  void validationVersion.value
  return validateBatchRows(rows.value, existingIds.value, props.checkExisting)
})

const verificationTitle = computed(() => {
  if (verificationState.value === 'loading') return '提交成功，正在逐行核对…'
  if (verificationState.value === 'unavailable') return '整批提交已完成，尚未完成逐行核对'
  if (verificationMismatch.value) return '整批提交已完成，部分行需要复核'
  return '批量编辑已提交并逐行核对'
})

/** 后端明确未接受的条目：不能被整批计数掩盖。 */
const backendProblems = computed<BatchEditItemResult[]>(() =>
  (submitResult.value?.results ?? []).filter((item) => item.status !== 'accepted'),
)

/** 把后端逐项结果映射到表格行；未接受的条目先标为需复核，随后由重新读取核对覆盖。 */
function receiptsFromBackend(
  rows: PointBatchRow[],
  results: BatchEditItemResult[] | undefined,
): Map<string, RowApplyReceipt> {
  const receipts = new Map<string, RowApplyReceipt>()
  for (const item of results ?? []) {
    const row = rows.find((candidate) => (
      candidate.mode === 'update'
        ? candidate.original?.id === item.id
        : (candidate.cells.id ?? '').trim() === item.id
    ))
    if (!row) continue
    receipts.set(row.key, {
      key: row.key,
      id: item.id,
      mode: item.action === 'delete' ? 'delete' : item.action,
      status: item.status === 'accepted' ? 'pending' : 'mismatch',
      message: item.status === 'accepted'
        ? item.reason
        : `${item.reason}（${item.reason_code}${item.conflict_with ? `，冲突点位：${item.conflict_with}` : ''}）`,
    })
  }
  return receipts
}

const verificationSummary = computed(() => {
  if (verificationState.value === 'loading') return '正在重新读取最新配置，核对本次提交的每一行。'
  if (verificationState.value === 'unavailable') return '配置已提交，但重新读取失败；请关闭抽屉并刷新点位清单核对。'
  if (verificationState.value === 'done') {
    const verified = [...rowReceipts.value.values()].filter((item) => item.status === 'verified').length
    const mismatched = [...rowReceipts.value.values()].filter((item) => item.status === 'mismatch').length
    return `逐行核对：${verified} 行与提交值一致，${mismatched} 行需要复核。核对依据是重新读取的配置，不是后端逐条事务结果。`
  }
  return ''
})

const gridColumns = computed(() => {
  const visible = new Set(POINT_BATCH_GRID_COLUMNS.map((spec) => spec.column))
  for (const row of rows.value) {
    for (const column of row.presentColumns ?? []) visible.add(column)
  }
  for (const errors of validation.value.errorsByRow.values()) {
    for (const column of errors.keys()) visible.add(column)
  }
  return POINT_FIELDS_FULL.filter((spec) => visible.has(spec.column))
})

const visibleRows = computed(() => {
  const diagnostics = new Map(validation.value.rows.map((item) => [item.row.key, item]))
  return rows.value.filter((row) => {
    if (onlyErrors.value && !validation.value.errorsByRow.has(row.key)) return false
    if (onlyChanged.value && !diagnostics.get(row.key)?.changed) return false
    return true
  })
})

function revalidate(): void {
  validationVersion.value += 1
}

function onCellEdit(rowKey: string, column: string, value: string): void {
  const row = rows.value.find((item) => item.key === rowKey)
  if (!row) return
  row.cells[column] = value
  revalidate()
}

function resetSequenceFromDevice(): void {
  sequence.slaveId = currentDevice.value?.slave_id ?? 1
}

async function initializeRows(): Promise<void> {
  const token = ++initializeToken
  submitResult.value = null
  rowReceipts.value = new Map()
  verificationState.value = 'idle'
  verificationMismatch.value = false
  preflightWarning.value = ''
  pasteText.value = ''
  pasteMessage.value = ''
  onlyChanged.value = false
  onlyErrors.value = false
  resetSequenceFromDevice()

  if (props.mode === 'generate' || props.mode === 'wizard') {
    rows.value = [createAddRow(deviceDefaults.value)]
  } else {
    const selected = props.selection.length ? props.selection : props.points
    rows.value = selected
      .filter((point) => (point as PointRowView)._source !== 'template')
      .map((point) => createUpdateRow(normalizeConfigPoint(point as unknown as PointConfig)))
    if (!rows.value.length) rows.value = [createAddRow(deviceDefaults.value)]
  }

  const fallbackPoints = [...props.points, ...props.selection.map((p) => normalizeConfigPoint(p as unknown as PointConfig))]
  try {
    const [indexed, exported] = await Promise.allSettled([getPointAddressIndex(), exportPoints()])
    if (disposed || token !== initializeToken) return

    let ids: Set<string> | null = null
    if (indexed.status === 'fulfilled') {
      const value = indexed.value
      const indexPoints = Array.isArray(value?.points) ? value.points : null
      if (indexPoints && value.total === indexPoints.length) {
        ids = new Set(indexPoints.map((point) => point.id))
      }
    }

    if (exported.status === 'fulfilled') {
      existingPoints.value = Array.isArray(exported.value?.points) ? exported.value.points : []
      if (!ids) ids = new Set(existingPoints.value.map((point) => point.id))
    } else {
      existingPoints.value = fallbackPoints
    }

    if (!ids) {
      // 索引和导出都不可用：仍允许基于当前清单编辑，不能把“未知”误报成 ID 冲突。
      existingIds.value = new Set(fallbackPoints.map((point) => point.id))
      preflightWarning.value = props.checkExisting
        ? '未能读取全量点位，已降级为当前清单范围的 ID 预检；跨设备冲突最终以服务端校验为准。'
        : '未能读取全量点位，当前只核对本批与已加载点位；最终以服务端校验为准。'
    } else {
      existingIds.value = ids
      if (exported.status !== 'fulfilled') {
        preflightWarning.value = '轻量寻址索引已读取，但完整点位导出失败；提交后的逐行核对可能不可用。'
      }
    }
  } catch {
    if (disposed || token !== initializeToken) return
    existingPoints.value = fallbackPoints
    existingIds.value = new Set(fallbackPoints.map((point) => point.id))
    preflightWarning.value = props.checkExisting
      ? '未能读取全量点位，已降级为当前清单范围的 ID 预检；跨设备冲突最终以服务端校验为准。'
      : '未能读取全量点位，当前只核对本批与已加载点位；最终以服务端校验为准。'
  }
  if (!disposed && token === initializeToken) revalidate()
}

watch(visible, (open) => {
  if (open) void initializeRows()
  else initializeToken += 1
}, { immediate: true })

// R10：内嵌到「批量」面板时，宿主分段直接决定默认展开哪个录入面板
watch(
  () => props.initialPanel,
  (panel) => {
    pasteVisible.value = panel === 'paste'
    sequenceVisible.value = panel === 'sequence'
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  disposed = true
  initializeToken += 1
})

function addBlankRow(): void {
  rows.value.push(createAddRow(deviceDefaults.value))
  revalidate()
}

function removeRow(key: string): void {
  rows.value = rows.value.filter((row) => row.key !== key)
  revalidate()
}

function toggleDelete(key: string): void {
  const row = rows.value.find((item) => item.key === key)
  if (!row) return
  row.deleted = !row.deleted
  revalidate()
}

function applyPaste(): void {
  if (!pasteText.value.trim()) {
    ElMessage.warning('请先粘贴 Excel / CSV 内容')
    return
  }
  importPastedText(pasteText.value)
  pasteText.value = ''
}

function importPastedText(rawText: string): void {
  if (!rawText.trim()) return
  const parsed = createRowsFromPaste(rawText, deviceDefaults.value)
  if (!parsed.rows.length) {
    ElMessage.warning('未识别到有效数据行，请确认包含 id、address 等列')
    return
  }

  const knownById = new Map(existingPoints.value.map((p) => [p.id, p]))
  const currentUpdates = new Map(
    rows.value.filter((r) => r.mode === 'update' && r.original).map((r) => [r.original!.id, r]),
  )
  let updated = 0
  let added = 0
  for (const row of parsed.rows) {
    const id = row.cells.id?.trim() ?? ''
    const original = knownById.get(id)
    const existingRow = currentUpdates.get(id)
    if (existingRow) {
      mergePastedCells(existingRow, row)
      existingRow.deleted = false
      updated += 1
    } else if (original) {
      const updateRow = createUpdateRow(original)
      mergePastedCells(updateRow, row)
      rows.value.push(updateRow)
      currentUpdates.set(id, updateRow)
      updated += 1
    } else {
      rows.value.push(row)
      added += 1
    }
  }
  pasteMessage.value = `已解析 ${parsed.rows.length} 行：${added} 行新增，${updated} 行更新。${parsed.ignoredColumns.length ? `忽略未知列：${parsed.ignoredColumns.join(', ')}` : ''}`
  pasteText.value = ''
  revalidate()
}

function generateSequence(): void {
  const series = buildModbusAddressSeries(sequence.startAddress, sequence.count, sequence.step)
  if (!series) {
    ElMessage.warning('起始地址或数量导致地址超出 5 位范围，请调整后重试')
    return
  }
  const generated = buildGeneratedPointPayloads({
    namePrefix: sequence.namePrefix,
    slaveId: sequence.slaveId,
    deviceId: props.selectedDevice,
    bus: deviceDefaults.value.bus ?? '',
    protocol: deviceProtocol.value,
    registerCount: sequence.registerCount,
    series,
  })
  for (const point of generated) {
    rows.value.push(createAddRow({}, Object.fromEntries(
      Object.entries(point).map(([key, value]) => [key, value === null || value === undefined ? '' : String(value)]),
    )))
  }
  revalidate()
  ElMessage.success(`已生成 ${generated.length} 行，请核对 ID、名称和地址后一次提交`)
}

const dirtyScope = getCurrentInstance()?.appContext.config.globalProperties.$router ? useRoute().path : undefined
const dirtyGuard = useDialogDirtyGuard(
  visible,
  () => ({ rows: rows.value, result: submitResult.value }),
  dirtyScope ? { scope: dirtyScope } : {},
)

async function submit(): Promise<void> {
  if (submitting.value || submitResult.value) return
  revalidate()
  if (validation.value.errorCount > 0) {
    onlyErrors.value = true
    ElMessage.error(`仍有 ${validation.value.errorCount} 个单元格错误，请先修正标红字段`)
    return
  }
  const payload = buildBatchEditPayload(rows.value)
  if (!payload.add.length && !payload.update.length && !payload.delete.length) {
    ElMessage.info('没有需要提交的变更')
    return
  }

  submitting.value = true
  try {
    const result = await batchEditPoints(payload)
    if (disposed) return
    submitResult.value = result
    rowReceipts.value = receiptsFromBackend(rows.value, result.results)
    dirtyGuard.markClean()
    emit('submitted', result)
    const accepted = result.accepted ?? ((result.added ?? 0) + (result.updated ?? 0) + (result.deleted ?? 0))
    const skipped = result.skipped ?? 0
    const errors = result.errors ?? 0
    const message = result.status === 'partial'
      ? `批量编辑部分完成：接受 ${accepted}，跳过 ${skipped}，错误 ${errors}；请核对未接受的条目`
      : result.status === 'skipped'
        ? `批量编辑未执行：跳过 ${skipped}，错误 ${errors}；请核对未接受的条目`
        : result.status === 'error'
          ? `批量编辑未写入：跳过 ${skipped}，错误 ${errors}；请核对冲突条目`
          : `批量编辑已提交：接受 ${accepted} 项`
    if (result.status === 'error') ElMessage.error(message)
    else if (result.status === 'partial' || result.status === 'skipped') ElMessage.warning(message)
    else ElMessage.success(message)

    verificationState.value = 'loading'
    try {
      const latest = await exportPoints()
      if (disposed) return
      existingPoints.value = latest.points
      const receipts = verifyAppliedRows(rows.value, payload, latest.points)
      // 重新读取只能核对“接受项是否落盘”，不能覆盖后端拒绝原因。
      // DI 冲突等逐项回执必须继续显示 reason_code 和 conflict_with。
      const backendReceipts = receiptsFromBackend(rows.value, result.results)
      for (const receipt of receipts) {
        const backend = backendReceipts.get(receipt.key)
        if (backend?.status === 'mismatch') {
          receipt.status = 'mismatch'
          receipt.message = backend.message
        }
      }
      rowReceipts.value = new Map(receipts.map((receipt) => [receipt.key, receipt]))
      verificationMismatch.value = receipts.some((receipt) => receipt.status === 'mismatch')
      verificationState.value = 'done'
    } catch {
      if (!disposed) verificationState.value = 'unavailable'
    }
  } catch (error) {
    if (!disposed) ElMessage.errorAction(error, '批量提交失败', '编辑内容已保留')
  } finally {
    if (!disposed) submitting.value = false
  }
}

function onClosed(): void {
  rows.value = []
  submitResult.value = null
}
</script>

<style scoped>
.batch-info { margin-bottom: 12px; }
.batch-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.toolbar-spacer { flex: 1; }
.paste-panel,
.sequence-panel {
  margin-bottom: 12px;
  padding: 12px;
  background: var(--bg-fill);
  border-radius: var(--radius-small);
}
.paste-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 8px; }
.paste-hint { color: var(--text-secondary); font-size: 0.75rem; line-height: 1.5; }
.paste-message { margin-top: 8px; color: var(--text-regular); font-size: 0.75rem; }
.sequence-panel :deep(.el-form-item) { margin-bottom: 8px; }
.submit-result { margin-top: 12px; }
.submit-result :deep(.el-result) { padding: 16px 0; }
.result-counts,
.result-notes { line-height: 1.7; }
.result-notes { margin-top: 6px; color: var(--text-secondary); font-size: 0.8125rem; }
.result-problems {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  text-align: left;
}
.problem-line { display: flex; align-items: flex-start; gap: 8px; font-size: 0.8125rem; line-height: 1.6; }
.problem-id { font-family: var(--font-mono, monospace); color: var(--text-primary); }
.problem-reason { color: var(--text-secondary); }
.drawer-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.footer-note { margin-right: auto; color: var(--text-secondary); font-size: 0.75rem; }
</style>
