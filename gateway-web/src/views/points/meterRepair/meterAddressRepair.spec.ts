import { describe, expect, it } from 'vitest'
import { scanMeterAddressRepair as scanImpl } from './meterAddressRepair'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'

function device(overrides: Partial<DeviceConfig> = {}): DeviceConfig {
  return {
    id: 'meter1', name: '1 号电表', bus: 'COM1', protocol: 'dlt645',
    address: '000000000001', slave_id: null, template: '', address_map: null, interval: 5,
    ...overrides,
  }
}

function point(overrides: Partial<PointConfig> = {}): PointConfig {
  return {
    id: 'meter1_00010000', name: '正向有功电能', device_id: 'meter1', bus: 'COM1',
    protocol: 'dlt645', address: '00010000', data_id: null, slave_id: null,
    address_num: null, function_code: null, data_type: 'u32', interval: 5,
    ...overrides,
  } as PointConfig
}

function bus(overrides: Partial<BusConfig> = {}): BusConfig {
  return { port_name: 'COM1', protocol: 'dlt645', variant: null, ...overrides } as BusConfig
}

function scanMeterAddressRepair(
  points: Parameters<typeof scanImpl>[0],
  devices: Parameters<typeof scanImpl>[1],
  buses: Parameters<typeof scanImpl>[2] = [],
  options: Parameters<typeof scanImpl>[3] = { runtimeIndexComplete: true },
) {
  return scanImpl(points, devices, buses, options)
}

