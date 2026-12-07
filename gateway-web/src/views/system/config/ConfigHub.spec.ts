import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ConfigHub from './ConfigHub.vue'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  getStatus: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock('@/api/system/status', () => ({
  getStatus: mocks.getStatus,
}))
vi.mock('@/views/layout/HubShell.vue', () => ({
  default: {
    name: 'HubShell',
    props: ['tabs', 'fallbackTab'],
    template: '<div class="hub-stub"><span class="fallback">{{ fallbackTab }}</span><span v-for="tab in tabs" :key="tab.name" class="tab-name">{{ tab.name }}</span><slot name="toolbar" /></div>',
  },
}))
vi.mock('./RuntimeConfig.vue', () => ({ default: { template: '<div />' } }))
vi.mock('./ConfigVersions.vue', () => ({ default: { template: '<div />' } }))
vi.mock('./ConfigTransfer.vue', () => ({ default: { template: '<div />' } }))

describe('ConfigHub 接入入口收口', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.getStatus.mockResolvedValue({ bus_count: 0, total_devices: 0, total_points: 0 })
  })

  it('只声明三个配置页签：接入工作台已归位到设备 Hub，不再有 quick-setup', async () => {
    const wrapper = mount(ConfigHub)
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('runtime-config')
    expect(text).toContain('config-versions')
    expect(text).toContain('config-io')
    expect(text).not.toContain('quick-setup')
    expect(wrapper.find('.fallback').text()).toBe('runtime-config')
  })

  it('接入未完成时提示卡跳设备域接入工作台（唯一入口）', async () => {
    const wrapper = mount(ConfigHub)
    await flushPromises()

    const button = wrapper.findAll('button').find((b) => b.text().includes('打开首次接入向导'))
    expect(button, '接入未完成时应展示入口卡片').toBeTruthy()
    await button!.trigger('click')

    expect(mocks.push).toHaveBeenCalledWith({
      name: 'DeviceHub',
      query: { tab: 'quick-setup' },
    })
  })

  it('三步全部完成后不再展示入口卡片', async () => {
    mocks.getStatus.mockResolvedValue({ bus_count: 1, total_devices: 1, total_points: 1 })
    const wrapper = mount(ConfigHub)
    await flushPromises()

    expect(wrapper.findAll('button').some((b) => b.text().includes('接入向导'))).toBe(false)
  })

  it('状态接口不可用时保留入口：不能因探测失败把新人的入口藏起来', async () => {
    mocks.getStatus.mockRejectedValue(new Error('offline'))
    const wrapper = mount(ConfigHub)
    await flushPromises()

    expect(wrapper.findAll('button').some((b) => b.text().includes('打开首次接入向导'))).toBe(true)
  })
})
