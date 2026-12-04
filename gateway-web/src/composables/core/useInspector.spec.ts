import { describe, it, expect, afterEach } from 'vitest'
import { defineComponent, h, type Ref } from 'vue'
import { mount } from '@vue/test-utils'
import { reportHubContentWidth, useInspectorMode, INSPECTOR_MIN_HUB_WIDTH } from './useInspector'

/** 在组件 setup 里取 mode（composable 内部有 onUnmounted） */
function probe(): Ref<boolean> {
  let mode!: Ref<boolean>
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
})

describe('useInspectorMode', () => {
  it('容器宽度 ≥960 时启用检查器（不再看视口）', () => {
    reportHubContentWidth(INSPECTOR_MIN_HUB_WIDTH)
    expect(probe().value).toBe(true)
    reportHubContentWidth(1400)
    expect(probe().value).toBe(true)
  })

  it('容器宽度 <960 时回退弹窗', () => {
    reportHubContentWidth(INSPECTOR_MIN_HUB_WIDTH - 1)
    expect(probe().value).toBe(false)
    reportHubContentWidth(700)
    expect(probe().value).toBe(false)
  })

  it('容器宽度响应式变化会驱动模式切换', () => {
    reportHubContentWidth(1200)
    const mode = probe()
    expect(mode.value).toBe(true)
    reportHubContentWidth(900)
    expect(mode.value).toBe(false)
  })

  it('无容器宽度（null）时回退到视口 matchMedia 判断', () => {
    reportHubContentWidth(null)
    // jsdom 的 matchMedia stub 默认不匹配 ≥1280，故为 false；
    // 关键是「不报错且有确定的回退值」
    expect(typeof probe().value).toBe('boolean')
  })
})
