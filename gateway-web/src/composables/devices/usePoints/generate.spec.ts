import { describe, expect, it } from 'vitest'
import { buildModbusAddressSeries } from './modbusAddress'
import { buildGeneratedPointPayloads } from './generate'

describe('buildGeneratedPointPayloads', () => {
  it('每个点位同时写对展示地址、0 基偏移、功能码与寄存器数', () => {
    const series = buildModbusAddressSeries('40001', 2, 2)!
    const payloads = buildGeneratedPointPayloads({
      namePrefix: '电表',
      slaveId: 7,
      deviceId: 'dev-1',
      bus: 'COM1',
      protocol: 'modbus',
      registerCount: 2,
      series,
    })

    expect(payloads).toHaveLength(2)
    expect(payloads[0]).toMatchObject({
      id: '电表_40001',
      name: '电表1',
      device_id: 'dev-1',
      bus: 'COM1',
      protocol: 'modbus',
      address: '40001',
      address_num: 0,
      function_code: 4,
      register_count: 2,
      slave_id: 7,
      writable: false,
    })
    expect(payloads[1]).toMatchObject({
      address: '40003',
      address_num: 2,
      function_code: 4,
      name: '电表2',
    })
  })

  it('名称前缀去除首尾空白，id 与名称不会出现多余空格', () => {
    const [payload] = buildGeneratedPointPayloads({
      namePrefix: ' 温度 ',
      slaveId: 1,
      deviceId: 'd',
      bus: 'b',
      protocol: 'modbus',
      registerCount: 1,
      series: buildModbusAddressSeries('30001', 1, 1)!,
    })
    expect(payload?.name).toBe('温度1')
    expect(payload?.id).toBe('温度_30001')
  })
})
