/**
 * 批量生成点位的 payload 组装。
 *
 * 单独抽出是为了锁住「5 位展示地址 ↔ address_num/function_code」的一致性：
 * 这三个字段若只填 address，后端采集仍按 address_num + function_code 寻址，
 * 会出现界面看着正确、现场读到别的寄存器。
 */
import type { PointConfig } from '@/api/types'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import type { ModbusAddressStep } from './modbusAddress'

export interface GeneratePointInput {
  namePrefix: string
  slaveId: number
  deviceId: string
  bus: string
  protocol: string
  registerCount: number
  series: ModbusAddressStep[]
}

export function buildGeneratedPointPayloads(input: GeneratePointInput): PointConfig[] {
  const prefix = input.namePrefix.trim()
  // 0xxxx/1xxxx 是位量，不存在「占多个寄存器」；只有 3xxxx/4xxxx 才使用输入的寄存器数。
  const registerCount = input.series[0]?.functionCode === 3 || input.series[0]?.functionCode === 4
    ? input.registerCount
    : 1
  return input.series.map((item, index) => defaultPointConfig({
    id: `${prefix.toLowerCase()}_${item.address}`,
    name: `${prefix}${index + 1}`,
    bus: input.bus,
    protocol: input.protocol,
    address: item.address,
    slave_id: input.slaveId,
    address_num: item.addressNum,
    function_code: item.functionCode,
    register_count: registerCount,
    device_id: input.deviceId,
  }))
}
