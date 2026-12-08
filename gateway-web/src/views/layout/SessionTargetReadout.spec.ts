import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import SessionTargetReadout from './SessionTargetReadout.vue'

/**
 * FE-11：设备/点位/历史/质量页的会话条是**只读展示**。
 *
 * 重点守住三件事：
 * 1. 不调用 useObjectSession —— 它会把裸 bus/device/point 双向同步进地址栏，
 *    而设备/点位清单的 action=edit 深链正是读这两个裸键定位目标；
 * 2. 不调用 useDebugTargets —— 它会 onMounted 拉设备与配置；只读条不应新增请求；
 * 3. 没有已选目标时整条不渲染 —— 空在这里是「没有目标」，不是「全部」。
 */
const { h } = await vi.hoisted(async () => {
  const { ref } = await import('vue')
  return {
    h: {
      route: { name: 'DeviceHub', query: { tab: 'devices' } as Record<string, unknown> },
      bus: ref('COM1'),
      device: ref('dev-1'),
      point: ref('p-1'),
    },
  }
})

vi.mock('vue-router', () => ({
  useRoute: () => h.route,
}))

const sessionMocks = vi.hoisted(() => ({
  useObjectSession: vi.fn(() => {
    throw new Error('只读条不得调用 useObjectSession（会写地址栏）')
  }),
}))
vi.mock('@/composables/acquisition/useObjectSession', () => ({
  useObjectSession: sessionMocks.useObjectSession,
  useSharedPointTarget: () => h.point,
}))

const targetMocks = vi.hoisted(() => ({ useDebugTargets: vi.fn() }))
vi.mock('@/composables/acquisition/useDebugTargets', () => ({
  useDebugTargets: targetMocks.useDebugTargets,
  useSharedDebugTarget: () => ({ selectedBus: h.bus, selectedDeviceId: h.device }),
}))

describe('SessionTargetReadout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.route = { name: 'DeviceHub', query: { tab: 'devices' } }
    h.bus.value = 'COM1'
    h.device.value = 'dev-1'
    h.point.value = 'p-1'
  })

  it('设备清单：只显示总线与设备，不显示点位，也不出现任何下拉', () => {
    const wrapper = mount(SessionTargetReadout)
    expect(wrapper.find('[aria-label="当前会话总线（只读）"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="当前会话设备（只读）"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="当前会话点位（只读）"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('总线 COM1')
    expect(wrapper.text()).toContain('设备 dev-1')
    expect(wrapper.find('select').exists()).toBe(false)
    expect(wrapper.find('.el-select').exists()).toBe(false)
    expect(wrapper.text()).toContain('不会改动本页的筛选条件')
  })

  it('点位清单与历史/质量：显示设备与点位，不重复显示总线', () => {
    for (const [name, tab] of [
      ['PointHub', 'points'],
      ['DataPipelineHub', 'history'],
      ['DataPipelineHub', 'data-quality'],
    ] as const) {
      h.route = { name, query: { tab } }
      const wrapper = mount(SessionTargetReadout)
      expect(wrapper.find('[aria-label="当前会话总线（只读）"]').exists(), `${name}/${tab}`).toBe(false)
      expect(wrapper.find('[aria-label="当前会话设备（只读）"]').exists(), `${name}/${tab}`).toBe(true)
      expect(wrapper.find('[aria-label="当前会话点位（只读）"]').exists(), `${name}/${tab}`).toBe(true)
    }
  })

  it('没有已选目标时整条不渲染：空是「没有目标」，不是「全部」', () => {
    h.bus.value = ''
    h.device.value = ''
    h.point.value = ''
    const wrapper = mount(SessionTargetReadout)
    expect(wrapper.find('.session-readout').exists()).toBe(false)

    // 只选了总线也照常显示（只显示已选的那一项）
    h.bus.value = 'COM1'
    const partial = mount(SessionTargetReadout)
    expect(partial.find('.session-readout').exists()).toBe(true)
    expect(partial.find('[aria-label="当前会话设备（只读）"]').exists()).toBe(false)
  })

  it('不写地址栏、不新增请求：不调用 useObjectSession / useDebugTargets', () => {
    mount(SessionTargetReadout)
    expect(sessionMocks.useObjectSession).not.toHaveBeenCalled()
    expect(targetMocks.useDebugTargets).not.toHaveBeenCalled()
  })

  it('可改选页（点位读写）与隐藏页不渲染只读条', () => {
    h.route = { name: 'ProtocolConsoleHub', query: { tab: 'tester' } }
    expect(mount(SessionTargetReadout).find('.session-readout').exists()).toBe(false)

    h.route = { name: 'OverviewHub', query: {} }
    expect(mount(SessionTargetReadout).find('.session-readout').exists()).toBe(false)
  })
})
