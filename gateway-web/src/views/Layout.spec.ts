/**
 * Layout 壳层行为测试。
 *
 * 壳层只该做「装配 + 跨组件状态」，但其中几条逻辑直接影响现场操作：
 * - 窄屏必须切抽屉（折成 64px 图标列会让分组名全不可见）；
 * - 键盘快捷键不能在输入框里误触发；
 * - 安全风险横幅只在首次会话出现一次，避免长期占掉首屏；
 * - 登出要先确认再清理，并中断全部在途请求；
 * - 断连续传页不再重复强调「队列积压」。
 * 子组件与数据源全部替换为桩，断言聚焦壳层自身。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { nextTick } from 'vue'

const tierSet = vi.hoisted(() => vi.fn())
const tierRefresh = vi.hoisted(() => vi.fn())
const abortAllInflight = vi.hoisted(() => vi.fn())
const confirmAction = vi.hoisted(() => vi.fn())
const checkHealth = vi.hoisted(() => vi.fn())
const refreshGateways = vi.hoisted(() => vi.fn())
const loadProtocolMeta = vi.hoisted(() => vi.fn())
const clockBox = vi.hoisted(() => ({ api: null as Record<string, unknown> | null }))
const swBox = vi.hoisted(() => ({ api: null as Record<string, unknown> | null }))

vi.mock('@/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api')>()
  return { ...actual, abortAllInflight }
})
vi.mock('../utils/ui/confirm', () => ({ confirmAction }))
vi.mock('@/stores/tier', () => ({
  useTierStore: () => ({ setTier: tierSet, refreshFromLicense: tierRefresh }),
}))
vi.mock('@/composables/devices/protocolMeta', () => ({ loadProtocolMeta }))
vi.mock('@/composables/core/useHubContext', async () => {
  const { ref } = await import('vue')
  return { useHubContext: () => ({ hubTabLabel: ref('采集总览') }) }
})
vi.mock('@/composables/system/useDiagnosticExport', () => ({
  useDiagnosticExport: () => ({ exportDiagnostic: vi.fn() }),
}))
vi.mock('@/composables/layout/useLayoutClock', async () => {
  const { ref, computed } = await import('vue')
  clockBox.api = {
    now: ref('12:00:00'),
    nowTs: ref(Date.now()),
    healthOk: ref(true),
    healthOkClass: computed(() => ({ healthy: true, warning: false, unknown: false })),
    healthOkText: computed(() => '服务在线'),
    anomalyCount: computed(() => 0),
    checkHealth,
    gatewayUnreachable: ref(false),
    gatewayDegraded: ref(false),
    degradedComponents: ref([] as string[]),
    staleSeconds: ref(null),
    failStreak: ref(0),
    queueLen: ref(0),
    username: ref('admin'),
    readUsername: vi.fn(),
    isDark: computed(() => false),
    toggleTheme: vi.fn(),
    __internal: { unmounted: false, clockTimerActive: false, healthTimerActive: false },
  }
  return { useLayoutClock: () => clockBox.api }
})
vi.mock('@/composables/layout/useGatewaySwitcher', async () => {
  const { ref } = await import('vue')
  swBox.api = {
    showScanDialog: ref(false),
    isScanning: ref(false),
    scanResults: ref([]),
    isSwitchingGateway: ref(false),
    refreshGateways,
    addDiscoveredGateway: vi.fn(),
    performLanScan: vi.fn(),
  }
  return { useGatewaySwitcher: () => swBox.api }
})

/** 子组件桩：只保留壳层关心的插槽/emits，避免引入真实网络与图表依赖 */
vi.mock('./layout/Sidebar.vue', () => ({
  default: { name: 'Sidebar', props: ['collapsed'], emits: ['update:collapsed'], template: '<aside class="sidebar-stub" />' },
}))
vi.mock('./layout/Topbar.vue', () => ({
  default: {
    name: 'Topbar',
    props: ['collapsed', 'mobile', 'clock', 'gatewaySwitcher', 'title', 'group', 'hubTab', 'securityWarnings'],
    template: '<header class="topbar-stub" />',
  },
}))
vi.mock('./layout/GatewayScanDialog.vue', () => ({
  default: {
    name: 'GatewayScanDialog',
    props: ['modelValue', 'scanning', 'results', 'addDisabled'],
    emits: ['update:modelValue', 'add', 'rescan'],
    template: '<div class="scan-dialog-stub" />',
  },
}))
vi.mock('./layout/LicenseDialog.vue', () => ({
  default: { name: 'LicenseDialog', props: ['modelValue'], emits: ['update:modelValue'], template: '<div />' },
}))
vi.mock('./layout/ShortcutHelpDialog.vue', () => ({
  default: { name: 'ShortcutHelpDialog', props: ['modelValue'], emits: ['update:modelValue'], template: '<div />' },
}))
vi.mock('./layout/RequestMonitor.vue', () => ({
  default: { name: 'RequestMonitor', props: ['open'], emits: ['update:open'], template: '<div class="request-monitor-stub" />' },
}))
vi.mock('../components/ConnectivityBanner.vue', () => ({
  default: {
    name: 'ConnectivityBanner',
    props: ['unreachable', 'degraded', 'components', 'queueLen', 'staleSeconds', 'failStreak', 'retrying'],
    emits: ['retry'],
    template: '<div class="conn-banner-stub" />',
  },
}))
vi.mock('../components/PageErrorBoundary.vue', () => ({
  default: { name: 'PageErrorBoundary', template: '<div><slot /></div>' },
}))

