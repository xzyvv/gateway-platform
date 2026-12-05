import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import GlobalSessionBar from './GlobalSessionBar.vue'

/**
 * 全局会话条只负责展示/改选，目标状态来自 useObjectSession 单例。
 * 这里用真实 ref 模拟该边界，重点守住路由显隐、字段裁剪和复制完整链接。
 */
const { h } = await vi.hoisted(async () => {
  const { ref } = await import('vue')
  return {
    h: {
      route: { name: 'ProtocolConsoleHub', query: { tab: 'tester' } },
      bus: ref('COM1'),
      device: ref('dev-1'),
      point: ref('p-1'),
      protocol: ref('modbus'),
      busOptions: ref([{ label: 'COM1', value: 'COM1' }]),
      deviceOptions: ref([{ label: '1号表', value: 'dev-1' }]),
      pointOptions: ref([{ label: '温度 (float)', value: 'p-1' }]),
      loading: ref(false),
      pointsLoading: ref(false),
    },
  }
})

vi.mock('vue-router', () => ({
  useRoute: () => h.route,
}))

vi.mock('@/composables/acquisition/useObjectSession', () => ({
  useObjectSession: () => ({
    bus: h.bus,
    device: h.device,
    point: h.point,
    protocol: h.protocol,
    busOptions: h.busOptions,
    deviceOptions: h.deviceOptions,
    pointOptions: h.pointOptions,
    loading: h.loading,
    pointsLoading: h.pointsLoading,
  }),
}))

const copyText = vi.hoisted(() => vi.fn(async () => true))
vi.mock('@/utils/ui/clipboard', () => ({ copyText }))

vi.mock('@/composables/devices/protocolMeta', () => ({
  protocolLabel: { modbus: 'Modbus RTU' },
}))

async function settle() {
  await flushPromises()
  await nextTick()
}

describe('GlobalSessionBar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.route = { name: 'ProtocolConsoleHub', query: { tab: 'tester' } }
  })

  it('点位读写只显示设备与点位，不重复显示总线', () => {
    const wrapper = mount(GlobalSessionBar)
    expect(wrapper.find('[aria-label="当前会话设备"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="当前会话点位"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="当前会话总线"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Modbus RTU')
  })

  it('扫描页只显示总线；报文捕获与调试向导完全隐藏', async () => {
    h.route.query = { tab: 'register-scan' }
    const scan = mount(GlobalSessionBar)
    expect(scan.find('[aria-label="当前会话总线"]').exists()).toBe(true)
    expect(scan.find('[aria-label="当前会话设备"]').exists()).toBe(false)

    h.route.query = { tab: 'packet-capture' }
    const capture = mount(GlobalSessionBar)
    expect(capture.find('.global-session').exists()).toBe(false)

    h.route.query = { tab: 'debug-wizard' }
    const wizard = mount(GlobalSessionBar)
    expect(wizard.find('.global-session').exists()).toBe(false)
  })

  it('复制当前完整 URL，成功提示由 copyText 统一负责', async () => {
    window.history.replaceState({}, '', '/acquisition/console?tab=tester&device=dev-1&point=p-1')
    const wrapper = mount(GlobalSessionBar)
    await wrapper.find('.global-session-copy').trigger('click')
    await settle()

    expect(copyText).toHaveBeenCalledTimes(1)
    const args = copyText.mock.calls[0] as unknown as [string, string]
    expect(args[0]).toContain('/acquisition/console?tab=tester&device=dev-1&point=p-1')
    expect(args[1]).toContain('已复制链接')
  })
})
