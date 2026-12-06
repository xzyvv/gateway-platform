import { describe, it, expect, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, computed, ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import NotificationCenter from './NotificationCenter.vue'
import { useNotificationsStore } from '@/stores/notifications'
import type { useLayoutClock } from '@/composables/layout/useLayoutClock'

/**
 * 通知中心的行为契约：
 *   写操作失败全局静默后，失败信息只能在这里查到 —— 所以「有未读角标」「打开
 *   能看到条目」「打开即已读」这三件事必须成立，否则静默就变成了信息丢失。
 *
 * 注意：抽屉开了 append-to-body（顶栏 backdrop-filter 会让 fixed 抽屉被
 * 困在 60px 顶栏里），所以抽屉内容 teleport 到 document.body —— 断言要走
 * body 查询，不能再用 wrapper.find。
 */
function clockStub(overrides: Record<string, unknown> = {}) {
  return {
    gatewayUnreachable: computed(() => false),
    healthOk: ref<boolean | null>(true),
    healthOkText: computed(() => '服务在线'),
    degradedComponents: computed(() => [] as string[]),
    anomalyCount: computed(() => 0),
    queueLen: computed(() => null as number | null),
    ...overrides,
  } as unknown as ReturnType<typeof useLayoutClock>
}

async function mountCenter(clock?: ReturnType<typeof useLayoutClock>) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/system', name: 'SystemHub', component: { template: '<div />' } },
      { path: '/:path(.*)*', component: { template: '<div />' } },
    ],
  })
  await router.push('/')
  await router.isReady()
  const wrapper = mount(NotificationCenter, {
    attachTo: document.body,
    props: clock ? { clock } : {},
    global: { plugins: [router] },
  })
  return { wrapper, router }
}

async function openHealth(wrapper: ReturnType<typeof mount>) {
  ;(wrapper.vm as unknown as { open: (view: 'health') => void }).open('health')
  await nextTick()
  await flushPromises()
}

describe('NotificationCenter', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('静默错误只进队列时，铃铛出现未读角标', async () => {
    const store = useNotificationsStore()
    store.error('保存自愈配置失败(500)', { silent: true })

    const { wrapper } = await mountCenter()
    expect(store.items).toHaveLength(1)
    expect(wrapper.find('.el-badge__content').text()).toBe('1')
    expect(wrapper.get('.icon-btn').attributes('aria-label')).toContain('1 条未读')
    wrapper.unmount()
  })

  it('打开抽屉能看到消息全文，并把未读清零', async () => {
    const store = useNotificationsStore()
    store.error('保存自愈配置失败(500)', { silent: true })

    const { wrapper } = await mountCenter()
    await wrapper.get('.icon-btn').trigger('click')
    await nextTick()
    await flushPromises()

    const msg = document.body.querySelector('.notice-msg')
    expect(msg).toBeTruthy()
    expect(msg!.textContent).toContain('保存自愈配置失败')
    expect(store.unreadCount).toBe(0)
    wrapper.unmount()
  })

  it('运行异常视图复用健康数据，队列只补一条且保留完整报告深链', async () => {
    const clock = clockStub({
      healthOk: ref(false),
      healthOkText: computed(() => '2 项异常'),
      degradedComponents: computed(() => ['MQTT 客户端：不可用']),
      anomalyCount: computed(() => 2),
      queueLen: computed(() => 18),
    })
    const { wrapper, router } = await mountCenter(clock)
    await openHealth(wrapper)

    const view = document.body.querySelector('.health-view')
    expect(view?.textContent).toContain('MQTT 客户端：不可用')
    expect(view?.textContent).toContain('上行队列积压：18 条')
    expect(view?.querySelectorAll('.health-issue')).toHaveLength(2)

    const report = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '查看完整异常报告',
    )
    expect(report).toBeTruthy()
    report!.click()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('SystemHub')
    expect(router.currentRoute.value.query).toMatchObject({ tab: 'logs', sub: 'attention' })
    wrapper.unmount()
  })

  it('健康结果尚未返回时显示检测未知，不误报“当前没有异常”', async () => {
    const clock = clockStub({ healthOk: ref(null), healthOkText: computed(() => '检测中...') })
    const { wrapper } = await mountCenter(clock)
    await openHealth(wrapper)
    const view = document.body.querySelector('.health-view')
    expect(view?.textContent).toContain('尚未取得健康检查结果')
    expect(view?.textContent).not.toContain('当前没有运行异常')
    wrapper.unmount()
  })

  it('网关失联时给出恢复操作位置，不展示“无异常”空态', async () => {
    const clock = clockStub({
      gatewayUnreachable: computed(() => true),
      healthOk: ref(false),
      healthOkText: computed(() => '失联'),
    })
    const { wrapper } = await mountCenter(clock)
    await openHealth(wrapper)
    expect(document.body.querySelector('.health-view')?.textContent).toContain('网关当前失联')
    expect(document.body.querySelector('.health-view')?.textContent).not.toContain('当前没有运行异常')
    wrapper.unmount()
  })

  it('清空后回到空状态', async () => {
    const store = useNotificationsStore()
    store.error('请求失败(500): boom', { silent: true })

    const { wrapper } = await mountCenter()
    await wrapper.get('.icon-btn').trigger('click')
    await nextTick()
    await flushPromises()

    const clearBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '清空',
    ) as HTMLButtonElement | undefined
    expect(clearBtn).toBeTruthy()
    clearBtn!.click()
    await nextTick()
    await flushPromises()

    expect(store.items).toHaveLength(0)
    expect(document.body.querySelector('.notice-item')).toBeNull()
    wrapper.unmount()
  })
})
