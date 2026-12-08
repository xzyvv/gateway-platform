import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { h } from 'vue'
import SideInspector from './SideInspector.vue'
import { reportHubContentWidth } from '@/composables/core/useInspector'
import { globalSet } from '@/utils/storage/gatewayStorage'

const TARGET_ID = 'hub-inspector-target'

let target: HTMLElement | null = null

function mountInspector(
  props: { title: string; subtitle?: string } = { title: '编辑设备' },
  slots: Record<string, () => unknown> = { default: () => h('div', { class: 'body-probe' }, '正文') },
) {
  return mount(SideInspector, { props, slots })
}

/** 传送后的内容不在 wrapper 内，直接到挂载节点上找 */
function inTarget(selector: string): HTMLElement | null {
  return target?.querySelector(selector) ?? null
}

beforeEach(() => {
  globalSet('gw-hub-inspector-docked', '0')
  reportHubContentWidth(null)
  target = document.createElement('div')
  target.id = TARGET_ID
  document.body.appendChild(target)
})

afterEach(() => {
  target?.remove()
  target = null
  reportHubContentWidth(null)
})

describe('SideInspector.vue', () => {
  it('找不到 Hub 挂载节点时不渲染，也不退化成页面内联块', async () => {
    target?.remove()
    target = null
    const wrapper = mountInspector()
    await flushPromises()

    // 绕过统一容器规则会让非 Hub 页面凭空多出一栏，必须守住
    expect(document.querySelector('.side-inspector')).toBeNull()
    expect(wrapper.html()).not.toContain('side-inspector')
    wrapper.unmount()
  })

  it('投送到 Hub 预留的第三栏，渲染标题、副标题与关闭按钮', async () => {
    const wrapper = mountInspector({ title: '编辑设备', subtitle: 'dev-1' })
    await flushPromises()

    expect(inTarget('.side-inspector')).toBeTruthy()
    expect(target!.textContent).toContain('编辑设备')
    expect(target!.textContent).toContain('dev-1')
    expect(target!.textContent).toContain('正文')

    inTarget('.side-inspector-close')!.click()
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })

  it('只有传入 footer 插槽时才渲染底部区', async () => {
    const withFooter = mountInspector({ title: 'A' }, {
      default: () => h('div', '正文'),
      footer: () => h('button', { class: 'footer-probe' }, '保存'),
    })
    await flushPromises()
    expect(inTarget('.side-inspector-footer')).toBeTruthy()
    expect(inTarget('.footer-probe')).toBeTruthy()
    withFooter.unmount()

    const withoutFooter = mountInspector()
    await flushPromises()
    expect(inTarget('.side-inspector-footer')).toBeNull()
    withoutFooter.unmount()
  })

  it('停靠开关只在 drawer 形态出现，inline / dialog 不出现', async () => {
    reportHubContentWidth(970) // 960–979 → drawer
    const drawer = mountInspector()
    await flushPromises()
    expect(inTarget('.side-inspector-dock')).toBeTruthy()
    drawer.unmount()

    reportHubContentWidth(1400) // ≥980 → inline
    const inline = mountInspector()
    await flushPromises()
    expect(inTarget('.side-inspector-dock')).toBeNull()
    inline.unmount()

    reportHubContentWidth(800) // <960 → dialog
    const dialog = mountInspector()
    await flushPromises()
    expect(inTarget('.side-inspector-dock')).toBeNull()
    dialog.unmount()
  })

  it('点击停靠会切换并记住选择，按钮文案随之变化', async () => {
    reportHubContentWidth(970)
    const wrapper = mountInspector()
    await flushPromises()

    const dock = inTarget('.side-inspector-dock') as HTMLButtonElement
    expect(dock.textContent).toContain('停靠')

    dock.click()
    await flushPromises()
    expect(inTarget('.side-inspector-dock')!.textContent).toContain('抽屉')
    expect(globalThis.localStorage.getItem('gw-hub-inspector-docked')).toBe('1')
    wrapper.unmount()
  })

  it('焦点管理：打开即移入检查器，关闭后还给触发元素（与弹窗一致）', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = '编辑'
    document.body.appendChild(trigger)
    trigger.focus()

    const wrapper = mountInspector()
    await flushPromises()

    // 焦点进入检查器容器，键盘用户无需再从列表 Tab 一长串
    const root = inTarget('.side-inspector') as HTMLElement
    expect(root).toBeTruthy()
    expect(document.activeElement).toBe(root)

    wrapper.unmount()
    // 关闭后回到触发按钮；卸载期间触发元素仍在文档里
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('Esc 关闭：与弹窗 / 抽屉同一套关闭语义，卸载后不再响应', async () => {
    const wrapper = mountInspector()
    await flushPromises()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    await flushPromises()
    expect(wrapper.emitted('close')).toBeUndefined()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    // 卸载后 emitted() 不再可读，先取快照再验证「卸载后不再响应」
    const closeEvents = wrapper.emitted('close')
    expect(closeEvents).toHaveLength(1)

    wrapper.unmount()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(closeEvents).toHaveLength(1)
  })
})
