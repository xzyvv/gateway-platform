import { describe, it, expect, afterEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import EditSurface from './EditSurface.vue'
import { reportHubContentWidth, useInspectorDock } from '@/composables/core/useInspector'
import type { DialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'

/**
 * 统一编辑壳（EditSurface.vue）的回归护栏。
 *
 * 页面把编辑内容与 footer 写一份，壳层按断点选 SideInspector 或 el-dialog。
 * 这里守的是壳层契约：形态切换、守卫透传、打开/关闭回调——三者任一断掉，
 * 页面在窄屏或宽屏下就会出现「一套壳能用、另一套静默失效」。
 */

const DialogStub = {
  name: 'ElDialog',
  props: ['modelValue', 'title', 'width', 'beforeClose', 'closeOnClickModal'],
  emits: ['update:modelValue'],
  template: '<div class="dialog-stub"><slot /><slot name="footer" /></div>',
}

function makeGuard() {
  const close = vi.fn(async () => {})
  const guard: DialogDirtyGuard = {
    beforeClose: vi.fn(),
    close,
    confirmClose: vi.fn(async () => true),
    isDirty: () => false,
    markClean: vi.fn(),
  }
  return { guard, close }
}

const body = '<p class="body-slot">表单体</p>'
const footer = '<button class="footer-slot">保存</button>'

function mountSurface(props: Record<string, unknown> = {}): VueWrapper {
  return mount(EditSurface, {
    props: { modelValue: true, title: '编辑设备', ...props },
    slots: { default: body, footer },
    global: { stubs: { ElDialog: DialogStub } },
  })
}

afterEach(() => {
  reportHubContentWidth(null)
  document.body.innerHTML = ''
})

describe('EditSurface 弹窗形态', () => {
  it('非 Hub / 窄屏渲染弹窗：标题、内容与 footer 都来自同一份插槽', () => {
    reportHubContentWidth(null)
    const wrapper = mountSurface({ subtitle: '仅检查器可见' })

    expect(wrapper.find('.dialog-stub').exists()).toBe(true)
    expect(wrapper.find('.body-slot').exists()).toBe(true)
    expect(wrapper.find('.footer-slot').exists()).toBe(true)
    expect(wrapper.findComponent(DialogStub).props('title')).toBe('编辑设备')
    // 副标题只属于检查器，弹窗形态不渲染
    expect(wrapper.find('.side-inspector').exists()).toBe(false)
  })

  it('把未保存守卫与宽度原样交给弹窗', () => {
    reportHubContentWidth(null)
    const { guard } = makeGuard()
    const wrapper = mountSurface({ guard, width: '1080px', closeOnClickModal: false })

    const dialog = wrapper.findComponent(DialogStub)
    expect(dialog.props('beforeClose')).toBe(guard.beforeClose)
    expect(dialog.props('width')).toBe('1080px')
    expect(dialog.props('closeOnClickModal')).toBe(false)
  })

  it('打开与关闭都会回调，页面不必再为检查器补 watch', async () => {
    reportHubContentWidth(null)
    const onOpen = vi.fn()
    const onClose = vi.fn()
    const wrapper = mountSurface({ modelValue: false, onOpen, onClose })

    // 关闭态挂载不应触发 onClose（否则页面会在挂载时白清一次草稿）
    expect(onOpen).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    await wrapper.setProps({ modelValue: true })
    expect(onOpen).toHaveBeenCalledTimes(1)

    await wrapper.setProps({ modelValue: false })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('父组件用 v-if 挂载时一上来就是打开态，也要补一次 onOpen', () => {
    reportHubContentWidth(null)
    const onOpen = vi.fn()
    mountSurface({ onOpen })
    expect(onOpen).toHaveBeenCalledTimes(1)
  })
})

describe('EditSurface 检查器形态', () => {
  it('宽屏把内容投递到 Hub 第三栏，关闭按钮走未保存守卫', async () => {
    reportHubContentWidth(1400)
    const host = document.createElement('div')
    host.id = 'hub-inspector-target'
    document.body.appendChild(host)
    const { guard, close } = makeGuard()

    const wrapper = mountSurface({ guard, subtitle: '与列表同屏对照' })
    await flushPromises()

    expect(wrapper.find('.dialog-stub').exists()).toBe(false)
    expect(host.querySelector('.side-inspector')).not.toBeNull()
    expect(host.querySelector('.side-inspector-title')?.textContent).toBe('编辑设备')
    expect(host.querySelector('.side-inspector-subtitle')?.textContent).toBe('与列表同屏对照')
    expect(host.querySelector('.body-slot')).not.toBeNull()
    expect(host.querySelector('.footer-slot')).not.toBeNull()

    const closeBtn = host.querySelector<HTMLButtonElement>('.side-inspector-close')!
    closeBtn.click()
    await nextTick()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('drawer 形态提供「停靠为第三栏」开关，切换后按钮文案跟着变', async () => {
    reportHubContentWidth(970) // 960–979 → drawer
    const host = document.createElement('div')
    host.id = 'hub-inspector-target'
    document.body.appendChild(host)
    const { docked, toggleDock } = useInspectorDock()
    const before = docked.value

    const wrapper = mountSurface()
    await flushPromises()

    const dockBtn = host.querySelector<HTMLButtonElement>('.side-inspector-dock')!
    expect(dockBtn.textContent?.trim()).toBe(before ? '抽屉' : '停靠')

    dockBtn.click()
    await nextTick()
    expect(docked.value).toBe(!before)
    expect(host.querySelector('.side-inspector-dock')?.textContent?.trim()).toBe(before ? '停靠' : '抽屉')

    // 复位，避免污染同文件后续用例与本地偏好
    if (docked.value !== before) toggleDock()
    wrapper.unmount()
  })
})
