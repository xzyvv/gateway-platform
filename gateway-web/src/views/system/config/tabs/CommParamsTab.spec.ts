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
 * 必须钉住的三条：
 *   1. 超时 / 重试次数 / 重试间隔在本页只读（唯一可写入口是接入工作台的「快速接入 › 总线」），
 *      且存在指向 /devices?tab=quick-setup 的跳转入口；
 *   2. 设备级字节序同样只读展示（唯一可写入口是「快速接入 › 点位」段的整批统一），
 *      本页不再提供下拉与「应用到该设备全部点位」，也不写宿主草稿；
 *   3. 只读态下外部推入新值也不写回：两处可写会让现场误判是否已保存，且草稿会覆盖
 *      工作台刚写入的值。
 */

const mocks = vi.hoisted(() => ({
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

import CommParamsTab from './CommParamsTab.vue'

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

beforeEach(() => {
  vi.clearAllMocks()
  wrappers.splice(0).forEach((w) => w.unmount())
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

describe('CommParamsTab 设备级字节序只读', () => {
  it('只展示当前字节序与已配置点位数，不提供下拉与整批应用入口', async () => {
    const points = [makePoint({ id: 'p1', byte_order: 'DCBA' }), makePoint({ id: 'p2' })]
    const wrapper = await mountTab({ points })

    // 整批统一已收敛到「快速接入 › 点位」：本页不再有第二个可写入口
    expect(wrapper.findAllComponents(ElSelect)).toHaveLength(0)
    expect(wrapper.findAll('button').some((b) => b.text().includes('应用到该设备全部点位'))).toBe(false)

    expect(wrapper.text()).toContain('DCBA')
    expect(wrapper.text()).toContain('2 个')
    // 只读展示不得改写草稿
    expect(points[0]!.byte_order).toBe('DCBA')
    expect(points[1]!.byte_order).toBeNull()
  })

  it('没有单独设置字节序的设备如实显示「未单独设置」', async () => {
    const wrapper = await mountTab({ points: [makePoint({ id: 'p1' })] })

    expect(wrapper.text()).toContain('未单独设置')
  })

  it('给出只读说明与指向快速接入的深链', async () => {
    const wrapper = await mountTab()

    expect(wrapper.text()).toContain('整批统一请前往「快速接入 › 点位」段')

    const jumps = wrapper.findAll('button').filter((b) => b.text().includes('前往快速接入'))
    expect(jumps).toHaveLength(2)
    await jumps[1]!.trigger('click')
    expect(mocks.push).toHaveBeenCalledWith(onboardingLink())
  })
})
