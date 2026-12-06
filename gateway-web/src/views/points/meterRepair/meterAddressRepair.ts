import type { BusConfig, DeviceConfig } from '@/api/types'
import {
  meterDataIdError,
  meterProtocolOf,
  normalizeMeterDataId,
} from '@/utils/device/protocolPointAddress'

/**
 * FE-N16 / FE-N18 只读扫描：上一批向导曾把 DLT645/CJT188 的 DI 写进 point.address。
 *
 * 这里只生成“如果确认旧数据语义，可怎样修复”的预览，不执行写入。
 * - ready：格式、设备地址、同设备 DI 占用和扫描范围均通过检查，仍需用户确认现场语义。
 * - review：缺少设备、address 已是设备地址、格式不合法、DI 冲突或扫描范围不完整。
 *
 * 不修改 point.id / name / 其它配置，避免影响历史数据和上行引用。
 */
export type MeterRepairStatus = 'ready' | 'review'

/**
 * 扫描所需的最小点位身份/寻址字段。
 *
 * 既可由完整 `PointConfig` 提供，也可直接使用轻量寻址索引
 * （`GET /api/point-tools/address-index`）的条目，避免为了只读核对而导出整份配置。
 */
export interface MeterRepairPointRef {
  id: string
  name?: string | null
  device_id?: string | null
  protocol: string
  address?: string | null
  data_id?: string | null
  bus: string
}

export interface MeterRepairItem {
  key: string
  pointId: string
  pointName: string
  deviceId: string
  deviceName: string
  protocol: string
  currentAddress: string
  deviceAddress: string
  /** 仅在 address 格式合法且不等于设备通信地址时给出，供用户核对。 */
  inferredDataId: string | null
  status: MeterRepairStatus
  /** 候选之间或候选与已有点位之间存在同设备 DI 冲突。 */
  duplicate: boolean
  /** 已占用目标 DI 的现有点位 ID；不包含本次同样缺 data_id 的候选。 */
  conflictingPointIds: string[]
  /** 非完整显式点位快照，不能排除未返回点位的占用。 */
  scopeBlocked: boolean
  /** 设备绑定模板，导出快照不含模板展开点位。 */
  templateBlocked: boolean
  reason: string
}

export interface MeterRepairScanTotals {
  scannedPoints: number
  /** 本次参与 DI 占用索引的运行期点位总数（显式 + 模板展开）。 */
  indexedPoints: number
  meterPoints: number
  missingDataId: number
  ready: number
  review: number
  duplicateDataId: number
  existingDataIdConflicts: number
  scopeBlocked: number
  templateBlocked: number
}

export interface MeterRepairScanResult {
  items: MeterRepairItem[]
  totals: MeterRepairScanTotals
  scope: {
    /** 索引是否完整覆盖运行期点位（显式 + 模板展开）。 */
    runtimeIndexComplete: boolean
    /** 索引是否包含模板展开点位；false 时模板设备仍需人工核对。 */
    templatePointsIncluded: boolean
  }
}

export interface MeterRepairScanOptions {
  /**
   * `points` 与 `occupancyPoints` 是否完整覆盖运行期点位（显式 + 模板展开），
   * 且读取过程没有失败。不完整时所有候选都不能给出 ready。
   */
  runtimeIndexComplete: boolean
  /**
   * `occupancyPoints` 是否已包含设备模板展开点位。
   * false 时绑定模板的设备保持保守人工核对，不能只看显式点位就判定无冲突。
   */
  templatePointsIncluded?: boolean
  /**
   * DI 占用索引使用的运行期点位；缺省与 `points` 相同（只有显式点位）。
   * 候选仍只从 `points` 生成——模板展开点位不能通过批量编辑写回。
   */
  occupancyPoints?: MeterRepairPointRef[]
}

interface ExistingDataIdPoint {
  pointId: string
  pointName: string
}

interface Candidate {
  key: string
  pointId: string
  pointName: string
  deviceId: string
  deviceName: string
  protocol: string
  currentAddress: string
  deviceAddress: string
  inferredDataId: string | null
  sameAsDeviceAddress: boolean
  formatError: string | null
  templateName: string
}

