/**
 * C2：概览纳入 Hub 壳的行为契约。
 *
 * 改造前运行总览 / 实时数据是两个独立路由页，是全站唯一不套 HubShell 的业务域。
 * 这里锁住四件事：
 *   1. 页签声明：只有「运行总览」「实时数据」两个页签，裸路径落默认页签并补全 ?tab=
 *   2. 两个既有页面作为页签内容原样挂载（切走即卸载，不常驻 WebSocket / 图表）
 *   3. 旧路径 /overview/realtime 重定向到 ?tab=realtime 且保留筛选参数；旧页签名走 aliases
 *   4. 布局设置偏好（localStorage）仍然驱动模块显隐，入口按钮仍在
 * 变异验证：把 tabs 里的 realtime 页签删掉 → 用例 1/2 失败；
 *           把路由重定向目标改回 /overview/realtime → 用例 3 失败；
 *           把 isVisible 换成恒 true → 用例 4 失败。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { routes } from '@/router/routes'
import { getRedirectTarget } from '@/router/redirects'

// 布局偏好必须先于被测模块落库：useDashboardLayout 的 sections 是模块级单例，
// 首次 import 时读取 localStorage，测试里再写就来不及了。
vi.hoisted(() => {
  localStorage.setItem('gw_dashboard_layout', JSON.stringify([
    { key: 'attention', label: '需要关注', visible: true, order: 1 },
    { key: 'health', label: '组件健康', visible: true, order: 4 },
    { key: 'devices', label: '设备列表', visible: false, order: 5 },
  ]))
})

const m = vi.hoisted(() => ({
  route: {
    path: '/overview',
    fullPath: '/overview',
    query: {} as Record<string, string>,
    meta: { title: '概览' },
  },
  replace: vi.fn(),
  push: vi.fn(),
}))

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  const { reactive } = await import('vue')
  m.route = reactive({
    path: '/overview',
    fullPath: '/overview',
    query: {} as Record<string, string>,
    meta: { title: '概览' },
  })
  return {
    ...actual,
    useRoute: () => m.route,
    useRouter: () => ({ replace: m.replace, push: m.push }),
  }
})

// 数据层只保留「布局偏好走真实实现」这一条：模块显隐由真实 useDashboardLayout 决定，
// 其余字段给最小可用值，避免测试里真的发请求 / 起轮询。
vi.mock('@/composables/dashboard/useDashboardData', async () => {
  const { ref, reactive, computed } = await vi.importActual<typeof import('vue')>('vue')
  const { useDashboardLayout } = await vi.importActual<typeof import('@/composables/dashboard/useDashboardLayout')>(
    '@/composables/dashboard/useDashboardLayout',
  )
  return {
    useDashboardData: () => {
      const { sections, toggle, reset } = useDashboardLayout()
      return {
        showLayout: ref(false),
        layoutSections: sections,
        layoutToggle: toggle,
        layoutReset: reset,
        isVisible: (key: string) => sections.value.find((s) => s.key === key)?.visible !== false,
        goDevice: vi.fn(),
        summary: reactive({
          onlineDevices: 5,
          totalDevices: 10,
          totalPoints: 100,
          buses: 3,
          alerts: 2,
          collectToday: 5000,
          gatewayOnline: true,
        }),
        ringBg: () => 'conic-gradient(red 0deg)',
        formatNum: (n: number) => String(n),
        version: reactive({ version: '1.0.0', build_time: '2024-01-01', git_hash: 'abc123' }),
        deviceList: ref([{ id: 'd1', name: 'dianbiao1' }]),
        loading: ref(false),
        overallStatus: computed(() => ({ value: 'ok' as const, label: '正常', type: 'success' as const })),
        healthSignals: computed(() => [
          {
            id: 'device-offline',
            severity: 'warning' as const,
            title: '3 台设备离线',
            detail: '在线 7/10 台',
            action: '查看设备管理',
            to: { path: '/devices' },
          },
        ]),
        lastUpdate: ref(new Date('2024-01-01T00:00:00Z')),
        lastUpdateText: ref('刚刚'),
        dataStale: ref(false),
        dataStaleText: ref('离线旧数据'),
      }
    },
  }
})

// 重型子组件打桩：DeviceSummary 与 RealtimeMonitor 各自有图表 / WebSocket 依赖，
// 这里只验证「Hub 挂载了哪个页面」，不重复它们自己的行为测试。
vi.mock('@/components/overview/DeviceSummary.vue', () => ({
  default: { name: 'DeviceSummary', template: '<div class="device-summary-stub" />' },
}))
vi.mock('./RealtimeMonitor.vue', () => ({
  // __esModule：让 defineAsyncComponent 取 default，而不是把模块命名空间本身当组件
  //（测试工具会探测命名空间上的 __isTeleport，未定义即抛错）
  __esModule: true,
  default: { name: 'RealtimeMonitor', template: '<div class="realtime-stub">实时数据页签内容</div>' },
}))

import OverviewHub from './OverviewHub.vue'

async function settle() {
  await flushPromises()
  await nextTick()
}

async function mountHub() {
  const wrapper = mount(OverviewHub, { global: { mocks: { $router: { push: m.push } } } })
  await settle()
  return wrapper
}

// 用例结束后卸载 Hub：否则异步页签组件与 Element Plus 的监听会在 runner 关闭后才结算
enableAutoUnmount(afterEach)

describe('OverviewHub 概览 Hub', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.route.query = {}
    m.route.fullPath = '/overview'
  })

  it('只声明运行总览 / 实时数据两个页签，裸路径落默认页签并补全 URL', async () => {
    const wrapper = await mountHub()

    expect(wrapper.findAll('.hub-nav-item').map((n) => n.text())).toEqual(['运行总览', '实时数据'])
    // 页面名由 Hub 页头承担（= 路由 meta.title），页内不再重复渲染页面名
    expect(wrapper.find('h1.hub-body-title').text()).toBe('概览')
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'overview' } })
  })

  it('两个既有页面作为页签内容挂载：默认渲染运行总览，切到实时数据后旧页卸载', async () => {
    const wrapper = await mountHub()
    expect(wrapper.find('.dashboard').exists()).toBe(true)
    expect(wrapper.find('.realtime-stub').exists()).toBe(false)

    await wrapper.findAll('.hub-nav-item')[1]!.trigger('click')
    await settle()

    expect(wrapper.find('.realtime-stub').exists()).toBe(true)
    // 切走即卸载：实时数据的 WebSocket / 图表不会与总览同时常驻
    expect(wrapper.find('.dashboard').exists()).toBe(false)
  })

  it('深链 ?tab=realtime 直接挂载实时数据页签', async () => {
    m.route.query = { tab: 'realtime' }
    m.route.fullPath = '/overview?tab=realtime'
    const wrapper = await mountHub()

    expect(wrapper.find('.realtime-stub').exists()).toBe(true)
    expect(wrapper.find('.dashboard').exists()).toBe(false)
  })

  it('旧页签名 ?tab=realtime-monitor 由 aliases 落到实时数据页签', async () => {
    m.route.query = { tab: 'realtime-monitor' }
    m.route.fullPath = '/overview?tab=realtime-monitor'
    const wrapper = await mountHub()

    expect(wrapper.find('.realtime-stub').exists()).toBe(true)
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'realtime', sub: 'realtime-monitor' } })
  })

  it('布局设置偏好仍生效：已隐藏的模块不渲染，入口按钮与可见模块照常', async () => {
    const wrapper = await mountHub()

    // 落库的偏好把「设备列表」关掉了：Hub 壳不得绕过它
    expect(wrapper.find('.device-summary-stub').exists()).toBe(false)
    expect(wrapper.findAll('button').some((b) => b.text().includes('布局设置'))).toBe(true)
    // 仍可见的模块与结论照常渲染
    expect(wrapper.text()).toContain('查看健康报告')
    expect(wrapper.text()).toContain('1 项提醒待处理')
  })

  it('概览落在 /overview 的 Hub 路由上，旧 /overview/realtime 重定向到实时数据页签并保留参数', async () => {
    const hub = routes.find((r) => r.path === '/overview')
    expect(hub?.name).toBe('OverviewHub')
    expect(hub?.meta?.hub).toBe(true)

    const legacy = routes.find((r) => r.path === '/overview/realtime')
    expect(getRedirectTarget(legacy?.redirect)).toBe('/overview?tab=realtime')

    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/overview/realtime?fav=1')
    const landed = new URL(router.currentRoute.value.fullPath, 'https://gateway.invalid')
    expect(landed.pathname).toBe('/overview')
    expect(landed.searchParams.get('tab')).toBe('realtime')
    // 旧地址自带的页面筛选参数不能被重定向吞掉
    expect(landed.searchParams.get('fav')).toBe('1')
  })
})
