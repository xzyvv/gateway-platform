/**
 * 表计地址修复的「写回回执」与「写入前 diff」。
 *
 * 抽屉负责扫描与写回动作，这里只承载呈现侧的状态与派生：
 * 逐项回执（接受 / 跳过 / 错误 / 已核对 / 需复核）、统计计数，以及确认弹窗里
 * 「原值 → 新值」的对照行。
 */
import { computed, ref, type Ref } from 'vue'
import type { BatchEditItemResult, PointAddressEntry } from '@/api/acquisition/points'
import type { PointConfig } from '@/api/types'
import type { MeterRepairItem } from './meterAddressRepair'

export type RepairReceiptStatus = 'accepted' | 'verified' | 'mismatch' | 'skipped' | 'error'

export interface RepairWriteReceipt {
  pointId: string
  pointName: string
  status: RepairReceiptStatus
  message: string
}

export interface RepairDiffRow {
  item: MeterRepairItem
  hasOriginal: boolean
  oldAddress: string
  nextAddress: string
  oldDataId: string
  nextDataId: string
}

export interface MeterRepairReceiptsDeps {
  /** 当前勾选的扫描行 */
  selectedItems: Ref<MeterRepairItem[]>
  /** 是否仍满足可写条件（与抽屉同一份判定） */
  isSelectable: (item: MeterRepairItem) => boolean
  /** 本轮 export 的完整点位（diff 原值首选） */
  pointsById: Ref<Map<string, PointConfig>>
  /** 本轮轻量寻址索引（export 不可用时的原值兜底） */
  addressEntriesById: Ref<Map<string, PointAddressEntry>>
}

export function useMeterRepairReceipts(deps: MeterRepairReceiptsDeps) {
  const { selectedItems, isSelectable, pointsById, addressEntriesById } = deps

  const repairReceipts = ref<Map<string, RepairWriteReceipt>>(new Map())
  const repairOutcome = ref<{ accepted: number; skipped: number; errors: number; saved: boolean } | null>(null)

  const repairReceiptList = computed(() => [...repairReceipts.value.values()])
  const failedCount = computed(() => repairReceiptList.value.filter((receipt) =>
    receipt.status === 'skipped' || receipt.status === 'error' || receipt.status === 'mismatch').length)
  const verifiedCount = computed(() => repairReceiptList.value.filter((receipt) => receipt.status === 'verified').length)
  const mismatchCount = computed(() => repairReceiptList.value.filter((receipt) => receipt.status === 'mismatch').length)

  const repairDiff = computed<RepairDiffRow[]>(() => selectedItems.value
    .filter((item) => isSelectable(item))
    .map((item) => {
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

  return {
    repairReceipts,
    repairOutcome,
    repairReceiptList,
    failedCount,
    verifiedCount,
    mismatchCount,
    repairDiff,
    receiptLabel,
    receiptTagType,
    receiptFromResult,
  }
}
