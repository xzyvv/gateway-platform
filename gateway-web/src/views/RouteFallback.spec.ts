import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import RouteFallback from './RouteFallback.vue'
import { normalizeFallbackFrom } from '@/router/redirects'

const mockReplace = vi.fn()
const mockBack = vi.fn()
const mockLogout = vi.fn()
let mockRoute: {
  meta: Record<string, unknown>
  query: Record<string, unknown>
} = { meta: { fallbackKind: 'not-found' }, query: {} }

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ replace: mockReplace, back: mockBack }),
}))

vi.mock('../stores/auth', () => ({
  useAuthStore: () => ({ username: 'admin', roleId: 'admin', logout: mockLogout }),
}))

vi.mock('@/utils/ui/clipboard', () => ({ copyText: vi.fn() }))

const ElButtonStub = {
  name: 'ElButton',
  props: { type: { type: String, default: '' } },
  emits: ['click'],
  template: '<button type="button" @click="$emit(\'click\')"><slot /></button>',
}

function mountFallback() {
  return mount(RouteFallback, {
    global: {
      stubs: {
        ElButton: ElButtonStub,
        ElIcon: { template: '<span><slot /></span>' },
      },
    },
  })
}

function button(wrapper: ReturnType<typeof mountFallback>, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().includes(text))
  if (!target) throw new Error(`未找到按钮：${text}`)
  return target
}

describe('RouteFallback 异常页来源地址', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRoute = { meta: { fallbackKind: 'not-found' }, query: {} }
    window.history.replaceState(null, '', '/not-found')
  })

  it.each([
    ['/devices?device=dev-1#row', '/devices?device=dev-1#row'],
    ['//evil.example.com/phishing', ''],
    ['https://evil.example.com/', ''],
    ['/not-found?from=%2Foverview', ''],
    [`/devices?device=${'x'.repeat(2100)}`, ''],
    [['/devices', '/overview'], ''],
  ])('归一化 from=%s', (input, expected) => {
    expect(normalizeFallbackFrom(input)).toBe(expected)
  })

  it('直接打开 404 且无历史时只显示返回首页，点击回总览', async () => {
    mockRoute.query = { from: '/missing?x=1' }
    const wrapper = mountFallback()
    await nextTick()

    expect(wrapper.text()).toContain('访问路径：/missing?x=1')
    expect(wrapper.find('.fallback-actions').text()).not.toContain('返回上一页')
    await button(wrapper, '返回首页').trigger('click')
    expect(mockReplace).toHaveBeenCalledWith('/overview')
  })

  it('Vue Router 历史中存在站内上一页时，返回上一页调用 router.back', async () => {
    window.history.replaceState({ back: '/devices?tab=devices' }, '', '/forbidden')
    mockRoute = { meta: { fallbackKind: 'forbidden' }, query: { from: '/system/config' } }
    const wrapper = mountFallback()

    await button(wrapper, '返回上一页').trigger('click')
    expect(mockBack).toHaveBeenCalledOnce()
    expect(mockReplace).not.toHaveBeenCalled()
  })

  it('上一页为站外或异常页自身时不显示返回按钮', () => {
    window.history.replaceState({ back: '//evil.example.com/' }, '', '/not-found')
    const wrapper = mountFallback()
    expect(wrapper.find('.fallback-actions').text()).not.toContain('返回上一页')
  })

  it('403 切换账号后保留合法 from，登录成功可回到目标页', async () => {
    mockRoute = {
      meta: { fallbackKind: 'forbidden' },
      query: { from: '/system/config?tab=runtime-config#bus-1' },
    }
    const wrapper = mountFallback()

    await button(wrapper, '切换账号').trigger('click')
    expect(mockLogout).toHaveBeenCalledOnce()
    expect(mockReplace).toHaveBeenCalledWith({
      name: 'Login',
      query: { redirect: '/system/config?tab=runtime-config#bus-1' },
    })
  })

  it('非法 from 不进入诊断文本，切换账号回普通登录页', async () => {
    mockRoute = {
      meta: { fallbackKind: 'forbidden' },
      query: { from: '//evil.example.com/' },
    }
    const wrapper = mountFallback()

    expect(wrapper.text()).not.toContain('evil.example.com')
    await button(wrapper, '切换账号').trigger('click')
    expect(mockReplace).toHaveBeenCalledWith({ name: 'Login' })
  })
})
