import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ConfigHub from './ConfigHub.vue'
import { useAuthStore } from '@/stores/auth'

const mocks = vi.hoisted(() => ({
  route: { path: '/system/config', query: { tab: 'runtime-config' } as Record<string, unknown> },
  replace: vi.fn(),
  getStatus: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRoute: () => mocks.route,
  useRouter: () => ({ replace: mocks.replace }),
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
vi.mock('./Wizard.vue', () => ({ default: { template: '<div />' } }))
vi.mock('./RuntimeConfig.vue', () => ({ default: { template: '<div />' } }))
vi.mock('./ConfigVersions.vue', () => ({ default: { template: '<div />' } }))
vi.mock('./ConfigTransfer.vue', () => ({ default: { template: '<div />' } }))

describe('ConfigHub 统一权限矩阵', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.getStatus.mockResolvedValue({ bus_count: 0, total_devices: 0, total_points: 0 })
  })

  it('config:write API Key 显示运行参数/版本/导入导出，而不是只有快速接入', async () => {
    const auth = useAuthStore()
    auth.roleId = 'operator'
    auth.credential = 'api_key'
    auth.scopes = ['config:write']
    const wrapper = mount(ConfigHub)
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('runtime-config')
    expect(text).toContain('config-versions')
    expect(text).toContain('config-io')
    // 侧栏「快速接入」的 activeTarget 也必须是 Hub 内真实存在的页签，不能被回退掉。
    expect(text).toContain('quick-setup')
    expect(wrapper.find('.fallback').text()).toBe('runtime-config')
  })

  it('points:write API Key 只显示快速接入，fallback 不指向无权的运行参数', async () => {
    const auth = useAuthStore()
    auth.roleId = 'operator'
    auth.credential = 'api_key'
    auth.scopes = ['points:write']
    const wrapper = mount(ConfigHub)
    await flushPromises()

    expect(wrapper.text()).toContain('quick-setup')
    expect(wrapper.text()).not.toContain('runtime-config')
    expect(wrapper.find('.fallback').text()).toBe('quick-setup')
  })

  it('主 token 管理员保留完整配置页', async () => {
    const auth = useAuthStore()
    auth.roleId = 'admin'
    auth.credential = 'primary'
    auth.scopes = ['*']
    const wrapper = mount(ConfigHub)
    await flushPromises()

    expect(wrapper.text()).toContain('config-versions')
    expect(wrapper.find('.fallback').text()).toBe('runtime-config')
  })
})
