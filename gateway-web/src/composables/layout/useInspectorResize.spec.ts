import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'
import {
  useInspectorResize,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_MAX_WIDTH,
} from './useInspectorResize'

const store = vi.hoisted(() => ({ data: new Map<string, string>() }))
vi.mock('@/utils/storage/gatewayStorage', () => ({
  globalGet: (k: string) => store.data.get(k) ?? null,
  globalSet: (k: string, v: string) => { store.data.set(k, v) },
}))

const KEY = 'gw-hub-inspector-width'

/** composable 内部有 onUnmounted，需在组件上下文里取 */
function probe() {
  let api!: ReturnType<typeof useInspectorResize>
  const wrapper = mount(
    defineComponent({
      setup() {
        api = useInspectorResize()
        return () => h('div')
      },
    }),
  )
  return { api, wrapper }
}

function pointer(type: string, clientX: number): void {
  window.dispatchEvent(new MouseEvent(type, { clientX }))
}

beforeEach(() => store.data.clear())

describe('useInspectorResize', () => {
  it('无记录时用默认宽度 380；有记录时读取并钳制', () => {
    expect(probe().api.inspectorWidth.value).toBe(INSPECTOR_DEFAULT_WIDTH)
    store.data.set(KEY, '480')
    expect(probe().api.inspectorWidth.value).toBe(480)
    store.data.set(KEY, '9999')
    expect(probe().api.inspectorWidth.value).toBe(INSPECTOR_MAX_WIDTH)
    store.data.set(KEY, '10')
    expect(probe().api.inspectorWidth.value).toBe(INSPECTOR_MIN_WIDTH)
  })

  it('向左拖变宽、向右拖变窄，松开后写入 storage', () => {
    // 初始 480，±50 都在 320–560 区间内，避免触发钳制干扰方向断言
    store.data.set(KEY, '480')
    const { api } = probe()
    api.startResize(new MouseEvent('pointerdown', { button: 0, clientX: 1000 }) as PointerEvent)
    pointer('pointermove', 950) // 左移 50 → +50
    expect(api.inspectorWidth.value).toBe(530)
    pointer('pointermove', 1050) // 相对起点右移 50 → -50
    expect(api.inspectorWidth.value).toBe(430)
    pointer('pointerup', 1050)
    expect(store.data.get(KEY)).toBe('430')
  })

  it('拖拽过程始终钳制在 320–560', () => {
    const { api } = probe()
    api.startResize(new MouseEvent('pointerdown', { button: 0, clientX: 1000 }) as PointerEvent)
    pointer('pointermove', 0)
    expect(api.inspectorWidth.value).toBe(INSPECTOR_MAX_WIDTH)
    pointer('pointermove', 5000)
    expect(api.inspectorWidth.value).toBe(INSPECTOR_MIN_WIDTH)
    pointer('pointerup', 5000)
  })

  it('非左键不启动拖拽；resetWidth 恢复默认并保存', () => {
    const { api } = probe()
    api.startResize(new MouseEvent('pointerdown', { button: 2, clientX: 1000 }) as PointerEvent)
    pointer('pointermove', 0)
    expect(api.inspectorWidth.value).toBe(INSPECTOR_DEFAULT_WIDTH)
    api.resetWidth()
    expect(api.inspectorWidth.value).toBe(INSPECTOR_DEFAULT_WIDTH)
    expect(store.data.get(KEY)).toBe(String(INSPECTOR_DEFAULT_WIDTH))
  })
})