function pointDeviceId(point: MeterRepairPointRef): string {
  const camel = (point as MeterRepairPointRef & { deviceId?: string | null }).deviceId
  return (point.device_id ?? camel ?? '').trim()
}

/** 仅用于比较是否同一地址；不改变展示原值，也不把设备地址强行当成 HEX。 */
function canonicalAddress(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/^0x/i, '').replace(/\s+/g, '').toUpperCase()
}

function dataIdKey(deviceId: string, dataId: string): string {
  return `${deviceId}\u0000${normalizeMeterDataId(dataId).toUpperCase()}`
}

function formatPointIds(points: ExistingDataIdPoint[]): string {
  const ids = points.map((point) => point.pointId)
  const visible = ids.slice(0, 3).join('、')
  return ids.length > 3 ? `${visible} 等 ${ids.length} 条` : visible
}

export function scanMeterAddressRepair(
  points: MeterRepairPointRef[],
  devices: DeviceConfig[],
  buses: BusConfig[],
  options: MeterRepairScanOptions,
): MeterRepairScanResult {
  const deviceById = new Map(devices.map((device) => [device.id, device]))
  const busByName = new Map(buses.map((bus) => [bus.port_name, bus]))
  const candidates: Candidate[] = []
  // 候选只来自显式点位（可写回）；DI 占用则按运行期全集核对（含模板展开）。
  const occupancyPoints = options.occupancyPoints ?? points
  const templatePointsIncluded = options.templatePointsIncluded === true
  let meterPoints = 0
  let missingDataId = 0

  // 先索引所有已有 DI，而不是只比较本次缺 data_id 的候选。
  // 即使已有值格式非法，也按规范化后的原值参与冲突检查，避免漏报。
  const existingDataIds = new Map<string, ExistingDataIdPoint[]>()
  for (const point of occupancyPoints) {
    if (!meterProtocolOf(point.protocol)) continue
    const dataId = normalizeMeterDataId(point.data_id ?? '')
    const deviceId = pointDeviceId(point)
    if (!dataId || !deviceId) continue
    const key = dataIdKey(deviceId, dataId)
    const occupied = existingDataIds.get(key) ?? []
    occupied.push({
      pointId: point.id,
      pointName: point.name?.trim() || '（未命名点位）',
    })
    existingDataIds.set(key, occupied)
  }

  for (const point of points) {
    if (!meterProtocolOf(point.protocol)) continue
    meterPoints += 1
    if (normalizeMeterDataId(point.data_id ?? '')) continue
    missingDataId += 1

    const deviceId = pointDeviceId(point)
    const device = deviceById.get(deviceId)
    const currentAddress = point.address ?? ''
    const deviceAddress = device?.address?.trim() ?? ''
    const sameAsDeviceAddress = !!deviceAddress &&
      canonicalAddress(currentAddress) === canonicalAddress(deviceAddress)
    // 找到实际总线时按 variant 精确校验；总线配置缺失时传 undefined，
    // CJT188 的 4/14 位都可能是合法 DI，不能因扫描数据不完整而误报。
    const bus = busByName.get(point.bus)
    // bus 缺省时传 undefined：没有总线上下文，CJT188 兼容 4/14 位；
    // 找到了 bus 但 variant 为 null/'' 时传 null，按后端默认 Vendor7 校验。
    const formatError = meterDataIdError(
      point.protocol,
      currentAddress,
      bus ? bus.variant : undefined,
    )
    const inferredDataId = !sameAsDeviceAddress && !formatError
      ? normalizeMeterDataId(currentAddress).toUpperCase()
      : null

    candidates.push({
      key: point.id,
      pointId: point.id,
      pointName: point.name?.trim() || '（未命名点位）',
      deviceId,
      deviceName: device?.name || (deviceId || '未关联设备'),
      protocol: point.protocol,
      currentAddress,
      deviceAddress,
      inferredDataId,
      sameAsDeviceAddress,
      formatError,
      templateName: (device?.template ?? '').trim(),
    })
  }

  // 同设备多个候选推断出同一 DI：可能是重复点位，也可能是粘贴错位，必须先人工核对。
  const inferredGroups = new Map<string, number>()
  for (const item of candidates) {
    if (!item.inferredDataId || !item.deviceId) continue
    const key = dataIdKey(item.deviceId, item.inferredDataId)
    inferredGroups.set(key, (inferredGroups.get(key) ?? 0) + 1)
  }

  let ready = 0
  let review = 0
  let duplicateDataId = 0
  let existingDataIdConflicts = 0
  let scopeBlockedTotal = 0
  let templateBlockedTotal = 0
  const items: MeterRepairItem[] = candidates.map((candidate) => {
    const groupKey = candidate.inferredDataId && candidate.deviceId
      ? dataIdKey(candidate.deviceId, candidate.inferredDataId)
      : ''
    const groupSize = groupKey ? inferredGroups.get(groupKey) ?? 1 : 1
    const occupied = groupKey ? existingDataIds.get(groupKey) ?? [] : []
    const candidateDuplicate = groupSize > 1
    const existingConflict = occupied.length > 0
    const duplicate = candidateDuplicate || existingConflict
    const scopeBlocked = !options.runtimeIndexComplete
    const templateBlocked = !!candidate.templateName && !templatePointsIncluded
    const blockers: string[] = []

    if (!candidate.deviceId || !candidate.deviceAddress) {
      blockers.push('未找到所属设备或设备通信地址，无法确认旧 address 是 DI；请人工核对设备归属。')
    }
    if (candidate.sameAsDeviceAddress) {
      blockers.push('address 已等于设备通信地址，但 data_id 仍为空；无法从该列推断 DI，请查设备模板或现场表计。')
    }
    if (candidate.formatError) {
      blockers.push(`当前 address 不符合 DI 格式：${candidate.formatError}`)
    }
    if (candidateDuplicate) {
      blockers.push(`同设备 ${groupSize} 条缺 data_id 的候选点位会推断出相同 data_id ${candidate.inferredDataId}，请先确认是否重复点位或粘贴错位。`)
    }
    if (existingConflict) {
      blockers.push(`同设备已有点位使用 data_id ${candidate.inferredDataId}：${formatPointIds(occupied)}；迁移后会重复采集，请先核对或调整目标 DI。`)
    }
    if (scopeBlocked) {
      blockers.push('当前不是完整的运行期点位索引，无法排除未返回点位已占用该 data_id；请检查 /api/point-tools/address-index 读取结果后重扫。')
    }
    if (templateBlocked) {
      blockers.push(`所属设备绑定了模板「${candidate.templateName}」，但本次索引未包含模板展开点位，无法排除运行期 DI 冲突；请修复模板展开后重扫。`)
    }

    const status: MeterRepairStatus = blockers.length ? 'review' : 'ready'
    if (status === 'ready') {
      ready += 1
    } else {
      review += 1
      if (duplicate) duplicateDataId += 1
      if (existingConflict) existingDataIdConflicts += 1
    }
    if (scopeBlocked) scopeBlockedTotal += 1
    if (templateBlocked) templateBlockedTotal += 1

    const {
      sameAsDeviceAddress: _same,
      formatError: _format,
      templateName: _templateName,
      ...base
    } = candidate
    const reason = status === 'ready'
      ? '格式上像旧 DI，不同于设备通信地址，且本次运行期点位索引中未发现同设备重复 DI。预览为迁移 data_id、纠正 address；写入前仍需确认现场语义。'
      : blockers.join(' ')

    return {
      ...base,
      duplicate,
      conflictingPointIds: occupied.map((point) => point.pointId),
      scopeBlocked,
      templateBlocked,
      status,
      reason,
    }
  })

  return {
    items,
    totals: {
      scannedPoints: points.length,
      indexedPoints: occupancyPoints.length,
      meterPoints,
      missingDataId,
      ready,
      review,
      duplicateDataId,
      existingDataIdConflicts,
      scopeBlocked: scopeBlockedTotal,
      templateBlocked: templateBlockedTotal,
    },
    scope: {
      runtimeIndexComplete: options.runtimeIndexComplete,
      templatePointsIncluded,
    },
  }
}