import Layout from './Layout.vue'
import { useAuthStore } from '@/stores/auth'
import { globalGet, scopedGet, scopedSet } from '@/utils/storage/gatewayStorage'

const wrappers: Array<{ unmount: () => void }> = []

function setInnerWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, writable: true, configurable: true })
  window.dispatchEvent(new Event('resize'))
}

async function mountLayout(
  path = '/',
  prepare?: (auth: ReturnType<typeof useAuthStore>) => void,
): Promise<{ wrapper: ReturnType<typeof mount>; router: Router; auth: ReturnType<typeof useAuthStore> }> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const auth = useAuthStore()
  prepare?.(auth)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      // 命名路由：业务代码用 links.ts 的命名构造器跳转，测试路由表需具备同名路由
      { path: '/system', name: 'SystemHub', component: { template: '<div class="page-stub" />' } },
      { path: '/:path(.*)*', component: { template: '<div class="page-stub" />' } },
    ],
  })
  router.push(path)
  await router.isReady()
  const wrapper = mount(Layout, { global: { plugins: [pinia, router] } })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper, router, auth }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function state(wrapper: ReturnType<typeof mount>): any {
  // @ts-expect-error 访问 script setup 内部状态
  return wrapper.vm.$.setupState
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function clock(): Record<string, any> {
  return clockBox.api!
}

describe('Layout — 响应式导航', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    setInnerWidth(1200)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
    setInnerWidth(1024)
  })

  it('窄屏切抽屉：侧栏保持展开，折叠按钮改为开关抽屉', async () => {
    setInnerWidth(500)
    const { wrapper } = await mountLayout()
    const s = state(wrapper)

    expect(s.isMobileNav).toBe(true)
    expect(s.isCollapsed).toBe(false)
    expect(s.mobileNavOpen).toBe(false)

    s.toggleCollapse()
    expect(s.mobileNavOpen).toBe(true)
    expect(s.isCollapsed).toBe(false)
  })

  it('抽屉模式下切换路由自动收起导航', async () => {
    setInnerWidth(500)
    const { wrapper, router } = await mountLayout()
    const s = state(wrapper)
    s.toggleCollapse()
    expect(s.mobileNavOpen).toBe(true)

    await router.push('/devices')
    await flushPromises()
    expect(s.mobileNavOpen).toBe(false)
  })

  it('桌面默认折叠侧栏（为内容区释放 156px）', async () => {
    const { wrapper } = await mountLayout()
    expect(state(wrapper).isCollapsed).toBe(true)
  })

  it('用户显式展开后持久化：桌面 resize 与重新挂载都尊重该选择', async () => {
    const { wrapper } = await mountLayout()
    const s = state(wrapper)

    s.toggleCollapse()
    expect(s.isCollapsed).toBe(false)
    expect(globalGet('gw_sidebar_collapsed')).toBe('0')
    // 桌面 resize 不覆盖用户的选择
    setInnerWidth(1000)
    expect(s.isCollapsed).toBe(false)
    // 进入窄屏：抽屉要能看到分组名，折叠态必须复位
    setInnerWidth(600)
    expect(s.isMobileNav).toBe(true)
    expect(s.isCollapsed).toBe(false)
    // 回到桌面：恢复用户持久化的展开态，而不是回到默认折叠
    setInnerWidth(1200)
    expect(s.isCollapsed).toBe(false)

    for (const w of wrappers.splice(0)) w.unmount()
    const remounted = await mountLayout()
    expect(state(remounted.wrapper).isCollapsed).toBe(false)
  })
})

