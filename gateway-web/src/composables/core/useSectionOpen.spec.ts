import { describe, it, expect } from 'vitest'
import { defineComponent, h, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { useSectionOpen } from './useSectionOpen'

/** 用真实 router（memory history）挂载，覆盖 URL ↔ 折叠区的双向同步 */
async function harness(name: string, initialQuery = '') {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { render: () => null } }],
  })
  await router.push(`/${initialQuery}`)
  await router.isReady()

  let open!: Ref<string[]>
  const Comp = defineComponent({
    setup() {
      open = useSectionOpen(name)
      return () => h('div')
    },
  })
  mount(Comp, { global: { plugins: [router] } })
  return { router, open }
}

describe('useSectionOpen', () => {
  it('首屏带 ?sub= 时直接展开', async () => {
    const { open } = await harness('protocol-convert', '?sub=protocol-convert')
    expect(open.value).toEqual(['protocol-convert'])
  })

  it('展开折叠区时写入 ?sub=，收起后从 URL 移除', async () => {
    const { router, open } = await harness('protocol-convert')
    expect(open.value).toEqual([])

    open.value = ['protocol-convert']
    await flushPromises()
    expect(router.currentRoute.value.query.sub).toBe('protocol-convert')

    open.value = []
    await flushPromises()
    expect(router.currentRoute.value.query.sub).toBeUndefined()
  })

  it('URL 变化（前进/后退/外部深链）同步到折叠区', async () => {
    const { router, open } = await harness('schedule-optimize')
    await router.push('/?sub=schedule-optimize')
    await flushPromises()
    expect(open.value).toEqual(['schedule-optimize'])

    await router.push('/')
    await flushPromises()
    expect(open.value).toEqual([])
  })

  it('不匹配的 ?sub= 不会误展开', async () => {
    const { open } = await harness('protocol-convert', '?sub=other-section')
    expect(open.value).toEqual([])
  })
})
