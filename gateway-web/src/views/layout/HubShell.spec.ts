/**
 * HubShell 分组 + 受控卸载的行为契约。
 *
 * 背景：element-plus 的 `el-tabs lazy` 只保证「首次激活才渲染」，`loaded` 一旦置真
 * 永不复位（仅 v-show 隐藏）。于是用户点过的每个 tab 都长期挂载，轮询定时器 /
 * echarts 实例 / WebSocket 监听全部跟着常驻。本次改造改为分组左侧导航 + v-if
 * 只渲染当前 tab，切走即卸载。
 *
 * 这里锁住四件事：
 *   1. 渲染左侧分组导航，切换后旧 tab 组件真的被卸载（onUnmounted 被调用）
 *   2. 有未保存更改且用户拒绝放弃时，不切换、不卸载
 *   3. 页签很少（≤ 5）时同样使用左侧导航，不再切换成顶部标签条（全站单一范式）
 *   4. URL ?tab= 驱动的切换同样过脏检查，拒绝时把地址栏拉回当前 tab
 *   5. keepAlive 的缓存上限覆盖全部页签，多页签 Hub 不会悄悄淘汰早期现场
 * 变异验证：删掉 `.hub-content` 上的 v-if（改为常驻）→ 用例 1 失败；
 * 删掉 selectTab 里的 handleBeforeLeave → 用例 2 失败；
 * 删掉 route watcher 里的 confirmDiscardDirty → 用例 4 失败；
 * 把 KeepAlive 的 :max 改回 5 → 用例 5 失败。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, h, markRaw, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'

const m = vi.hoisted(() => ({
  route: { path: '/system', fullPath: '/system', query: {} as Record<string, string>, meta: { title: '系统设置' } },
  replace: vi.fn(),
  confirm: vi.fn(async (_scope: string) => true),
}))

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue')
  m.route = reactive({
    path: '/system',
    fullPath: '/system',
    query: {} as Record<string, string>,
    meta: { title: '系统设置' },
  })
  return {
    useRoute: () => m.route,
    useRouter: () => ({ replace: m.replace }),
  }
})
vi.mock('@/utils/storage/dirtyGuard', () => ({
  confirmDiscardDirty: (...a: unknown[]) => m.confirm(...(a as [string])),
}))

import HubShell from './HubShell.vue'
import PageHeaderActions from '@/components/PageHeaderActions'
import type { HubTab } from './HubShell.vue'
import { useAuthStore } from '@/stores/auth'
import { reportHubContentWidth } from '@/composables/core/useInspector'

const resize = vi.hoisted(() => ({
  observer: null as ResizeObserverMock | null,
}))

class ResizeObserverMock {
  callback: ResizeObserverCallback
  observed: Element[] = []
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    resize.observer = this
  }
  observe(element: Element) { this.observed.push(element) }
  unobserve() {}
  disconnect() { resize.observer = null }
  emit(width: number) {
    const target = this.observed[0]
    if (!target) throw new Error('ResizeObserver 尚未观察 Hub 根节点')
    this.callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver)
  }
}
vi.stubGlobal('ResizeObserver', ResizeObserverMock)

const mounts: Record<string, number> = {}
const unmounts: Record<string, number> = {}

function probe(name: string) {
  return defineComponent({
    name: `Probe-${name}`,
    setup() {
      onMounted(() => { mounts[name] = (mounts[name] ?? 0) + 1 })
      onUnmounted(() => { unmounts[name] = (unmounts[name] ?? 0) + 1 })
      return () => h('div', { class: `probe-${name}` }, name)
    },
  })
}

// 6 个页签 + 两个分组：验证分组折叠与受控卸载
function makeTabs(): HubTab[] {
  return [
    { name: 'a', label: '甲', group: 'g1', component: markRaw(probe('a')) },
    { name: 'b', label: '乙', group: 'g2', component: markRaw(probe('b')) },
    { name: 'c', label: '丙', group: 'g2', component: markRaw(probe('c')) },
    { name: 'd', label: '丁', group: 'g2', component: markRaw(probe('d')) },
    { name: 'e', label: '戊', group: 'g2', component: markRaw(probe('e')) },
    { name: 'f', label: '己', group: 'g2', component: markRaw(probe('f')) },
  ]
}

function mountShell(tabs: HubTab[] = makeTabs()) {
  return mount(HubShell, {
    attachTo: document.body,
    props: {
      tabs,
      fallbackTab: tabs[0]?.name ?? 'a',
      groupLabels: { g1: '第一组', g2: '第二组' },
    },
  })
}

function navItem(wrapper: ReturnType<typeof mountShell>, label: string) {
  const item = wrapper.findAll('.hub-nav-item').find((b) => b.text() === label)
  if (!item) throw new Error(`未找到分组导航项：${label}`)
  return item
}

enableAutoUnmount(afterEach)

describe('HubShell 分组 + 受控卸载', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    m.route.query = {}
    m.route.fullPath = '/system'
    m.confirm.mockImplementation(async () => true)
    localStorage.clear()
    for (const k of Object.keys(mounts)) delete mounts[k]
    for (const k of Object.keys(unmounts)) delete unmounts[k]
    useAuthStore().roleId = 'admin'
    reportHubContentWidth(null)
  })

  afterEach(() => {
    reportHubContentWidth(null)
  })

  it('根节点宽度驱动统一的 dialog/drawer/inline 三态属性', async () => {
    const wrapper = mountShell()
    await flushPromises()
    expect(resize.observer).not.toBeNull()

    resize.observer!.emit(959)
    await nextTick()
    expect(wrapper.get('.hub-shell').attributes('data-inspector-mode')).toBe('dialog')
    resize.observer!.emit(960)
    await nextTick()
    expect(wrapper.get('.hub-shell').attributes('data-inspector-mode')).toBe('drawer')
    resize.observer!.emit(979)
    await nextTick()
    expect(wrapper.get('.hub-shell').attributes('data-inspector-mode')).toBe('drawer')
    resize.observer!.emit(980)
    await nextTick()
    expect(wrapper.get('.hub-shell').attributes('data-inspector-mode')).toBe('inline')
  })

  it('壳层 ≤1240 时页签导航改顶部横条，更宽才用左侧竖导航', async () => {
    const wrapper = mountShell()
    await flushPromises()

    resize.observer!.emit(1240)
    await nextTick()
    expect(wrapper.get('.hub-shell').attributes('data-nav-mode')).toBe('top')
    resize.observer!.emit(1241)
    await nextTick()
    expect(wrapper.get('.hub-shell').attributes('data-nav-mode')).toBe('side')
  })

  it('页头保持标题与摘要单行，业务主操作传送到右侧动作区', async () => {
    const ActionProbe = defineComponent({
      setup() {
        return () => h(PageHeaderActions, null, () => h('button', { class: 'probe-primary' }, '新增'))
      },
    })
    const tabs = [{ ...makeTabs()[0]!, label: '甲', subtitle: '一句话结论', component: markRaw(ActionProbe) }]
    const wrapper = mountShell(tabs)
    await flushPromises()

    expect(wrapper.find('.hub-title-line').exists()).toBe(true)
    expect(wrapper.find('.hub-body-summary').exists()).toBe(true)
    expect(wrapper.find('.hub-body-subtitle').exists()).toBe(false)
    expect(wrapper.get('#hub-page-header-actions .probe-primary').text()).toBe('新增')
    wrapper.unmount()
  })

  it('分组可折叠：收起后隐藏该组页签，aria-expanded 同步', async () => {
    const wrapper = mountShell()
    await flushPromises()

    const header = wrapper.findAll('.hub-nav-group-label')[0]!
    expect(header.attributes('aria-expanded')).toBe('true')

    await header.trigger('click')
    expect(header.attributes('aria-expanded')).toBe('false')
    // g1 只有「甲」，收起后导航只剩 g2 的五项
    expect(wrapper.findAll('.hub-nav-item').map((n) => n.text())).toEqual(['乙', '丙', '丁', '戊', '己'])
    // 当前 tab 的内容不受影响（折叠只是导航视觉收纳）
    expect(wrapper.find('.probe-a').exists()).toBe(true)
    // 状态落盘：卸载后重进仍保持折叠
    expect(JSON.parse(localStorage.getItem('gw-hub-collapsed:/system')!)).toEqual({ g1: true })

    await header.trigger('click')
    expect(header.attributes('aria-expanded')).toBe('true')
    expect(wrapper.findAll('.hub-nav-item')).toHaveLength(6)
    wrapper.unmount()
  })

  it('默认折叠分组：首屏不渲染该组页签，但当前 tab 内容照常挂载', async () => {
    const wrapper = mount(HubShell, {
      props: {
        tabs: makeTabs(),
        fallbackTab: 'a',
        groupLabels: { g1: '第一组', g2: '第二组' },
        defaultCollapsedGroups: ['g2'],
      },
    })
    await flushPromises()

    // g2 默认收起，首屏只留 g1 的「甲」
    expect(wrapper.findAll('.hub-nav-item').map((n) => n.text())).toEqual(['甲'])
    expect(wrapper.findAll('.hub-nav-group-label')[1]!.attributes('aria-expanded')).toBe('false')
    // 折叠只影响导航视觉收纳，当前页签内容不受影响
    expect(wrapper.find('.probe-a').exists()).toBe(true)
    wrapper.unmount()
  })

  it('页签 ≥ 6 渲染左侧导航，切换后旧 tab 组件被卸载', async () => {
    const wrapper = mountShell()
    await flushPromises()

    expect(wrapper.find('.hub-nav').exists()).toBe(true)
    // 分组标签渲染
    expect(wrapper.findAll('.hub-nav-group-label').map((n) => n.text())).toEqual(['第一组', '第二组'])
    expect(wrapper.findAll('.hub-nav-item')).toHaveLength(6)
    // 只有当前 tab 挂载
    expect(wrapper.find('.probe-a').exists()).toBe(true)
    expect(wrapper.find('.probe-b').exists()).toBe(false)
    expect(mounts).toEqual({ a: 1 })

    // 页头 H1 与菜单名 / meta.title 对齐（= Hub 名），当前页签名交给左侧导航的选中态
    expect(wrapper.find('.hub-body-parent').exists()).toBe(false)
    expect(wrapper.find('.hub-body-title').text()).toBe('系统设置')
    expect(wrapper.find('h1.hub-body-title').exists()).toBe(true)

    await navItem(wrapper, '乙').trigger('click')
    await flushPromises()

    expect(wrapper.find('.probe-b').exists()).toBe(true)
    expect(wrapper.find('.probe-a').exists()).toBe(false)
    expect(unmounts.a).toBe(1) // 切走即卸载，定时器/图表/连接才能释放
    wrapper.unmount()
  })

  it('有未保存更改且用户拒绝放弃时，不切换也不卸载', async () => {
    m.confirm.mockImplementation(async () => false)
    const wrapper = mountShell()
    await flushPromises()

    await navItem(wrapper, '乙').trigger('click')
    await flushPromises()

    expect(m.confirm).toHaveBeenCalledWith('/system')
    expect(wrapper.find('.probe-a').exists()).toBe(true)
    expect(wrapper.find('.probe-b').exists()).toBe(false)
    expect(unmounts.a).toBeUndefined()
    wrapper.unmount()
  })

  it('页签 ≤ 5 仍使用左侧导航（全站单一范式），切换后旧 tab 同样被卸载', async () => {
    const tabs = makeTabs().slice(0, 3).map((t) => ({ ...t, group: undefined }))
    const wrapper = mountShell(tabs)
    await flushPromises()

    // P2-6：页签少时不再退化成顶部横向标签条
    expect(wrapper.find('.hub-nav').exists()).toBe(true)
    expect(wrapper.find('.el-tabs').exists()).toBe(false)
    expect(wrapper.findAll('.hub-nav-item')).toHaveLength(3)
    // 未声明 group 的页签不渲染分组标题（不把占位名 __default__ 暴露给用户）
    expect(wrapper.findAll('.hub-nav-group-label')).toHaveLength(0)
    // 页头 H1 取路由 meta.title
    expect(wrapper.find('.hub-body-title').text()).toBe('系统设置')

    await wrapper.findAll('.hub-nav-item')[1]!.trigger('click')
    await flushPromises()
    expect(wrapper.find('.probe-b').exists()).toBe(true)
    expect(wrapper.find('.probe-a').exists()).toBe(false)
    expect(unmounts.a).toBe(1)
    wrapper.unmount()
  })

  /**
   * keepAlive 契约：会话型调试 Hub（采集调试）切页签时保留现场。
   *
   * 这类页面的「现场」是抓包缓冲、单步队列、待导出的操作记录——卸载即丢，
   * 用户切回来得从头再跑一遍。注意 keepAlive 下切走只走 `onDeactivated`，
   * 页面里任何 `onUnmounted` 清理（全局快捷键、定时器）都不会执行，
   * 需要页面自己用 onDeactivated 配对处理（见 packet/StepDebug.vue）。
   */
  it('keepAlive：切页签只挂起不卸载，切回后现场还在', async () => {
    const events: string[] = []
    const cacheProbe = (name: string) => defineComponent({
      name: `CacheProbe-${name}`,
      setup() {
        onMounted(() => events.push(`mount:${name}`))
        onActivated(() => events.push(`activate:${name}`))
        onDeactivated(() => events.push(`deactivate:${name}`))
        onUnmounted(() => events.push(`unmount:${name}`))
        // 每次点击累加，代表「页面里的现场」（如操作记录条数）
        const hits = ref(0)
        return () => h('div', { class: `probe-${name}`, onClick: () => { hits.value += 1 } }, String(hits.value))
      },
    })
    const tabs: HubTab[] = [
      { name: 'a', label: '甲', component: markRaw(cacheProbe('a')) },
      { name: 'b', label: '乙', component: markRaw(cacheProbe('b')) },
    ]
    const wrapper = mount(HubShell, { props: { tabs, fallbackTab: 'a', keepAlive: true } })
    await flushPromises()

    await wrapper.find('.probe-a').trigger('click')
    expect(wrapper.find('.probe-a').text()).toBe('1')

    await navItem(wrapper, '乙').trigger('click')
    await flushPromises()
    expect(wrapper.find('.probe-a').exists()).toBe(false)
    expect(events).toContain('deactivate:a')
    expect(events).not.toContain('unmount:a') // 未卸载 → 定时器/状态得以保留

    await navItem(wrapper, '甲').trigger('click')
    await flushPromises()
    expect(wrapper.find('.probe-a').text()).toBe('1') // 现场没丢
    expect(events.filter((e) => e === 'mount:a')).toHaveLength(1) // 只挂载过一次
    wrapper.unmount()
  })

  /**
   * KeepAlive 缓存上限必须覆盖全部页签。
   *
   * 旧实现写死 `:max="5"`，而采集调试台有 12 个页签：从第 6 个开始按 LRU 淘汰，
   * 「点一遍再回去」时最早那几页的抓包缓冲/单步队列已被静默丢弃——正是
   * keepAlive 要保住的东西。页签总数是缓存的天然上界，按它取值即可全部保留。
   *
   * 变异验证：把 `:max` 改回 5 → 第 7 页激活后 'a' 被淘汰，切回时 hits 归零。
   */
  it('keepAlive：页签数超过 5 时仍不淘汰早期页签', async () => {
    const cacheProbe = (name: string) => defineComponent({
      name: `WideProbe-${name}`,
      setup() {
        const hits = ref(0)
        return () => h('div', { class: `wide-${name}`, onClick: () => { hits.value += 1 } }, String(hits.value))
      },
    })
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const tabs: HubTab[] = names.map((n) => ({
      name: n,
      label: n.toUpperCase(),
      component: markRaw(cacheProbe(n)),
    }))
    const wrapper = mount(HubShell, { props: { tabs, fallbackTab: 'a', keepAlive: true } })
    await flushPromises()

    // 在 'a' 里留下现场
    await wrapper.find('.wide-a').trigger('click')
    expect(wrapper.find('.wide-a').text()).toBe('1')

    // 依次访问其余 6 个页签（总数 7 > 旧上限 5）
    for (const n of names.slice(1)) {
      await navItem(wrapper, n.toUpperCase()).trigger('click')
      await flushPromises()
    }

    // 切回 'a'：现场必须还在
    await navItem(wrapper, 'A').trigger('click')
    await flushPromises()
    expect(wrapper.find('.wide-a').text()).toBe('1')
    wrapper.unmount()
  })

  it('URL ?tab= 切换同样过脏检查，拒绝时地址栏拉回当前 tab', async () => {
    const wrapper = mountShell()
    await flushPromises()

    // 同意：切换并卸载旧 tab
    m.route.query.tab = 'b'
    await flushPromises()
    expect(wrapper.find('.probe-b').exists()).toBe(true)
    expect(unmounts.a).toBe(1)

    // 拒绝：保持当前 tab，并把 URL 改回去
    m.confirm.mockImplementation(async () => false)
    m.route.query.tab = 'c'
    await flushPromises()
    expect(wrapper.find('.probe-b').exists()).toBe(true)
    expect(wrapper.find('.probe-c').exists()).toBe(false)
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'b' } })
    wrapper.unmount()
  })

  it('裸路径按过滤后的首个可见页签渲染，并补全 URL；不先挂载无权默认页', async () => {
    const auth = useAuthStore()
    auth.roleId = 'operator'
    const tabs = makeTabs().map((t) => (['a', 'b'].includes(t.name) ? { ...t, requireAdmin: true } : t))
    const wrapper = mountShell(tabs)
    await flushPromises()

    expect(wrapper.find('.probe-a').exists()).toBe(false)
    expect(wrapper.find('.probe-b').exists()).toBe(false)
    expect(wrapper.find('.probe-c').exists()).toBe(true)
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'c' } })
  })

  it('URL 指向不可见 tab（非管理员）时回退首个可见 tab', async () => {
    useAuthStore().roleId = 'operator'
    const tabs = makeTabs().map((t) => (t.name === 'c' ? { ...t, requireAdmin: true } : t))
    m.route.query.tab = 'c'
    const wrapper = mountShell(tabs)
    await flushPromises()

    // c 被过滤，回退到首个可见 tab a（不能渲染一个不存在的 tab）
    expect(wrapper.find('.probe-a').exists()).toBe(true)
    expect(wrapper.find('.probe-c').exists()).toBe(false)
    // 通用 requireAdmin 只是能力过滤；只有集中登记的业务目标才走 403。
    expect(m.replace).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'Forbidden' }))
    // 可见页签只剩 5 个，仍使用左侧导航（不再随数量切换范式）
    expect(wrapper.find('.hub-nav').exists()).toBe(true)
    expect(wrapper.findAll('.hub-nav-item')).toHaveLength(5)
    // 地址栏必须跟着回退，否则刷新/分享会再次落到不可见的 tab 上
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'a' } })
    wrapper.unmount()
  })

  it('集中登记的管理深链在 Hub 内只触发一次 403，且不挂载任何页签', async () => {
    useAuthStore().roleId = 'operator'
    m.route.query.tab = 'api-keys'
    m.route.fullPath = '/system?tab=api-keys'
    const wrapper = mountShell()
    await flushPromises()

    expect(wrapper.find('[class^="probe-"]').exists()).toBe(false)
    expect(m.replace).toHaveBeenCalledTimes(1)
    expect(m.replace).toHaveBeenCalledWith({
      name: 'Forbidden',
      query: { from: '/system?tab=api-keys' },
    })
    wrapper.unmount()
  })

  it('旧页签名通过 aliases 打开宿主页签，并写入 ?sub= 定位分段', async () => {
    const tabs = makeTabs().map((t) => (t.name === 'b' ? { ...t, aliases: ['legacy-b'] } : t))
    m.route.query.tab = 'legacy-b'
    const wrapper = mountShell(tabs)
    await flushPromises()

    // 旧页签已合并进 b：界面直接打开 b，地址栏改写成 b + sub=legacy-b
    expect(wrapper.find('.probe-b').exists()).toBe(true)
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'b', sub: 'legacy-b' } })
    wrapper.unmount()
  })

  it('URL 带无效 tab（拼错）时把地址栏改写为实际显示的 tab', async () => {
    m.route.query.tab = 'nope'
    const wrapper = mountShell()
    await flushPromises()

    // 界面回退到首个页签
    expect(wrapper.find('.probe-a').exists()).toBe(true)
    // URL 与界面保持一致：改写为 a，而不是把无效值留在地址栏里
    expect(m.replace).toHaveBeenCalledWith({ query: { tab: 'a' } })
    wrapper.unmount()
  })
})