describe('Layout — 全局快捷键', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    setInnerWidth(1200)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('Ctrl+Shift+M 切换请求监视器；? 打开快捷键说明并阻止默认行为', async () => {
    const { wrapper } = await mountLayout()
    const s = state(wrapper)

    const ctrlM = new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, shiftKey: true, cancelable: true })
    window.dispatchEvent(ctrlM)
    expect(s.showRequestMonitor).toBe(true)
    expect(ctrlM.defaultPrevented).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, shiftKey: true, cancelable: true }))
    expect(s.showRequestMonitor).toBe(false)

    const help = new KeyboardEvent('keydown', { key: '?', cancelable: true })
    window.dispatchEvent(help)
    expect(s.showShortcuts).toBe(true)
    expect(help.defaultPrevented).toBe(true)
  })

  it('输入框内输入 ? 不触发快捷键（避免搜索框中打问号就弹窗）', async () => {
    const { wrapper } = await mountLayout()
    const s = state(wrapper)
    const input = document.createElement('input')
    document.body.appendChild(input)

    input.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }))
    expect(s.showShortcuts).toBe(false)
    input.remove()
  })
})

describe('Layout — 安全提示与登出', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    setInnerWidth(1200)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('首次会话展示一行风险摘要，并把长句映射成短标签', async () => {
    const { wrapper } = await mountLayout('/', (a) => {
      a.securityWarnings = [
        '检测到默认凭据 admin/admin',
        '允许匿名只读访问',
        '开放跨域访问',
        '服务监听所有网卡',
      ]
    })
    await nextTick()
    const s = state(wrapper)

    expect(s.showSecurityNotice).toBe(true)
    expect(s.securitySummary).toBe('默认密码、匿名只读、CORS 未限制、全网卡监听')
    // 未登记的风险原文原样展示，不静默吞掉
    expect(s.securityTagOf('磁盘空间不足')).toBe('磁盘空间不足')
    // 首次展示即落库：下次会话只留顶栏徽章
    expect(scopedGet('gw_security_banner_shown')).toBe('1')
  })

  it('已展示过的会话不再出现横幅；关闭后落库', async () => {
    scopedSet('gw_security_banner_shown', '1')
    const { wrapper, auth } = await mountLayout()
    auth.securityWarnings = ['检测到默认凭据']
    await nextTick()
    const s = state(wrapper)

    expect(s.showSecurityNotice).toBe(false)
    s.dismissSecurityNotice()
    expect(s.showSecurityNotice).toBe(false)
    expect(scopedGet('gw_security_banner_shown')).toBe('1')
  })

  it('登出需二次确认：取消时不清凭证；确认后中断在途请求并回登录页', async () => {
    const { wrapper, router, auth } = await mountLayout('/devices')
    const s = state(wrapper)
    auth.token = 'tok'

    confirmAction.mockResolvedValue(false)
    await s.handleLogout()
    expect(auth.token).toBe('tok')
    expect(router.currentRoute.value.path).toBe('/devices')

    confirmAction.mockResolvedValue(true)
    await s.handleLogout()
    await flushPromises()
    expect(abortAllInflight).toHaveBeenCalledWith('logout')
    expect(auth.token).toBe('')
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('顶栏健康徽章跳到「日志与审计 › 当前异常」（异常清单已从总览收敛）', async () => {
    const { wrapper, router } = await mountLayout('/devices')
    const s = state(wrapper)

    s.gotoHealthDetail()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('SystemHub')
    expect(router.currentRoute.value.query).toMatchObject({ tab: 'logs', sub: 'attention' })
  })
})

describe('Layout — 连通性横幅', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    setInnerWidth(1200)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('断连续传页过滤掉「队列积压」重复强调；仍有其它异常时保留横幅', async () => {
    const { wrapper } = await mountLayout('/ops?tab=bus-load&sub=data-buffering')
    clock().gatewayDegraded.value = true
    clock().degradedComponents.value = ['MQTT 客户端：不可用', '采集队列：队列积压']
    await nextTick()
    const s = state(wrapper)

    expect(s.bannerComponents).toEqual(['MQTT 客户端：不可用'])
    expect(s.bannerDegraded).toBe(true)
    expect(wrapper.find('.conn-banner-stub').exists()).toBe(true)
  })

  it('只有队列积压一项时整条横幅隐藏，不在同页报两遍', async () => {
    const { wrapper } = await mountLayout('/ops?tab=bus-load&sub=data-buffering')
    clock().gatewayDegraded.value = true
    clock().degradedComponents.value = ['采集队列：队列积压']
    await nextTick()
    const s = state(wrapper)

    expect(s.bannerComponents).toEqual([])
    expect(s.bannerDegraded).toBe(false)
  })

  it('立即重试期间按钮保持 loading，重复点击不叠加请求', async () => {
    const { wrapper } = await mountLayout()
    const s = state(wrapper)
    let release: () => void = () => {}
    checkHealth.mockImplementation(() => new Promise<void>((r) => { release = r }))

    const first = s.retryConnectivity()
    const second = s.retryConnectivity()
    expect(s.connectivityRetrying).toBe(true)
    expect(checkHealth).toHaveBeenCalledTimes(1)

    release()
    await first
    await second
    expect(s.connectivityRetrying).toBe(false)
  })
})
