import { describe, it, expect, afterEach } from 'vitest'
import { defineComponent, h, nextTick, type ComputedRef } from 'vue'
import { mount } from '@vue/test-utils'
import {
  reportHubContentWidth,
  resolveInspectorMode,
  resolveShellMode,
  useInspectorDock,
  useInspectorMode,
  inspectorHostOpen,
  hubNavMode,
  INSPECTOR_DRAWER_MIN_WIDTH,
  INSPECTOR_INLINE_MIN_WIDTH,
  HUB_NAV_TOP_MAX_WIDTH,
  type InspectorMode,
} from './useInspector'
import { globalGet } from '@/utils/storage/gatewayStorage'
import SideInspector from '@/views/layout/SideInspector.vue'

/** 在组件 setup 里取 mode，模拟真实消费者的响应式作用域 */
function probe(): ComputedRef<InspectorMode> {
  let mode!: ComputedRef<InspectorMode>
  mount(
    defineComponent({
      setup() {
        mode = useInspectorMode()
        return () => h('div')
      },
    }),
  )
  return mode
}

afterEach(() => {
  // 模块级容器宽度在用例间必须复位，否则会泄漏到其它测试
  reportHubContentWidth(null)
  document.body.innerHTML = ''
})

describe('resolveInspectorMode', () => {
  it('959 为弹窗，960–979 为抽屉，980 起为内联', () => {
    expect(resolveInspectorMode(959)).toBe('dialog')
    expect(resolveInspectorMode(960)).toBe('drawer')
    expect(resolveInspectorMode(979)).toBe('drawer')
    expect(resolveInspectorMode(980)).toBe('inline')
  })

  it('1366×768 + 125% 缩放（壳层约 997px）落在内联，不再退化成抽屉', () => {
    expect(resolveInspectorMode(997)).toBe('inline')
  })

  it('未知或无效宽度不猜测视口，统一回退普通弹窗', () => {
    expect(resolveInspectorMode(null)).toBe('dialog')
    expect(resolveInspectorMode(Number.NaN)).toBe('dialog')
    expect(resolveInspectorMode(Number.POSITIVE_INFINITY)).toBe('dialog')
  })
})

describe('hubNavMode', () => {
  it('壳层 ≤1240 时页签导航改顶部横条，更宽才用左侧竖导航', () => {
    reportHubContentWidth(HUB_NAV_TOP_MAX_WIDTH)
    expect(hubNavMode.value).toBe('top')
    reportHubContentWidth(HUB_NAV_TOP_MAX_WIDTH + 1)
    expect(hubNavMode.value).toBe('side')
  })

  it('未知宽度按竖导航渲染，不猜测视口', () => {
    reportHubContentWidth(null)
    expect(hubNavMode.value).toBe('side')
  })
})

describe('useInspectorMode', () => {
  it('按 Hub 容器宽度返回三态，而不是只给布尔值', () => {
    reportHubContentWidth(INSPECTOR_DRAWER_MIN_WIDTH)
    expect(probe().value).toBe('drawer')
    reportHubContentWidth(INSPECTOR_INLINE_MIN_WIDTH)
    expect(probe().value).toBe('inline')
  })

  it('容器宽度响应式变化会驱动模式切换', () => {
    reportHubContentWidth(970)
    const mode = probe()
    expect(mode.value).toBe('drawer')
    reportHubContentWidth(900)
    expect(mode.value).toBe('dialog')
    reportHubContentWidth(1400)
    expect(mode.value).toBe('inline')
  })

  it('无容器宽度（null）时强制 dialog，非 Hub 页不会因宽视口误入检查器', () => {
    reportHubContentWidth(null)
    expect(probe().value).toBe('dialog')
  })
})

describe('检查器停靠为第三栏', () => {
  it('只有 drawer 形态会被停靠改写，inline / dialog 不受影响', () => {
    expect(resolveShellMode('drawer', true)).toBe('inline')
    expect(resolveShellMode('drawer', false)).toBe('drawer')
    expect(resolveShellMode('inline', true)).toBe('inline')
    expect(resolveShellMode('dialog', true)).toBe('dialog')
  })

  it('停靠选择写进本地偏好，可来回切换', () => {
    const { docked, toggleDock } = useInspectorDock()
    const before = docked.value

    toggleDock()
    expect(docked.value).toBe(!before)
    expect(globalGet('gw-hub-inspector-docked')).toBe(docked.value ? '1' : '0')

    toggleDock()
    expect(docked.value).toBe(before)
  })
})

describe('SideInspector Hub boundary', () => {
  it('非 Hub 页没有挂载节点时不渲染内联检查器，也不展开壳层第三栏', () => {
    document.body.innerHTML = ''
    const wrapper = mount(SideInspector, { props: { title: '编辑设备' } })
    expect(wrapper.find('.side-inspector').exists()).toBe(false)
    expect(document.body.querySelector('.side-inspector')).toBeNull()
    expect(inspectorHostOpen.value).toBe(false)
    wrapper.unmount()
  })

  it('存在 Hub 挂载节点时只 Teleport 到该节点', async () => {
    const host = document.createElement('div')
    host.id = 'hub-inspector-target'
    document.body.appendChild(host)
    const wrapper = mount(SideInspector, { props: { title: '编辑点位' } })
    await nextTick()
    expect(host.querySelector('.side-inspector')?.textContent).toContain('编辑点位')
    expect(inspectorHostOpen.value).toBe(true)
    wrapper.unmount()
    expect(inspectorHostOpen.value).toBe(false)
  })
})
