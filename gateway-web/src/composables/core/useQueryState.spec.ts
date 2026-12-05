import { describe, it, expect, vi } from 'vitest'
import { defineComponent, h, nextTick, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { useQueryState } from './useQueryState'

/** 用真实 router（memory history）挂载，才能覆盖 route.query ↔ state 的真实交互 */
async function harness(keys: string[]) {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { render: () => null } },
      { path: '/other', component: { render: () => null } },
    ],
  })
  await router.push('/')
  await router.isReady()

  const states: Record<string, Ref<string>> = {}
  const Comp = defineComponent({
    setup() {
      for (const k of keys) states[k] = useQueryState(k)
      return () => h('div')
    },
  })
  const wrapper = mount(Comp, { global: { plugins: [router] } })
  return { wrapper, router, states }
}

describe('useQueryState', () => {
  it('单个 key：写入后进入 URL，回到默认值后从 URL 移除', async () => {
    const { router, states } = await harness(['filter'])
    states.filter!.value = 'abc'
    await flushPromises()
    expect(router.currentRoute.value.query.filter).toBe('abc')

    states.filter!.value = ''
    await flushPromises()
    expect(router.currentRoute.value.query.filter).toBeUndefined()
  })

  /**
   * 回归：原实现每个 key 一个 watch 且各自用「当次读到的 route.query」重建整个 query，
   * 同一批写入时后写覆盖先写 —— 只有最后一个 key 能进 URL。
   * History.vue 还原查询条件时正是一次写 5 个 key，故本条即其真实场景。
   */
  it('同一批写入多个 key 时不得丢参', async () => {
    const keys = ['point_id', 'start', 'end', 'downsample', 'granularity']
    const { router, states } = await harness(keys)

    states.point_id!.value = 'p1'
    states.start!.value = '100'
    states.end!.value = '200'
    states.downsample!.value = '5'
    states.granularity!.value = 'hour'
    await flushPromises()

    expect(router.currentRoute.value.query).toMatchObject({
      point_id: 'p1',
      start: '100',
      end: '200',
      downsample: '5',
      granularity: 'hour',
    })
  })

  it('同批写入不破坏 URL 上已存在的其它参数（如 HubShell 的 tab）', async () => {
    const { router, states } = await harness(['level'])
    await router.replace({ query: { tab: 'logs' } })
    await flushPromises()

    states.level!.value = 'error'
    await flushPromises()
    expect(router.currentRoute.value.query).toMatchObject({ tab: 'logs', level: 'error' })
  })

  /** 回归：原实现只写不读（单向），URL 外部变化不会回灌到 state */
  it('URL 外部变化时回灌到 state', async () => {
    const { router, states } = await harness(['level'])
    await router.replace({ query: { level: 'error' } })
    await flushPromises()
    expect(states.level!.value).toBe('error')

    // 前进/后退等场景：URL 回到无该参数，state 也应回到默认值
    await router.replace({ query: {} })
    await flushPromises()
    expect(states.level!.value).toBe('')
  })

  it('同批写入保留多值 query 与 hash，不把数组参数压成单值', async () => {
    const { router, states } = await harness(['level'])
    await router.replace({
      path: '/',
      query: { tag: ['a', 'b'], device: 'dev-1' },
      hash: '#filter-row',
    })
    await flushPromises()

    states.level!.value = 'error'
    await flushPromises()

    expect(router.currentRoute.value.query).toMatchObject({
      tag: ['a', 'b'],
      device: 'dev-1',
      level: 'error',
    })
    expect(router.currentRoute.value.hash).toBe('#filter-row')
  })

  it('路由已切到其他页面时，旧页面未提交的筛选 patch 不得写到新 path', async () => {
    const { router, states, wrapper } = await harness(['kw'])
    const originalQueueMicrotask = globalThis.queueMicrotask
    let flushPatch: (() => void) | undefined
    vi.stubGlobal('queueMicrotask', (callback: () => void) => {
      flushPatch = callback
    })

    try {
      states.kw!.value = 'from-old-page'
      await nextTick()
      expect(flushPatch, 'watch 应已安排合批 flush').toBeTypeOf('function')

      // flush 执行前完成跨 Hub 导航，并卸载旧页面，避免 URL 回灌产生第二个 patch。
      wrapper.unmount()
      await router.push('/other?tab=logs')
      expect(router.currentRoute.value.path).toBe('/other')

      flushPatch!()
      await flushPromises()

      expect(router.currentRoute.value.fullPath).toBe('/other?tab=logs')
      expect(router.currentRoute.value.query.kw).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
      expect(originalQueueMicrotask).toBeTypeOf('function')
    }
  })

  it('followRoute：常驻壳层的写入跟随当前路由，而不是 setup 时的 path', async () => {
    const { router, states } = await harness(['bus'])
    // 模拟 Layout：在 / 上创建常驻实例，随后导航到 /other 再写入
    const Comp = defineComponent({
      setup() {
        states.bus = useQueryState('bus', '', { followRoute: true })
        return () => h('div')
      },
    })
    const wrapper = mount(Comp, { global: { plugins: [router] } })
    await router.push('/other?tab=scan')
    await flushPromises()

    states.bus!.value = 'rs485_a'
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/other')
    expect(router.currentRoute.value.query).toMatchObject({ tab: 'scan', bus: 'rs485_a' })
    wrapper.unmount()
  })

  it('前一次 replace 未完成时，后续写入不得基于旧 query 覆盖前一批参数', async () => {
    const { router, states } = await harness(['kw', 'level'])
    const realReplace = router.replace.bind(router)
    let releaseFirst: (() => void) | undefined
    const replaceSpy = vi.spyOn(router, 'replace').mockImplementation((to) => {
      if (replaceSpy.mock.calls.length === 1) {
        return new Promise<void>((resolve, reject) => {
          releaseFirst = () => {
            void realReplace(to).then(() => resolve(), reject)
          }
        })
      }
      return realReplace(to)
    })

    try {
      states.kw!.value = 'first'
      await vi.waitFor(() => expect(replaceSpy).toHaveBeenCalledTimes(1))

      states.level!.value = 'second'
      await new Promise((resolve) => setTimeout(resolve, 0))
      // 第一次导航尚未落定，第二次提交应排队，而不是读取旧 route.query 直接覆盖。
      expect(replaceSpy).toHaveBeenCalledTimes(1)

      releaseFirst!()
      await flushPromises()

      expect(router.currentRoute.value.query).toMatchObject({
        kw: 'first',
        level: 'second',
      })
    } finally {
      replaceSpy.mockRestore()
    }
  })

  it('两个独立 router 实例同批写入时各自提交，不共享 pendingRouter', async () => {
    const first = await harness(['kw'])
    const second = await harness(['level'])

    first.states.kw!.value = 'first'
    second.states.level!.value = 'second'
    await flushPromises()

    expect(first.router.currentRoute.value.query.kw).toBe('first')
    expect(second.router.currentRoute.value.query.level).toBe('second')
    expect(first.router.currentRoute.value.query.level).toBeUndefined()
    expect(second.router.currentRoute.value.query.kw).toBeUndefined()

    first.wrapper.unmount()
    second.wrapper.unmount()
  })

  it('默认值不写入 URL，且非空默认值可被 URL 缺省还原', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { render: () => null } }],
    })
    await router.push('/')
    await router.isReady()
    let state!: Ref<string>
    const Comp = defineComponent({
      setup() {
        state = useQueryState('granularity', 'raw')
        return () => h('div')
      },
    })
    const wrapper = mount(Comp, { global: { plugins: [router] } })
    expect(state.value).toBe('raw')
    expect(router.currentRoute.value.query.granularity).toBeUndefined()

    state.value = 'hour'
    await flushPromises()
    expect(router.currentRoute.value.query.granularity).toBe('hour')
    wrapper.unmount()
  })
})
