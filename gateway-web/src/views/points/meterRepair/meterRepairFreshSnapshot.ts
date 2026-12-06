import { exportPoints, getPointAddressIndex } from '@/api/acquisition/points'
import { listDevices } from '@/api/acquisition/devices'
import { getConfig } from '@/api/uplink/config'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'
import type { MeterRepairPointRef } from './meterAddressRepair'
import { usableAddressIndex } from './meterRepairScanSource'

/** 写回前重新读取的完整快照；任何一项缺失都不允许继续。 */
export interface MeterRepairFreshSnapshot {
  points: PointConfig[]
  devices: DeviceConfig[]
  buses: BusConfig[]
  /** DI 占用索引（索引可用时含模板展开点位）。 */
  occupancyPoints: MeterRepairPointRef[]
  runtimeIndexComplete: boolean
  templatePointsIncluded: boolean
}

/** 合并多组设备配置（后出现的覆盖先出现的同 id 设备）。 */
export function mergeDevices(...groups: DeviceConfig[][]): DeviceConfig[] {
  const map = new Map<string, DeviceConfig>()
  for (const group of groups) {
    for (const device of group) map.set(device.id, device)
  }
  return [...map.values()]
}

/**
 * 写回前的完整快照。
 *
 * 返回 null 表示不能安全写回：完整点位（export）或设备/总线配置读取失败，
 * 或索引存在但响应不完整、模板展开失败。
 */
export async function fetchMeterRepairFreshSnapshot(
  fallbackDevices: DeviceConfig[],
): Promise<MeterRepairFreshSnapshot | null> {
  const [indexed, exported, config, deviceList] = await Promise.allSettled([
    getPointAddressIndex(), exportPoints(), getConfig(), listDevices(),
  ])
  if (exported.status !== 'fulfilled' || config.status !== 'fulfilled') return null
  const points = Array.isArray(exported.value?.points) ? exported.value.points : null
  if (!points || exported.value?.total !== points.length) return null
  const configDevices = Array.isArray(config.value.devices) ? config.value.devices : []
  const configBuses = Array.isArray(config.value.buses) ? config.value.buses : []
  const listed = deviceList.status === 'fulfilled' && Array.isArray(deviceList.value) ? deviceList.value : []

  // 索引可用时必须包含模板展开点位；索引接口不存在（旧网关）时退回显式点位，
  // 模板设备由扫描器的 templateBlocked 保守阻断。
  let occupancyPoints: MeterRepairPointRef[] = points
  let templatePointsIncluded = false
  if (indexed.status === 'fulfilled') {
    const index = usableAddressIndex(indexed.value)
    if (!index || !index.templateExpanded) return null
    occupancyPoints = index.points
    templatePointsIncluded = true
  }

  return {
    points,
    devices: mergeDevices(fallbackDevices, configDevices, listed),
    buses: configBuses,
    occupancyPoints,
    runtimeIndexComplete: true,
    templatePointsIncluded,
  }
}
