import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'
import {
  meterDataIdError,
  meterProtocolOf,
  normalizeMeterDataId,
} from '@/utils/device/protocolPointAddress'

/**
 * FE-N16 只读扫描：上一批向导曾把 DLT645/CJT188 的 DI 写进 point.address。
 *
 * 这里只生成“如果确认旧数据语义，可怎样修复”的预览，不执行写入。
 * - ready：格式上像旧 DI，且能找到不同的设备通信地址；仍需用户确认现场语义。
 * - review：缺少设备、address 已是设备地址、格式不合法或推断 DI 重复，不能自动迁移。
 *
 * 不修改 point.id / name / 其它配置，避免影响历史数据和上行引用。
 */
export type MeterRepairStatus = 'ready' | 'review'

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
  /** ready 且无重复时才为 true；本批次没有写入动作。 */
  status: MeterRepairStatus
  duplicate: boolean
  reason: string
}

export interface MeterRepairScanTotals {
  scannedPoints: number
  meterPoints: number
  missingDataId: number
  ready: number
  review: number
  duplicateDataId: number
}

export interface MeterRepairScanResult {
  items: MeterRepairItem[]
  totals: MeterRepairScanTotals
}

function pointDeviceId(point: PointConfig): string {
  const camel = (point as PointConfig & { deviceId?: string | null }).deviceId
  return (point.device_id ?? camel ?? '').trim()
}

/** 仅用于比较是否同一地址；不改变展示原值，也不把设备地址强行当成 HEX。 */
function canonicalAddress(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/^0x/i, '').replace(/\s+/g, '').toUpperCase()
}

export function scanMeterAddressRepair(
  points: PointConfig[],
  devices: DeviceConfig[],
  buses: BusConfig[] = [],
): MeterRepairScanResult {
  const deviceById = new Map(devices.map((device) => [device.id, device]))
  const busByName = new Map(buses.map((bus) => [bus.port_name, bus]))
  const candidates: Array<Omit<MeterRepairItem, 'duplicate' | 'status' | 'reason'> & {
    sameAsDeviceAddress: boolean
    formatError: string | null
  }> = []
  let meterPoints = 0
  let missingDataId = 0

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
    })
  }

  // 同设备多个点位推断出同一 DI：可能是重复点位，也可能是粘贴错位，必须先人工核对。
  const inferredGroups = new Map<string, number>()
  for (const item of candidates) {
    if (!item.inferredDataId || !item.deviceId) continue
    const key = `${item.deviceId}\u0000${item.inferredDataId}`
    inferredGroups.set(key, (inferredGroups.get(key) ?? 0) + 1)
  }

  let ready = 0
  let review = 0
  let duplicateDataId = 0
  const items: MeterRepairItem[] = candidates.map((candidate) => {
    const groupKey = `${candidate.deviceId}\u0000${candidate.inferredDataId ?? ''}`
    const groupSize = candidate.inferredDataId && candidate.deviceId
      ? inferredGroups.get(groupKey) ?? 1
      : 1
    const duplicate = groupSize > 1
    const reasons: string[] = []

    if (!candidate.deviceId || !candidate.deviceAddress) {
      reasons.push('未找到所属设备或设备通信地址，无法确认旧 address 是 DI；请人工核对设备归属。')
    }
    if (candidate.sameAsDeviceAddress) {
      reasons.push('address 已等于设备通信地址，但 data_id 仍为空；无法从该列推断 DI，请查设备模板或现场表计。')
    }
    if (candidate.formatError) {
      reasons.push(`当前 address 不符合 DI 格式：${candidate.formatError}`)
    }
    if (duplicate) {
      reasons.push(`同设备 ${groupSize} 条点位会得到相同 data_id，请先确认是否重复点位或粘贴错位。`)
    }

    const status: MeterRepairStatus = reasons.length ? 'review' : 'ready'
    if (status === 'ready') {
      ready += 1
      reasons.push('格式上像旧 DI，且不同于设备通信地址。预览为迁移 data_id、纠正 address；写入前仍需确认现场语义。')
    } else {
      review += 1
      if (duplicate) duplicateDataId += 1
    }

    const { sameAsDeviceAddress: _same, formatError: _format, ...base } = candidate
    return { ...base, duplicate, status, reason: reasons.join(' ') }
  })

  return {
    items,
    totals: {
      scannedPoints: points.length,
      meterPoints,
      missingDataId,
      ready,
      review,
      duplicateDataId,
    },
  }
}