describe('scanMeterAddressRepair', () => {
  it('只把缺 data_id 且 address 像旧 DI 的表计点位列为可核对迁移，保留原 id', () => {
    const result = scanMeterAddressRepair([point()], [device()], [bus()])
    expect(result.totals).toMatchObject({ scannedPoints: 1, meterPoints: 1, missingDataId: 1, ready: 1, review: 0 })
    expect(result.items[0]).toMatchObject({
      pointId: 'meter1_00010000',
      currentAddress: '00010000',
      deviceAddress: '000000000001',
      inferredDataId: '00010000',
      status: 'ready',
      duplicate: false,
    })
  })

  it('已有 data_id、非表计协议和模板外普通点位不进入修复清单', () => {
    const result = scanMeterAddressRepair([
      point({ id: 'already', data_id: '00010000' }),
      point({ id: 'modbus', protocol: 'modbus', address: '40001' }),
      point({ id: 's7', protocol: 's7', address: 'DB1.DBX0.0' }),
    ], [device()])
    expect(result.items).toHaveLength(0)
    expect(result.totals.meterPoints).toBe(1)
    expect(result.totals.missingDataId).toBe(0)
  })

  it('address 已等于设备通信地址时不推断 DI，转人工核对', () => {
    const result = scanMeterAddressRepair([
      point({ address: '000000000001' }),
    ], [device()])
    expect(result.items[0]).toMatchObject({
      status: 'review', inferredDataId: null,
      reason: expect.stringContaining('已等于设备通信地址'),
    })
    expect(result.totals.ready).toBe(0)
  })

  it('缺少设备通信地址或设备关联时不自动纠正 address', () => {
    const noDevice = scanMeterAddressRepair([point({ device_id: 'missing' })], [device()])
    expect(noDevice.items[0]!.status).toBe('review')
    expect(noDevice.items[0]!.reason).toContain('未找到所属设备')

    const blankAddress = scanMeterAddressRepair([point()], [device({ address: '' })])
    expect(blankAddress.items[0]!.status).toBe('review')
    expect(blankAddress.items[0]!.deviceAddress).toBe('')
  })

  it('非法 DI 格式转人工，不生成看似可执行的迁移值', () => {
    const result = scanMeterAddressRepair([point({ address: 'not-a-di' })], [device()])
    expect(result.items[0]).toMatchObject({ status: 'review', inferredDataId: null })
    expect(result.items[0]!.reason).toContain('不符合 DI 格式')
  })

  it('同设备推断出重复 data_id 时两行都阻断，避免把重复/错位配置批量迁移', () => {
    const result = scanMeterAddressRepair([
      point({ id: 'p1', name: '点位一' }),
      point({ id: 'p2', name: '点位二' }),
    ], [device()])
    expect(result.totals.ready).toBe(0)
    expect(result.totals.review).toBe(2)
    expect(result.totals.duplicateDataId).toBe(2)
    expect(result.items.every((item) => item.duplicate)).toBe(true)
    expect(result.items[0]!.reason).toContain('相同 data_id')
  })

  it('CJT188 按实际总线 variant 校验；总线缺失时兼容 4/14 位', () => {
    const cjtDevice = device({ protocol: 'cjt188' })
    const shortPoint = point({ protocol: 'cjt188', address: '901F' })
    const vendorPoint = point({ id: 'vendor', protocol: 'cjt188', address: '901F00000100FF' })

    const wrongVariant = scanMeterAddressRepair([shortPoint], [cjtDevice], [
      bus({ protocol: 'cjt188', variant: 'vendor7' }),
    ])
    expect(wrongVariant.items[0]!.status).toBe('review')

    const rightVariant = scanMeterAddressRepair([shortPoint], [cjtDevice], [
      bus({ protocol: 'cjt188', variant: '2004' }),
    ])
    expect(rightVariant.items[0]!.status).toBe('ready')

    const noBus = scanMeterAddressRepair([shortPoint, vendorPoint], [cjtDevice])
    expect(noBus.items.every((item) => item.status === 'ready')).toBe(true)

    // 找到总线但 variant 为空：后端默认 Vendor7，不能误收 4 位 DI。
    const defaultVariant = scanMeterAddressRepair([shortPoint], [cjtDevice], [
      bus({ protocol: 'cjt188', variant: null }),
    ])
    expect(defaultVariant.items[0]!.status).toBe('review')
    expect(defaultVariant.items[0]!.reason).toContain('14')
  })

  it('候选目标已被同设备已有 data_id 占用时转人工，并给出占用点位 ID', () => {
    const result = scanMeterAddressRepair([
      point({ id: 'legacy-misplaced', name: '旧误存点位' }),
      point({ id: 'already-correct', name: '已有正确 DI', data_id: '00010000' }),
    ], [device()])

    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      pointId: 'legacy-misplaced',
      status: 'review',
      duplicate: true,
      conflictingPointIds: ['already-correct'],
    })
    expect(result.items[0]!.reason).toContain('已有点位使用 data_id 00010000')
    expect(result.items[0]!.reason).toContain('already-correct')
    expect(result.totals).toMatchObject({
      ready: 0,
      review: 1,
      duplicateDataId: 1,
      existingDataIdConflicts: 1,
    })
  })

  it('已有 DI 与候选仅大小写、0x 和空白不同也能识别为冲突', () => {
    const result = scanMeterAddressRepair([
      point({ id: 'candidate', address: '00 01 00 00' }),
      point({ id: 'occupant', data_id: '0x00010000' }),
    ], [device()])

    expect(result.items[0]).toMatchObject({
      status: 'review',
      duplicate: true,
      conflictingPointIds: ['occupant'],
    })
  })

  it('不同设备或不同协议的相同 DI 不算同设备冲突', () => {
    const otherDevice = device({ id: 'meter2', name: '2 号电表' })
    const result = scanMeterAddressRepair([
      point({ id: 'candidate' }),
      point({ id: 'other-device', device_id: 'meter2', data_id: '00010000' }),
      point({ id: 'modbus-existing', protocol: 'modbus', data_id: '00010000' }),
    ], [device(), otherDevice])

    expect(result.items[0]!.status).toBe('ready')
    expect(result.items[0]!.conflictingPointIds).toEqual([])
  })

  it('不完整索引中即使未见冲突也全部阻断 ready，并标明范围原因', () => {
    const result = scanMeterAddressRepair(
      [point({ id: 'current-page-only' })],
      [device()],
      [],
      { runtimeIndexComplete: false },
    )

    expect(result.scope.runtimeIndexComplete).toBe(false)
    expect(result.items[0]).toMatchObject({ status: 'review', scopeBlocked: true, duplicate: false })
    expect(result.items[0]!.reason).toContain('不是完整的运行期点位索引')
    expect(result.totals).toMatchObject({ ready: 0, review: 1, scopeBlocked: 1 })
  })

  it('模板设备的导出快照缺少展开点位，不能给出无冲突的 ready 结论', () => {
    const result = scanMeterAddressRepair(
      [point()],
      [device({ template: 'dlt645_3phase_generic' })],
    )

    expect(result.items[0]).toMatchObject({ status: 'review', templateBlocked: true })
    expect(result.items[0]!.reason).toContain('模板展开点位')
    expect(result.totals).toMatchObject({ ready: 0, templateBlocked: 1 })
  })

  it('模板展开点位进入占用索引后，模板设备候选可转 ready', () => {
    const result = scanMeterAddressRepair(
      [point()],
      [device({ template: 'dlt645_3phase_generic' })],
      [],
      {
        runtimeIndexComplete: true,
        templatePointsIncluded: true,
        occupancyPoints: [
          { id: 'p1', name: '电量', device_id: 'meter1', protocol: 'dlt645', address: '00010000', data_id: null, bus: 'COM1' },
          // 模板展开的另一条点位使用不同 DI，不构成冲突。
          { id: 'meter1_电压', name: '电压', device_id: 'meter1', protocol: 'dlt645', address: '00020000', data_id: '02010100', bus: 'COM1' },
        ],
      },
    )

    expect(result.items[0]).toMatchObject({ status: 'ready', templateBlocked: false })
    expect(result.totals).toMatchObject({ ready: 1, templateBlocked: 0, indexedPoints: 2 })
  })

  it('模板展开点位占用同一 DI 时阻断显式候选迁移', () => {
    const result = scanMeterAddressRepair(
      [point()],
      [device({ template: 'dlt645_3phase_generic' })],
      [],
      {
        runtimeIndexComplete: true,
        templatePointsIncluded: true,
        occupancyPoints: [
          { id: 'p1', name: '电量', device_id: 'meter1', protocol: 'dlt645', address: '00010000', data_id: null, bus: 'COM1' },
          { id: 'meter1_模板电量', name: '模板电量', device_id: 'meter1', protocol: 'dlt645', address: '00010000', data_id: '00010000', bus: 'COM1' },
        ],
      },
    )

    expect(result.items[0]).toMatchObject({
      status: 'review',
      templateBlocked: false,
      conflictingPointIds: ['meter1_模板电量'],
    })
    expect(result.items[0]!.reason).toContain('已有点位使用 data_id 00010000')
  })

  it('多个已有占用点位全部保留在结构化证据中，原因中最多展示三个 ID', () => {
    const result = scanMeterAddressRepair([
      point({ id: 'candidate' }),
      point({ id: 'old-1', data_id: '00010000' }),
      point({ id: 'old-2', data_id: '00010000' }),
      point({ id: 'old-3', data_id: '00010000' }),
      point({ id: 'old-4', data_id: '00010000' }),
    ], [device()])

    expect(result.items[0]!.conflictingPointIds).toEqual(['old-1', 'old-2', 'old-3', 'old-4'])
    expect(result.items[0]!.reason).toContain('old-1、old-2、old-3 等 4 条')
  })
})
