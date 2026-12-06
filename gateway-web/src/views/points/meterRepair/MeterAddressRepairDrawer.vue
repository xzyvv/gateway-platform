<template>
  <el-drawer
    v-model="visible"
    title="表计地址误存扫描与修复"
    :size="DRAWER_SIZE_LG"
    destroy-on-close
  >
    <el-alert
      type="info"
      :closable="false"
      show-icon
      title="先扫描、再选择、最后确认写入"
      description="检查 DLT645/CJT188 中 data_id 为空、address 疑似旧数据标识的点位，并核对同设备已有 DI 占用。只有勾选且仍满足条件的行会写入；写入前重新读取配置复查冲突，保留 point.id，只修改 address / data_id。"
      class="repair-alert"
    />

    <div class="repair-toolbar">
      <el-button size="small" :loading="loading" @click="startScan">重新扫描</el-button>
      <el-button size="small" :disabled="!result?.items.length" @click="exportPreviewCsv">
        导出预览 CSV
      </el-button>
      <el-checkbox v-model="onlyReview" size="small" :disabled="!result">只看需人工核对</el-checkbox>
      <el-select
        v-model="deviceFilter"
        size="small"
        clearable
        placeholder="全部设备"
        aria-label="按设备筛选扫描结果"
        style="width: 180px"
      >
        <el-option v-for="device in deviceOptions" :key="device.id" :label="device.name" :value="device.id" />
      </el-select>
      <span class="toolbar-spacer" />
      <el-button
        size="small"
        type="primary"
        :disabled="!selectedCount || loading || repairing"
        @click="openRepairDialog"
      >
        应用修复（{{ selectedCount }}）
      </el-button>
      <el-button v-if="failedCount" size="small" plain :disabled="repairing" @click="retryFailedRepair">
        重试失败项（{{ failedCount }}）
      </el-button>
    </div>

    <el-alert
      v-if="error"
      type="error"
      :closable="false"
      show-icon
      class="repair-alert"
      :title="`扫描失败：${error}`"
    >
      <el-button size="small" type="danger" plain @click="startScan">重试</el-button>
    </el-alert>

    <div v-else-if="loading" v-loading="true" class="repair-loading" aria-label="正在扫描点位配置" />

    <template v-else-if="result">
      <el-alert
        v-if="scopeWarning"
        type="warning"
        :closable="false"
        show-icon
        class="repair-alert"
        :title="scopeWarning"
      />
      <el-alert
        v-else-if="!runtimeIndexComplete"
        type="warning"
        :closable="false"
        show-icon
        class="repair-alert"
        title="当前只扫描了部分点位索引，不代表全库运行期结果"
      />

      <div class="repair-summary" aria-label="扫描结果汇总">
        <el-tag effect="plain" type="info">扫描点位 {{ result.totals.scannedPoints }}</el-tag>
        <el-tag effect="plain" type="info">运行期索引 {{ result.totals.indexedPoints }}</el-tag>
        <el-tag effect="plain" type="info">表计点位 {{ result.totals.meterPoints }}</el-tag>
        <el-tag effect="plain" type="warning">缺 data_id {{ result.totals.missingDataId }}</el-tag>
        <el-tag effect="plain" type="success">可核对迁移 {{ result.totals.ready }}</el-tag>
        <el-tag effect="plain" type="danger">人工核对 {{ result.totals.review }}</el-tag>
        <el-tag v-if="result.totals.existingDataIdConflicts" effect="plain" type="warning">
          已有 DI 冲突 {{ result.totals.existingDataIdConflicts }}
        </el-tag>
        <el-tag v-if="result.totals.scopeBlocked" effect="plain" type="warning">
          索引不完整 {{ result.totals.scopeBlocked }}
        </el-tag>
        <el-tag v-if="result.totals.templateBlocked" effect="plain" type="warning">
          模板待核对 {{ result.totals.templateBlocked }}
        </el-tag>
      </div>

      <div v-if="repairReceipts.size" class="repair-write-result" data-testid="repair-write-result">
        <div class="repair-write-title">
          写回结果：接受 {{ repairOutcome?.accepted ?? 0 }}，跳过 {{ repairOutcome?.skipped ?? 0 }}，错误 {{ repairOutcome?.errors ?? 0 }}
          <span v-if="repairOutcome?.saved === false">（本次没有保存）</span>
          <span class="repair-write-verify">
            重新读取核对：{{ verifiedCount }} 项已生效{{ mismatchCount ? `，${mismatchCount} 项需复核` : '' }}
          </span>
        </div>
        <div
          v-for="receipt in repairReceiptList"
          :key="receipt.pointId"
          class="repair-write-line"
        >
          <el-tag size="small" :type="receiptTagType(receipt.status)" effect="plain">
            {{ receiptLabel(receipt.status) }}
          </el-tag>
          <span class="point-mono">{{ receipt.pointId }}</span>
          <span class="repair-write-message">{{ receipt.message }}</span>
        </div>
      </div>

      <EmptyState
        v-if="!result.items.length && runtimeIndexComplete"
        description="未发现缺 data_id 的 DLT645/CJT188 显式点位；这不代表模板展开点位或其它协议已完成核验。"
        :image-size="64"
      />
      <el-alert
        v-else-if="!result.items.length"
        type="info"
        :closable="false"
        show-icon
        title="当前降级范围内没有可扫描点位，但全量扫描未完成"
        description="请确认 /api/point-tools/address-index 可读后重新扫描，或在已加载设备范围内核对；不能据此判断全库无疑似误存。"
      />
      <EmptyState
        v-else-if="!filteredItems.length"
        description="当前设备/筛选条件下没有记录"
        :image-size="56"
      />

      <div v-else class="repair-table-wrap">
        <table class="repair-table">
          <thead>
            <tr>
              <th class="select-col">
                <el-checkbox
                  :model-value="allSelectableSelected"
                  :indeterminate="someSelectableSelected && !allSelectableSelected"
                  :disabled="!selectableItems.length"
                  aria-label="全选可迁移点位"
                  @change="(checked: unknown) => toggleSelectAll(!!checked)"
                />
              </th>
              <th>点位 / 设备</th>
              <th>当前 address</th>
              <th>设备通信地址（纠正值）</th>
              <th>推断 data_id</th>
              <th>结论与原因</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in filteredItems" :key="item.key" :class="`repair-${item.status}`">
              <td class="select-col">
                <el-checkbox
                  :model-value="selectedKeys.has(item.key)"
                  :disabled="!isSelectable(item)"
                  :aria-label="`选择点位 ${item.pointId}`"
                  @change="(checked: unknown) => toggleSelect(item.key, !!checked)"
                />
              </td>
              <td>
                <div class="point-name">{{ item.pointName }}</div>
                <div class="point-mono">{{ item.pointId }}</div>
                <div class="point-muted">{{ item.deviceName }} · {{ item.protocol }}</div>
              </td>
              <td class="point-mono">{{ item.currentAddress || '—' }}</td>
              <td class="point-mono">{{ item.deviceAddress || '未知，不能自动纠正' }}</td>
              <td class="point-mono">{{ item.inferredDataId || '无法推断' }}</td>
              <td>
                <el-tag :type="item.status === 'ready' ? 'success' : 'danger'" size="small" effect="plain">
                  {{ item.status === 'ready' ? '可勾选修复' : '需人工核对' }}
                </el-tag>
                <div class="repair-reason">{{ item.reason }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="result.items.length" class="repair-footnote">
        “可勾选修复”仅表示格式、设备地址及运行期点位索引中的同设备 DI 占用检查通过，不证明旧 address 当初一定是 DI。
        模板展开点位只参与占用核对，不在可勾选修复范围内；索引不完整或模板展开失败时须人工核对。写入保留 point.id，
        只调整 address / data_id，并在提交前重新读取配置复查冲突。
      </p>
    </template>

    <template #footer>
      <div class="repair-footer">
        <span>修复只针对勾选的“可勾选修复”行，删除与新增操作不在此抽屉提供。</span>
        <el-button @click="visible = false">关闭</el-button>
      </div>
    </template>

    <el-dialog
      v-model="repairDialogOpen"
      title="确认修复表计地址"
      width="760px"
      :close-on-click-modal="false"
      append-to-body
    >
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        title="只修改 address / data_id，保留 point.id 和其它配置"
        description="确认后会重新读取最新配置并复查 DI 占用；任一所选行已变化时，本次不会写入任何条目。"
      />
      <div class="repair-diff" data-testid="repair-diff">
        <table class="repair-table">
          <thead>
            <tr>
              <th>点位</th>
              <th>address</th>
              <th>data_id</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in repairDiff" :key="row.item.key">
              <td>
                <div class="point-mono">{{ row.item.pointId }}</div>
                <div class="point-muted">{{ row.item.pointName }}</div>
              </td>
              <td class="point-mono">
                {{ row.hasOriginal ? (row.oldAddress || '（空）') : '原配置缺失' }}
                <span class="diff-arrow">→</span>
                <span class="diff-next">{{ row.nextAddress }}</span>
              </td>
              <td class="point-mono">
                {{ row.oldDataId || '（空）' }}
                <span class="diff-arrow">→</span>
                <span class="diff-next">{{ row.nextDataId }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <template #footer>
        <div class="repair-dialog-footer">
          <span class="repair-write-message">共 {{ repairDiff.length }} 项；写入会保存配置并热重载一次。</span>
          <el-button @click="repairDialogOpen = false">取消</el-button>
          <el-button
            type="primary"
            :loading="repairing"
            :disabled="!repairDiff.length || repairDiff.some((row) => !row.hasOriginal)"
            @click="confirmRepair"
          >
            确认写入 {{ repairDiff.length }} 项
          </el-button>
        </div>
      </template>
    </el-dialog>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { batchEditPoints, exportPoints, getPointAddressIndex, type BatchEditItemResult, type PointAddressEntry } from '@/api/acquisition/points'
import { listDevices } from '@/api/acquisition/devices'
import { getConfig } from '@/api/uplink/config'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'
import EmptyState from '@/components/EmptyState.vue'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { useDialogVisible } from '@/composables/core/useDialogVisible'
import { extractErrorReason } from '@/utils/error/errorHandler'
import { downloadTableCsv } from '@/utils/csv/exportCsv'
import {
  scanMeterAddressRepair,
  type MeterRepairItem,
  type MeterRepairScanResult,
} from './meterAddressRepair'
import { resolveScanSource, usableAddressIndex } from './meterRepairScanSource'
import { fetchMeterRepairFreshSnapshot, mergeDevices } from './meterRepairFreshSnapshot'

const props = withDefaults(defineProps<{
  modelValue: boolean
  /** 当前已加载设备；全量扫描时会与 GET /api/config 的设备合并。 */
  devices?: DeviceConfig[]
  /** 导出失败时的降级范围，必须在界面明确标注。 */
  points?: PointConfig[]
}>(), {
  devices: () => [],
  points: () => [],
})

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  /** 写回成功后通知宿主刷新点位清单。 */
  repaired: []
}>()

type RepairReceiptStatus = 'accepted' | 'verified' | 'mismatch' | 'skipped' | 'error'

interface RepairWriteReceipt {
  pointId: string
  pointName: string
  status: RepairReceiptStatus
  message: string
}

interface RepairDiffRow {
  item: MeterRepairItem
  hasOriginal: boolean
  oldAddress: string
  nextAddress: string
  oldDataId: string
  nextDataId: string
}

const visible = useDialogVisible(props, emit)
const loading = ref(false)
const error = ref('')
const result = ref<MeterRepairScanResult | null>(null)
/** 运行期寻址索引是否完整（显式 + 模板展开）。 */
const runtimeIndexComplete = ref(false)
/** 本轮索引是否包含模板展开点位。 */
const templatePointsIncluded = ref(false)
const scopeWarning = ref('')
const onlyReview = ref(false)
const deviceFilter = ref('')
const allDevices = ref<DeviceConfig[]>([])
const buses = ref<BusConfig[]>([])
/** 本轮 export 返回的完整点位（仅用于 diff 展示原值；读取失败时为空）。 */
const scannedPoints = ref<PointConfig[]>([])
/** 本轮轻量寻址索引条目（含模板展开点位），export 不可用时作为原值兜底。 */
const scannedAddressEntries = ref<PointAddressEntry[]>([])
const selectedKeys = ref<Set<string>>(new Set())
const repairDialogOpen = ref(false)
const repairing = ref(false)
const repairReceipts = ref<Map<string, RepairWriteReceipt>>(new Map())
const repairOutcome = ref<{ accepted: number; skipped: number; errors: number; saved: boolean } | null>(null)
let scanToken = 0

// 不依赖 Drawer 的 open 动画事件：v-model 打开（含挂载时已为 true）即扫描。
watch(() => props.modelValue, (open) => {
  if (open) void startScan()
  else scanToken += 1
}, { immediate: true })

const deviceOptions = computed(() => {
  const map = new Map<string, DeviceConfig>()
  for (const device of [...props.devices, ...allDevices.value]) map.set(device.id, device)
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
})

const filteredItems = computed(() => result.value?.items.filter((item) => {
  if (onlyReview.value && item.status !== 'review') return false
  if (deviceFilter.value && item.deviceId !== deviceFilter.value) return false
  return true
}) ?? [])

const pointsById = computed(() => new Map(scannedPoints.value.map((point) => [point.id, point])))
const addressEntriesById = computed(() => new Map(scannedAddressEntries.value.map((entry) => [entry.id, entry])))

/** 只有同时满足 ready、索引完整、非模板未展开的行才允许写入。 */
function isSelectable(item: MeterRepairItem): boolean {
  return item.status === 'ready' && !item.scopeBlocked && !item.templateBlocked && !!item.inferredDataId
}

const selectableItems = computed(() => (result.value?.items ?? []).filter(isSelectable))
const selectedItems = computed(() => (result.value?.items ?? []).filter((item) => selectedKeys.value.has(item.key) && isSelectable(item)))
const selectedCount = computed(() => selectedItems.value.length)
const allSelectableSelected = computed(() => selectableItems.value.length > 0 && selectableItems.value.every((item) => selectedKeys.value.has(item.key)))
const someSelectableSelected = computed(() => selectedItems.value.length > 0)
const failedCount = computed(() => repairReceiptList.value.filter((receipt) =>
  receipt.status === 'skipped' || receipt.status === 'error' || receipt.status === 'mismatch').length)
const verifiedCount = computed(() => repairReceiptList.value.filter((receipt) => receipt.status === 'verified').length)
const mismatchCount = computed(() => repairReceiptList.value.filter((receipt) => receipt.status === 'mismatch').length)
const repairReceiptList = computed(() => [...repairReceipts.value.values()])

const repairDiff = computed<RepairDiffRow[]>(() => selectedItems.value.map((item) => {
  const point = pointsById.value.get(item.pointId)
  const entry = addressEntriesById.value.get(item.pointId)
  const source = point ?? entry
  return {
    item,
    hasOriginal: !!source,
    oldAddress: source?.address ?? item.currentAddress,
    nextAddress: item.deviceAddress,
    oldDataId: source?.data_id ?? '',
    nextDataId: item.inferredDataId ?? '',
  }
}))

function receiptLabel(status: RepairReceiptStatus): string {
  switch (status) {
    case 'verified': return '已核对'
    case 'accepted': return '已接受'
    case 'skipped': return '已跳过'
    case 'mismatch': return '需复核'
    default: return '错误'
  }
}

function receiptTagType(status: RepairReceiptStatus): 'success' | 'info' | 'warning' | 'danger' {
  if (status === 'verified') return 'success'
  if (status === 'accepted') return 'info'
  if (status === 'skipped') return 'warning'
  return 'danger'
}

function toggleSelect(key: string, checked: boolean): void {
  const next = new Set(selectedKeys.value)
  if (checked) next.add(key)
  else next.delete(key)
  selectedKeys.value = next
}

function toggleSelectAll(checked: boolean): void {
  selectedKeys.value = checked ? new Set(selectableItems.value.map((item) => item.key)) : new Set()
}

async function runScan(options: { keepRepairState?: boolean } = {}): Promise<void> {
  const token = ++scanToken
  loading.value = true
  error.value = ''
  result.value = null
  scopeWarning.value = ''
  runtimeIndexComplete.value = false
  templatePointsIncluded.value = false
  onlyReview.value = false
  deviceFilter.value = ''
  if (!options.keepRepairState) {
    selectedKeys.value = new Set()
    repairReceipts.value = new Map()
    repairOutcome.value = null
  }

  try {
    const [indexed, exported, config, deviceList] = await Promise.allSettled([
      getPointAddressIndex(), exportPoints(), getConfig(), listDevices(),
    ])
    if (token !== scanToken) return

    if (config.status === 'fulfilled') {
      allDevices.value = Array.isArray(config.value.devices) ? config.value.devices : []
      buses.value = Array.isArray(config.value.buses) ? config.value.buses : []
    }
    const listedDevices = deviceList.status === 'fulfilled' && Array.isArray(deviceList.value)
      ? deviceList.value
      : []
    const devices = mergeDevices(props.devices, allDevices.value, listedDevices)

    // 完整点位只用于 diff 展示原值；扫描本身不再依赖 export。
    const exportedPoints = exported.status === 'fulfilled'
      && Array.isArray(exported.value?.points)
      && exported.value?.total === exported.value.points.length
      ? exported.value.points
      : null
    const exportIncomplete = exported.status === 'fulfilled' && !exportedPoints
    scannedPoints.value = exportedPoints ?? []

    // 优先使用轻量寻址索引：字段少、读取权限更宽，且覆盖模板展开后的运行期点位。
    const index = indexed.status === 'fulfilled' ? usableAddressIndex(indexed.value) : null
    const source = resolveScanSource({
      index,
      exportedPoints,
      exportIncomplete,
      fallbackPoints: props.points,
    })
    scopeWarning.value = source.warning

    if (config.status === 'rejected' && source.runtimeIndexComplete) {
      scopeWarning.value = scopeWarning.value
        ? `${scopeWarning.value} 设备/总线配置读取失败，缺失设备通信地址的记录需人工核对。`
        : '点位索引已全量读取，但设备/总线配置读取失败；缺失设备通信地址的记录需人工核对。'
    } else if (!source.runtimeIndexComplete && config.status === 'rejected' && deviceList.status === 'rejected') {
      scopeWarning.value += ' 设备列表也未读取成功，通信地址缺失项需人工核对。'
    }

    runtimeIndexComplete.value = source.runtimeIndexComplete
    templatePointsIncluded.value = source.templatePointsIncluded
    scannedAddressEntries.value = index?.points ?? []
    result.value = scanMeterAddressRepair(source.scanPoints, devices, buses.value, {
      runtimeIndexComplete: source.runtimeIndexComplete,
      templatePointsIncluded: source.templatePointsIncluded,
      occupancyPoints: source.occupancyPoints,
    })
    if (options.keepRepairState) {
      // 写回后重扫：丢弃已不可选中的旧勾选，但保留写回回执供用户核对。
      const valid = new Set(result.value.items.filter(isSelectable).map((item) => item.key))
      selectedKeys.value = new Set([...selectedKeys.value].filter((key) => valid.has(key)))
    }
  } catch (e) {
    if (token === scanToken) error.value = extractErrorReason(e, '读取点位或设备配置失败')
  } finally {
    if (token === scanToken) loading.value = false
  }
}

function startScan(): Promise<void> {
  return runScan()
}

function openRepairDialog(): void {
  if (!selectedCount.value) {
    ElMessage.warning('请先勾选可修复点位')
    return
  }
  repairDialogOpen.value = true
}

function receiptFromResult(item: BatchEditItemResult, pointName: string): RepairWriteReceipt {
  if (item.status === 'accepted') {
    return { pointId: item.id, pointName, status: 'accepted', message: '后端已接受，待重新读取核对' }
  }
  return {
    pointId: item.id,
    pointName,
    status: item.status === 'skipped' ? 'skipped' : 'error',
    message: `${item.reason}（${item.reason_code}）`,
  }
}

async function confirmRepair(): Promise<void> {
  if (repairing.value || !selectedItems.value.length) return
  repairing.value = true
  try {
    // 1) 重新读取完整配置：不能沿用打开抽屉时的旧快照。
    const fresh = await fetchMeterRepairFreshSnapshot(props.devices)
    if (!fresh) {
      ElMessage.error('无法获取完整点位或设备配置，本次未写入任何条目；请检查读取权限后重试')
      return
    }

    // 2) 基于最新配置重新扫描，逐行复查迁移条件是否仍成立。
    const freshResult = scanMeterAddressRepair(fresh.points, fresh.devices, fresh.buses, {
      runtimeIndexComplete: fresh.runtimeIndexComplete,
      templatePointsIncluded: fresh.templatePointsIncluded,
      occupancyPoints: fresh.occupancyPoints,
    })
    const freshById = new Map(freshResult.items.map((item) => [item.key, item]))
    const freshPointsById = new Map(fresh.points.map((point) => [point.id, point]))
    const updates: PointConfig[] = []
    const blocked: RepairWriteReceipt[] = []

    for (const item of selectedItems.value) {
      const current = freshById.get(item.key)
      const source = freshPointsById.get(item.pointId)
      const reason = (() => {
        if (!source) return '最新配置中已找不到该点位'
        if (!current) return '最新扫描中该点位不再缺 data_id'
        if (current.status !== 'ready' || current.scopeBlocked || current.templateBlocked) {
          return `最新扫描判定为需人工核对：${current.reason}`
        }
        if (current.inferredDataId !== item.inferredDataId) return '最新配置推断出的 data_id 与预览不一致'
        if ((source.address ?? '') !== item.currentAddress) return 'address 在预览后被修改'
        return ''
      })()
      if (reason) {
        blocked.push({
          pointId: item.pointId,
          pointName: item.pointName,
          status: 'mismatch',
          message: reason,
        })
        continue
      }
      updates.push({
        ...source!,
        address: current!.deviceAddress,
        data_id: current!.inferredDataId,
      })
    }

    if (blocked.length) {
      repairReceipts.value = new Map(blocked.map((receipt) => [receipt.pointId, receipt]))
      repairOutcome.value = { accepted: 0, skipped: blocked.length, errors: 0, saved: false }
      repairDialogOpen.value = false
      ElMessage.error(`重新扫描发现 ${blocked.length} 项已变化，本次未写入任何条目；请重新扫描后确认`)
      return
    }
    if (!updates.length) {
      repairDialogOpen.value = false
      ElMessage.info('没有仍符合条件的修复项')
      return
    }

    // 3) 一次提交；后端逐项返回 accepted/skipped/error。
    const response = await batchEditPoints({ add: [], update: updates, delete: [] })
    const expected = new Map(updates.map((point) => [point.id, point]))
    const receipts = new Map<string, RepairWriteReceipt>()
    for (const item of response.results ?? []) {
      if (!expected.has(item.id)) continue
      receipts.set(item.id, receiptFromResult(item, expected.get(item.id)?.name?.trim() || item.id))
    }
    for (const [id, point] of expected) {
      if (receipts.has(id)) continue
      receipts.set(id, {
        pointId: id,
        pointName: point.name?.trim() || id,
        status: 'error',
        message: '后端响应缺少该条逐项结果，需人工核对',
      })
    }
    repairReceipts.value = receipts
    repairOutcome.value = {
      accepted: response.accepted ?? 0,
      skipped: response.skipped ?? 0,
      errors: response.errors ?? 0,
      saved: response.saved ?? false,
    }
    repairDialogOpen.value = false
    selectedKeys.value = new Set()

    // 4) 重新读取核对实际写入结果，再刷新扫描列表。
    await verifyRepair(updates)
    await runScan({ keepRepairState: true })

    if ((response.skipped ?? 0) || (response.errors ?? 0)) {
      ElMessage.warning(`写回部分完成：接受 ${response.accepted ?? 0}，跳过 ${response.skipped ?? 0}，错误 ${response.errors ?? 0}`)
    } else {
      ElMessage.success(`已写回 ${response.accepted ?? 0} 项，并重新读取核对`)
    }
    emit('repaired')
  } catch (e) {
    ElMessage.error(extractErrorReason(e, '批量写回失败，配置未被修改'))
  } finally {
    repairing.value = false
  }
}

async function verifyRepair(updates: PointConfig[]): Promise<void> {
  let latest: PointConfig[]
  try {
    const exported = await exportPoints()
    latest = exported.points
  } catch {
    return
  }
  const byId = new Map(latest.map((point) => [point.id, point]))
  const next = new Map(repairReceipts.value)
  for (const point of updates) {
    const receipt = next.get(point.id)
    if (!receipt || receipt.status !== 'accepted') continue
    const actual = byId.get(point.id)
    if (!actual) {
      next.set(point.id, { ...receipt, status: 'mismatch', message: '重新读取后未找到该点位' })
    } else if ((actual.data_id ?? '') === (point.data_id ?? '') && (actual.address ?? '') === (point.address ?? '')) {
      next.set(point.id, { ...receipt, status: 'verified', message: '重新读取确认 address / data_id 已生效' })
    } else {
      next.set(point.id, { ...receipt, status: 'mismatch', message: '重新读取后 address / data_id 与提交值不一致' })
    }
  }
  repairReceipts.value = next
}

function retryFailedRepair(): void {
  const ready = new Set(selectableItems.value.map((item) => item.key))
  const keys = repairReceiptList.value
    .filter((receipt) => receipt.status === 'skipped' || receipt.status === 'error' || receipt.status === 'mismatch')
    .map((receipt) => receipt.pointId)
    .filter((id) => ready.has(id))
  if (!keys.length) {
    ElMessage.info('失败项当前仍不满足修复条件，请先处理阻断原因后重新扫描')
    return
  }
  selectedKeys.value = new Set(keys)
  repairDialogOpen.value = true
}

function exportPreviewCsv(): void {
  if (!result.value) return
  const header = ['point_id', 'point_name', 'device_id', 'device_name', 'protocol', 'current_address', 'device_address', 'inferred_data_id', 'status', 'duplicate', 'conflicting_point_ids', 'runtime_index_complete', 'template_points_included', 'indexed_points', 'reason']
  const rows = result.value.items.map((item) => [
    item.pointId, item.pointName, item.deviceId, item.deviceName, item.protocol,
    item.currentAddress, item.deviceAddress, item.inferredDataId ?? '',
    item.status, item.duplicate ? 'true' : 'false', item.conflictingPointIds.join('|'),
    result.value!.scope.runtimeIndexComplete ? 'true' : 'false',
    result.value!.scope.templatePointsIncluded ? 'true' : 'false',
    String(result.value!.totals.indexedPoints), item.reason,
  ])
  // 公共 CSV 出口统一做公式注入防护和 BOM；这里导出的是扫描结果，不是写回载荷。
  downloadTableCsv(header, rows, `meter-address-repair-preview-${new Date().toISOString().slice(0, 10)}.csv`)
  ElMessage.success('已导出扫描预览，不会修改网关配置')
}
</script>

<style scoped>
.repair-alert { margin-bottom: 12px; }
.repair-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  margin-bottom: 12px;
}
.toolbar-spacer { flex: 1; }
.repair-loading { min-height: 240px; }
.repair-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.select-col { width: 44px; }
.repair-table-wrap { overflow-x: auto; }
.repair-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.8125rem;
}
.repair-table th,
.repair-table td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--border-base);
  text-align: left;
  vertical-align: top;
}
.repair-table th {
  color: var(--text-secondary);
  font-weight: 600;
  white-space: nowrap;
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
}
.repair-review .repair-reason { color: var(--text-danger); }
.repair-footnote {
  margin: 14px 0 0;
  color: var(--text-secondary);
  font-size: 0.75rem;
  line-height: 1.6;
}
.repair-footer {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: center;
  color: var(--text-secondary);
  font-size: 0.75rem;
}
.repair-write-result {
  margin-bottom: 12px;
  padding: 10px 12px;
  background: var(--bg-fill);
  border-radius: var(--radius-small);
}
.repair-write-title { font-size: 0.8125rem; color: var(--text-primary); }
.repair-write-verify { margin-left: 8px; color: var(--text-secondary); }
.repair-write-line {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px;
  margin-top: 6px;
  font-size: 0.8125rem;
  line-height: 1.5;
}
.repair-write-message { color: var(--text-secondary); }
.repair-diff { margin-top: 12px; max-height: 50vh; overflow: auto; }
.diff-arrow { margin: 0 6px; color: var(--text-secondary); }
.diff-next { color: var(--text-success); font-weight: 600; }
.repair-dialog-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.repair-dialog-footer .repair-write-message { margin-right: auto; }
</style>
