/**
 * 扫描预览 CSV 导出。
 *
 * 导出的是**扫描结果**（供人工核对），不是写回载荷：调用方不会据此改网关配置。
 */
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { downloadTableCsv } from '@/utils/csv/exportCsv'
import type { MeterRepairScanResult } from './meterAddressRepair'

const HEADER = [
  'point_id', 'point_name', 'device_id', 'device_name', 'protocol', 'current_address',
  'device_address', 'inferred_data_id', 'status', 'duplicate', 'conflicting_point_ids',
  'runtime_index_complete', 'template_points_included', 'indexed_points', 'reason',
]

export function exportMeterRepairPreviewCsv(result: MeterRepairScanResult): void {
  const rows = result.items.map((item) => [
    item.pointId, item.pointName, item.deviceId, item.deviceName, item.protocol,
    item.currentAddress, item.deviceAddress, item.inferredDataId ?? '',
    item.status, item.duplicate ? 'true' : 'false', item.conflictingPointIds.join('|'),
    result.scope.runtimeIndexComplete ? 'true' : 'false',
    result.scope.templatePointsIncluded ? 'true' : 'false',
    String(result.totals.indexedPoints), item.reason,
  ])
  // 公共 CSV 出口统一做公式注入防护和 BOM
  downloadTableCsv(HEADER, rows, `meter-address-repair-preview-${new Date().toISOString().slice(0, 10)}.csv`)
  ElMessage.success('已导出扫描预览，不会修改网关配置')
}
