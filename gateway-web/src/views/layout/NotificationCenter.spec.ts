import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import NotificationCenter from './NotificationCenter.vue'
import { useNotificationsStore } from '@/stores/notifications'
import { copyText } from '@/utils/ui/clipboard'
import { triggerDownload } from '@/utils/csv/exportCsv'

vi.mock('@/utils/ui/clipboard', () => ({ copyText: vi.fn(async () => true) }))
vi.mock('@/utils/csv/exportCsv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/csv/exportCsv')>()
  return { ...actual, triggerDownload: vi.fn() }
})

/**
 * 通知中心的行为契约：
 *   写操作失败全局静默后，失败信息只能在这里查到 —— 所以「有未读角标」「打开
 *   能看到条目」「打开即已读」这三件事必须成立，否则静默就变成了信息丢失。
 *
 * 注意：抽屉开了 append-to-body（顶栏 backdrop-filter 会让 fixed 抽屉被
 * 困在 60px 顶栏里），所以抽屉内容 teleport 到 document.body —— 断言要走
 * body 查询，不能再用 wrapper.find。
 *
 * FE-01：原「运行异常」分段已删除（与「系统 › 日志与审计 › 当前异常」同源），
 * 这里必须锁住「不再渲染该分段、只留一个直达入口」，防止回潮。
 */
async function mountCenter() {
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
    global: { plugins: [router] },
  })
  return { wrapper, router }
}

describe('NotificationCenter', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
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

  it('不再渲染「运行异常」分段，只保留直达当前异常的入口', async () => {
    const { wrapper, router } = await mountCenter()
    await wrapper.get('.icon-btn').trigger('click')
    await nextTick()
    await flushPromises()

    expect(document.body.querySelector('.health-view')).toBeNull()
    expect(document.body.querySelector('.notice-tabs')).toBeNull()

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

  it('复制全部与导出 JSON 使用脱敏内容，刷新恢复的通知也可直接取证', async () => {
    window.history.replaceState({}, '', '/system?token=secret')
    const store = useNotificationsStore()
    store.error('token=do-not-export', {
      silent: true,
      traceId: 'trace-1',
    })

    const { wrapper } = await mountCenter()
    await wrapper.get('.icon-btn').trigger('click')
    await nextTick()
    await flushPromises()

    const copyAll = document.body.querySelector('button[aria-label="复制全部通知"]') as HTMLButtonElement
    copyAll.click()
    await flushPromises()
    expect(copyText).toHaveBeenCalledTimes(1)
    const copied = vi.mocked(copyText).mock.calls[0]![0]
    expect(copied).toContain('token=***')
    expect(copied).not.toContain('do-not-export')

    const exportJson = document.body.querySelector('button[aria-label="导出通知 JSON"]') as HTMLButtonElement
    exportJson.click()
    await nextTick()
    expect(triggerDownload).toHaveBeenCalledTimes(1)
    const [blob, filename] = vi.mocked(triggerDownload).mock.calls[0]!
    expect(filename).toMatch(/^gateway-notifications-.*\.json$/)
    const payload = JSON.parse(await blob.text())
    expect(payload.schema).toBe('gateway-notifications/v1')
    expect(payload.items[0]).toMatchObject({
      traceId: 'trace-1',
      from: '/system?token=***',
    })
    expect(JSON.stringify(payload)).not.toContain('do-not-export')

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
    const copyAll = document.body.querySelector('button[aria-label="复制全部通知"]') as HTMLButtonElement
    const exportJson = document.body.querySelector('button[aria-label="导出通知 JSON"]') as HTMLButtonElement
    expect(copyAll.disabled).toBe(true)
    expect(exportJson.disabled).toBe(true)
    expect(clearBtn!.disabled).toBe(true)
    wrapper.unmount()
  })
})
