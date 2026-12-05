import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { markRaw, nextTick } from 'vue'
import SubTabPanel from './SubTabPanel.vue'
import { useAuthStore } from '@/stores/auth'

const routeState = vi.hoisted(() => ({
  path: '/system',
  fullPath: '/system?tab=logs&sub=audit-log',
  query: { tab: 'logs', sub: 'audit-log' } as Record<string, unknown>,
}))
const routerReplace = vi.fn(() => Promise.resolve())

vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({ replace: routerReplace }),
}))

const tabs = [
  { name: 'realtime', label: '实时日志', component: markRaw({ template: '<div class="realtime" />' }) },
  { name: 'audit-log', label: '配置审计', component: markRaw({ template: '<div class="audit" />' }) },
]

function mountPanel() {
  return mount(SubTabPanel, {
    props: { tabs, fallback: 'realtime' },
    global: { stubs: { 'el-radio-group': false, 'el-radio-button': false } },
  })
}

describe('SubTabPanel 页签权限', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    routerReplace.mockClear()
    routeState.path = '/system'
    routeState.fullPath = '/system?tab=logs&sub=audit-log'
    routeState.query = { tab: 'logs', sub: 'audit-log' }
  })

  it('管理员可直达审计分段', () => {
    const auth = useAuthStore()
    auth.roleId = 'admin'
    const wrapper = mountPanel()

    expect(wrapper.findAll('.el-radio-button')).toHaveLength(2)
    expect(wrapper.find('.audit').exists()).toBe(true)
    expect(routerReplace).not.toHaveBeenCalled()
  })

  it('非管理员不渲染审计入口或组件，深链由守卫/面板送 403', async () => {
    const auth = useAuthStore()
    auth.roleId = 'operator'
    const wrapper = mountPanel()
    await nextTick()

    expect(wrapper.findAll('.el-radio-button')).toHaveLength(1)
    expect(wrapper.find('.audit').exists()).toBe(false)
    expect(wrapper.find('.realtime').exists()).toBe(false)
    expect(wrapper.find('.subtab-subtitle').exists()).toBe(false)
    expect(routerReplace).toHaveBeenCalledWith({
      name: 'Forbidden',
      query: { from: '/system?tab=logs&sub=audit-log' },
    })
  })

  it('会话内角色降级后，当前审计组件被撤下并跳 403', async () => {
    const auth = useAuthStore()
    auth.roleId = 'admin'
    const wrapper = mountPanel()
    expect(wrapper.find('.audit').exists()).toBe(true)

    auth.roleId = 'viewer'
    await nextTick()
    await nextTick()

    expect(wrapper.find('.audit').exists()).toBe(false)
    expect(routerReplace).toHaveBeenCalledWith(expect.objectContaining({ name: 'Forbidden' }))
  })
})
