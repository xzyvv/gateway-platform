import { describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import { createPointForm } from './form'
import type { PointRowView, PointsState } from './types'
import type { DeviceConfig, PointConfig, BusConfig } from '@/api/types'

const updatePoint = vi.hoisted(() => vi.fn())
const createPoint = vi.hoisted(() => vi.fn())
vi.mock('@/api/acquisition/points', () => ({
  createPoint: (...args: unknown[]) => createPoint(...args),
  updatePoint: (...args: unknown[]) => updatePoint(...args),
}))

function device(overrides: Partial<DeviceConfig> = {}): DeviceConfig {
  return {
    id: 'meter1', name: '电表', bus: 'COM2', protocol: 'dlt645', address: '000000000001',
    slave_id: null, template: 'tpl', address_map: null, interval: 5, ...overrides,
  }
}

function stateFor(dev: DeviceConfig, buses: BusConfig[] | null = null): PointsState {
  const selectedDevice = ref(dev.id)
  return {
    devices: ref([dev]),
    buses: ref(buses),
    selectedDevice,
    northInterval: ref(60),
    currentDeviceName: computed(() => dev.name),
    isUnmounted: () => false,
  } as unknown as PointsState
}

function dataIdRule(form: ReturnType<typeof createPointForm>) {
  const rules = form.pointRules.data_id
  const rule = (Array.isArray(rules) ? rules : [])[0] as unknown as {
    validator: (_rule: unknown, value: string | null, cb: (error?: Error) => void) => void
  }
  return rule
}

function row(overrides: Partial<PointConfig> = {}): PointRowView {
  return {
    id: 'p1', name: '电量', bus: 'COM2', protocol: 'dlt645',
    address: '00010000', data_id: null, slave_id: null, address_num: null,
    function_code: null, data_type: 'u32', interval: 5, deviceId: 'meter1',
    ...overrides,
  } as PointRowView
}

describe('point form meter addressing', () => {
  it('编辑历史误把 DI 当 address 的表计点位时，用设备通信地址纠正且保留待补 data_id', () => {
    const form = createPointForm(stateFor(device()), vi.fn())
    form.openEdit(row())
    expect(form.pointForm.address).toBe('000000000001')
    expect(form.pointForm.data_id).toBeNull()
    const rule = dataIdRule(form)
    const missing = vi.fn()
    rule.validator({}, null, missing)
    expect(missing).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('8 位'),
    }))
  })

  it('合法 DI 允许通过；非表计协议不套用 data_id 规则', () => {
    const form = createPointForm(stateFor(device()), vi.fn())
    const rule = dataIdRule(form)
    const ok = vi.fn()
    rule.validator({}, '00010000', ok)
    expect(ok).toHaveBeenCalledWith()

    form.pointForm.protocol = 's7'
    const irrelevant = vi.fn()
    rule.validator({}, null, irrelevant)
    expect(irrelevant).toHaveBeenCalledWith()
  })

  it('CJT188 总线方言未知时兼容 4 位与 14 位；明确 variant 后严格校验', () => {
    const unknown = createPointForm(stateFor(device({ protocol: 'cjt188' })), vi.fn())
    const unknownRule = dataIdRule(unknown)
    for (const dataId of ['901F', '901F00000100FF']) {
      const cb = vi.fn()
      unknownRule.validator({}, dataId, cb)
      expect(cb).toHaveBeenCalledWith()
    }

    const bus2004 = { port_name: 'COM2', protocol: 'cjt188', variant: '2004' } as BusConfig
    const form2004 = createPointForm(stateFor(device({ protocol: 'cjt188' }), [bus2004]), vi.fn())
    form2004.openCreate()
    const rule2004 = dataIdRule(form2004)
    const shortOk = vi.fn()
    rule2004.validator({}, '901F', shortOk)
    expect(shortOk).toHaveBeenCalledWith()
    const longRejected = vi.fn()
    rule2004.validator({}, '901F00000100FF', longRejected)
    expect(longRejected).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('4 位'),
    }))
    expect(form2004.currentBusVariant.value).toBe('2004')

    const busDefault = { port_name: 'COM2', protocol: 'cjt188', variant: null } as BusConfig
    const formDefault = createPointForm(stateFor(device({ protocol: 'cjt188' }), [busDefault]), vi.fn())
    formDefault.openCreate()
    const defaultRule = dataIdRule(formDefault)
    const shortRejected = vi.fn()
    defaultRule.validator({}, '901F', shortRejected)
    expect(shortRejected).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('14'),
    }))
  })
})
