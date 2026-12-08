import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElInputNumber, ElSelect } from 'element-plus'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import { onboardingLink } from '@/router/links'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'

/**
 * 运行参数 › 通信参数页签行为测试。
 *
 * 必须钉住的两条：
 *   1. 超时 / 重试次数 / 重试间隔在本页只读（唯一可写入口是接入工作台的「快速接入 › 总线」），
 *      且存在指向 /devices?tab=quick-setup 的跳转入口；
 *   2. 设备级字节序是显式动作：选择只做影响预览、不动草稿；二次确认后才写入宿主草稿，
 *      取消则草稿不变（落盘仍走「保存并应用」，不在本页直接写库）。
 */

const mocks = vi.hoisted(() => ({
  confirmAction: vi.fn(),
  push: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/system/config', query: {} as Record<string, string> }),
  useRouter: () => ({
    push: mocks.push,
    replace: vi.fn(),
    currentRoute: { value: { path: '/system/config', query: {} } },
  }),
}))
vi.mock('@/utils/ui/confirm', () => ({
  confirmAction: (...args: unknown[]) => mocks.confirmAction(...args),
}))
vi.mock('@/utils/ui/feedbackMessage', () => ({
  ElMessage: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    errorAction: vi.fn(),
  },
}))

import CommParamsTab from './CommParamsTab.vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'

function makeBus(over: Partial<BusConfig> = {}): BusConfig {
  return {
    port_name: 'COM3',
    baud_rate: 9600,
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    timeout_ms: 1000,
    protocol: 'modbus',
    retry_count: 2,
    retry_delay_ms: 200,
    de_pin: null,
    modbus_mode: 'rtu',
    dlt645_version: '2007',
    variant: null,
    asdu_addr_len: null,
    opcua: null,
    tcp_addr: null,
    tcp_concurrent: null,
    channel_capacity: 128,
    reconnect_backoff: { seconds: [1, 2, 5], jitter_ratio: 0 },
    ...over,
  } as BusConfig
}

function makeDevice(over: Partial<DeviceConfig> = {}): DeviceConfig {
  return {
    id: 'dev1',
    name: '电表',
    bus: 'COM3',
    protocol: 'modbus',
    address: '1',
    slave_id: 1,
    template: '',
    address_map: null,
    interval: 1,
    ...over,
  } as DeviceConfig
}

function makePoint(over: Partial<PointConfig> = {}): PointConfig {
  return defaultPointConfig({
    id: 'p1',
    name: '电压',
    device_id: 'dev1',
    bus: 'COM3',
    protocol: 'modbus',
    address: '40001',
    slave_id: 1,
    interval: 5,
    ...over,
  })
}

const wrappers: VueWrapper[] = []

async function settle(): Promise<void> {
  await flushPromises()
  await nextTick()
}

async function mountTab(
  props: { buses?: BusConfig[]; devices?: DeviceConfig[]; points?: PointConfig[] } = {},
) {
  const wrapper = mount(CommParamsTab, {
    props: {
      buses: props.buses ?? [makeBus()],
      devices: props.devices ?? [makeDevice()],
      points: props.points ?? [makePoint()],
    },
  })
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

function applyButton(wrapper: VueWrapper) {
  return wrapper.findAll('button').find((b) => b.text().includes('应用到该设备全部点位'))
}

beforeEach(() => {
  vi.clearAllMocks()
  wrappers.splice(0).forEach((w) => w.unmount())
  mocks.confirmAction.mockResolvedValue(true)
})

describe('CommParamsTab 总线通信参数只读', () => {
  it('超时 / 重试次数 / 重试间隔三个控件为禁用态，且不写回宿主草稿', async () => {
    const buses = [makeBus()]
    const wrapper = await mountTab({ buses })

    const numbers = wrapper.findAllComponents(ElInputNumber)
    expect(numbers).toHaveLength(3)
    for (const input of numbers) {
      expect(input.props('disabled')).toBe(true)
    }

    // 即使外部推入新值也只展示、不写回：可写入口唯一在接入工作台
    numbers[0]!.vm.$emit('update:modelValue', 5000)
    await settle()
    expect(buses[0]!.timeout_ms).toBe(1000)
    expect(buses[0]!.retry_count).toBe(2)
    expect(buses[0]!.retry_delay_ms).toBe(200)
  })

  it('给出只读说明与指向 /devices?tab=quick-setup 的跳转入口', async () => {
    const wrapper = await mountTab()

    expect(wrapper.text()).toContain('此处仅展示当前值')
    expect(wrapper.text()).toContain('快速接入 › 总线')

    const jump = wrapper.findAll('button').find((b) => b.text().includes('前往快速接入'))
    expect(jump).toBeTruthy()
    await jump!.trigger('click')

    // DeviceHub 即 /devices，页签 quick-setup
    expect(mocks.push).toHaveBeenCalledTimes(1)
    expect(mocks.push).toHaveBeenCalledWith(onboardingLink())
    expect(mocks.push.mock.calls[0]![0]).toEqual({ name: 'DeviceHub', query: { tab: 'quick-setup' } })
  })
})

describe('CommParamsTab 设备级字节序', () => {
  it('选择字节序不写草稿：只展示影响范围与将被覆盖的点位数量', async () => {
    const points = [makePoint({ id: 'p1', byte_order: 'DCBA' }), makePoint({ id: 'p2' })]
    const wrapper = await mountTab({ points })

    wrapper.findAllComponents(ElSelect)[0]!.vm.$emit('update:modelValue', 'CDAB')
    await settle()

    expect(wrapper.text()).toContain('将影响 2 个点位')
    expect(wrapper.text()).toContain('其中 1 个已单独设置字节序（会被覆盖）')
    // 选择阶段不得静默改写草稿
    expect(points[0]!.byte_order).toBe('DCBA')
    expect(points[1]!.byte_order).toBeNull()
  })

  it('二次确认后写入宿主草稿，并提示需「保存并应用」才生效', async () => {
    const points = [makePoint({ id: 'p1', byte_order: 'DCBA' }), makePoint({ id: 'p2' })]
    const wrapper = await mountTab({ points })

    wrapper.findAllComponents(ElSelect)[0]!.vm.$emit('update:modelValue', 'CDAB')
    await settle()
    await applyButton(wrapper)!.trigger('click')
    await settle()

    expect(mocks.confirmAction).toHaveBeenCalledTimes(1)
    expect(points.every((p) => p.byte_order === 'CDAB')).toBe(true)
    expect(ElMessage.success).toHaveBeenCalledWith(expect.stringContaining('保存并应用'))
  })

  it('取消二次确认则草稿不变', async () => {
    mocks.confirmAction.mockResolvedValue(false)
    const points = [makePoint({ id: 'p1', byte_order: 'DCBA' })]
    const wrapper = await mountTab({ points })

    wrapper.findAllComponents(ElSelect)[0]!.vm.$emit('update:modelValue', 'CDAB')
    await settle()
    await applyButton(wrapper)!.trigger('click')
    await settle()

    expect(mocks.confirmAction).toHaveBeenCalledTimes(1)
    expect(points[0]!.byte_order).toBe('DCBA')
  })

  it('该设备没有点位时不提供应用入口', async () => {
    const wrapper = await mountTab({ points: [] })

    wrapper.findAllComponents(ElSelect)[0]!.vm.$emit('update:modelValue', 'CDAB')
    await settle()

    expect(wrapper.text()).toContain('该设备没有可批量修改的点位')
    expect(applyButton(wrapper)!.attributes('disabled')).toBeDefined()
  })
})
