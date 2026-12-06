import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ElMessage } from 'element-plus'
import { createPoint } from '@/api/acquisition/points'
import { usePointStep } from './usePointStep'

vi.mock('@/api/acquisition/points', () => ({
  createPoint: vi.fn(() => Promise.resolve({})),
  listPoints: vi.fn(() => Promise.resolve([])),
}))

vi.mock('element-plus', () => ({
  ElMessage: { warning: vi.fn(), success: vi.fn(), error: vi.fn() },
}))

/**
 * 向导补录点位的回归：地址必须由 5 位串换算出 address_num + function_code。
 *
 * 曾经的实现把 `address_num` 硬编码成 1、`function_code` 硬编码成 3，
 * 用户填什么地址都读 1 号寄存器 —— 点位「有数但全错」，现场极难排查。
 */
describe('usePointStep.addPoint', () => {
  const bus = { port_name: 'COM1', protocol: 'modbus_rtu' }
  const device = { id: 'dev1' }

  beforeEach(() => {
    vi.mocked(createPoint).mockClear()
    vi.mocked(ElMessage.warning).mockClear()
  })

  function payloadOf(): Record<string, unknown> {
    expect(createPoint).toHaveBeenCalledTimes(1)
    return vi.mocked(createPoint).mock.calls[0]![1] as Record<string, unknown>
  }

  it('40001 换算成输入寄存器偏移 0', async () => {
    const { manual, addPoint } = usePointStep()
    manual.value = { name: '电压', address: '40001', dataId: '', dataType: 'f32' }
    await addPoint(device, bus, 1)

    const p = payloadOf()
    expect(p.address).toBe('40001')
    expect(p.address_num).toBe(0)
    expect(p.function_code).toBe(4)
    expect(p.id).toBe('dev1_40001')
  })

  it('保持寄存器 30002 换算成偏移 1', async () => {
    const { manual, addPoint } = usePointStep()
    manual.value = { name: '电流', address: '30002', dataId: '', dataType: 'u16' }
    await addPoint(device, bus, 1)

    const p = payloadOf()
    expect(p.address_num).toBe(1)
    expect(p.function_code).toBe(3)
  })

  it('地址非法时不写接口，只提示', async () => {
    const { manual, addPoint } = usePointStep()
    manual.value = { name: '电压', address: 'abc', dataId: '', dataType: 'f32' }
    await addPoint(device, bus, 1)

    expect(createPoint).not.toHaveBeenCalled()
    expect(ElMessage.warning).toHaveBeenCalled()
  })

  it('DLT645 将设备通信地址与 data_id 分开，点位 id 使用 DI 避免多点冲突', async () => {
    const { manual, addPoint } = usePointStep()
    manual.value = { name: '电量', address: '', dataId: '00010000', dataType: 'u32' }
    await addPoint({ ...device, address: '000000000001' }, {
      port_name: 'COM2', protocol: 'dlt645', variant: null,
    }, 1)

    const p = payloadOf()
    expect(p.id).toBe('dev1_00010000')
    expect(p.address).toBe('000000000001')
    expect(p.data_id).toBe('00010000')
    expect(p.slave_id).toBeNull()
    expect(p.address_num).toBeNull()
    expect(p.function_code).toBeNull()
  })

  it('CJT188 按总线方言接受 4 位 DI，不再要求 14 位', async () => {
    const { manual, addPoint } = usePointStep()
    manual.value = { name: '瞬时流量', address: '', dataId: '901f', dataType: 'f32' }
    await addPoint({ ...device, address: '1' }, {
      port_name: 'COM3', protocol: 'cjt188', variant: '2004',
    }, 1)

    const p = payloadOf()
    expect(p.address).toBe('1')
    expect(p.data_id).toBe('901F')
    expect(p.id).toBe('dev1_901F')
  })

  it('表计 DI 非法时不创建点位，也不会把 DI 写进设备/点位 address', async () => {
    const { manual, addPoint } = usePointStep()
    manual.value = { name: '电量', address: '00010000', dataId: '', dataType: 'u32' }
    await addPoint({ ...device, address: 'meter-1' }, {
      port_name: 'COM2', protocol: 'dlt645',
    }, 1)

    expect(createPoint).not.toHaveBeenCalled()
    expect(ElMessage.warning).toHaveBeenCalledWith(expect.stringContaining('数据标识'))
  })

  it('其它非 Modbus 协议仍使用原始点位地址，不强行要求 data_id', async () => {
    const { manual, addPoint } = usePointStep()
    manual.value = { name: '运行状态', address: 'DB1.DBX0.0', dataId: '', dataType: 'bool' }
    await addPoint(device, { port_name: 'PLC1', protocol: 's7' }, 1)

    const p = payloadOf()
    expect(p.address).toBe('DB1.DBX0.0')
    expect(p.data_id).toBeNull()
    expect(p.id).toBe('dev1_DB1.DBX0.0')
  })
})
