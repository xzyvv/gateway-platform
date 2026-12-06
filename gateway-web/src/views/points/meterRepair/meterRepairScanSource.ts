import type { PointAddressEntry, PointsAddressIndexResult } from '@/api/acquisition/points'
import type { MeterRepairPointRef } from './meterAddressRepair'

/** 可用的寻址索引：条数自洽才算完整响应。 */
export interface UsableAddressIndex {
  points: PointAddressEntry[]
  templateExpanded: boolean
  templateError: string
}

/**
 * 校验 `/api/point-tools/address-index` 响应。
 *
 * `total !== points.length` 说明响应被截断，宁可当作不可用，也不能把不完整
 * 索引当成“没有冲突”。模板展开失败时仍返回索引，但 `templateExpanded=false`，
 * 由调用方转人工核对。
 */
export function usableAddressIndex(value: PointsAddressIndexResult | null | undefined): UsableAddressIndex | null {
  const points = Array.isArray(value?.points) ? value.points : null
  if (!value || !points || value.total !== points.length) return null
  return {
    points,
    templateExpanded: value.template_expanded === true,
    templateError: value.template_error ?? '',
  }
}

export interface ScanSourceInput {
  index: UsableAddressIndex | null
  exportedPoints: MeterRepairPointRef[] | null
  /** export 成功但响应不完整（points 缺失 / total 不一致）。 */
  exportIncomplete: boolean
  fallbackPoints: MeterRepairPointRef[]
}

export interface ScanSource {
  scanPoints: MeterRepairPointRef[]
  occupancyPoints: MeterRepairPointRef[]
  runtimeIndexComplete: boolean
  templatePointsIncluded: boolean
  warning: string
}

/**
 * 决定本轮扫描使用的候选/占用点位来源。
 *
 * 优先级：轻量寻址索引 → 完整 export → 当前页面清单。
 * - 候选只取显式点位（`source=config`），模板展开点位只参与占用核对；
 * - 索引模板展开失败时索引不完整，所有候选必须转人工。
 */
export function resolveScanSource(input: ScanSourceInput): ScanSource {
  if (input.index) {
    return {
      scanPoints: input.index.points.filter((point) => point.source === 'config'),
      occupancyPoints: input.index.points,
      runtimeIndexComplete: input.index.templateExpanded,
      templatePointsIncluded: input.index.templateExpanded,
      warning: input.index.templateExpanded
        ? ''
        : `运行期点位索引未能展开全部模板设备${input.index.templateError ? `（${input.index.templateError}）` : ''}，相关候选已转人工核对。`,
    }
  }
  if (input.exportedPoints) {
    return {
      scanPoints: input.exportedPoints,
      occupancyPoints: input.exportedPoints,
      runtimeIndexComplete: true,
      templatePointsIncluded: false,
      warning: '轻量寻址索引不可用，已降级为全量 export（不含模板展开点位）；模板设备仍需人工核对。',
    }
  }
  return {
    scanPoints: input.fallbackPoints,
    occupancyPoints: input.fallbackPoints,
    runtimeIndexComplete: false,
    templatePointsIncluded: false,
    warning: input.exportIncomplete
      ? '全量 export 响应不完整（points 缺失或 total 与实际点位数不一致），已降级为当前页面传入的点位；不能据此排除未返回点位的 DI 占用。'
      : '全量点位读取失败（轻量寻址索引与 export 均不可用，可能是权限不足），已降级为当前页面传入的点位；这不是全库扫描结果。',
  }
}
