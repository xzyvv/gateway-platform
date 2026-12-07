/**
 * 第三栏检查器宽度：拖拽 + localStorage 记忆。
 * 从 HubShell 拆出，便于对「宽度钳制 / 拖拽方向 / 持久化」做独立单测。
 */
import { ref, onUnmounted } from 'vue'
import { globalGet, globalSet } from '@/utils/storage/gatewayStorage'

/**
 * 默认 340px：R4 与「导航改横条」配套下调（原 380px）。
 * 340px 下设备/点位表单仍能单列排开，内容区在 980px 档多出 40px。
 */
export const INSPECTOR_DEFAULT_WIDTH = 340
export const INSPECTOR_MIN_WIDTH = 320
export const INSPECTOR_MAX_WIDTH = 560
const STORAGE_KEY = 'gw-hub-inspector-width'

function clampWidth(n: number): number {
  return Math.min(INSPECTOR_MAX_WIDTH, Math.max(INSPECTOR_MIN_WIDTH, Math.round(n)))
}

export function useInspectorResize() {
  const inspectorWidth = ref(load())

  function load(): number {
    try {
      const n = Number(globalGet(STORAGE_KEY))
      return Number.isFinite(n) && n > 0 ? clampWidth(n) : INSPECTOR_DEFAULT_WIDTH
    } catch {
      return INSPECTOR_DEFAULT_WIDTH
    }
  }

  function save(): void {
    try {
      globalSet(STORAGE_KEY, String(inspectorWidth.value))
    } catch {
      // 宽度仍可拖，只是不记住
    }
  }

  let resizing = false
  let resizeStartX = 0
  let resizeStartWidth = 0

  function startResize(e: PointerEvent): void {
    if (e.button !== 0) return
    resizing = true
    resizeStartX = e.clientX
    resizeStartWidth = inspectorWidth.value
    window.addEventListener('pointermove', onResizeMove)
    window.addEventListener('pointerup', endResize)
    e.preventDefault()
  }

  function onResizeMove(e: PointerEvent): void {
    if (!resizing) return
    // 检查器在右侧：向左拖变宽
    inspectorWidth.value = clampWidth(resizeStartWidth - (e.clientX - resizeStartX))
  }

  function endResize(): void {
    if (!resizing) return
    resizing = false
    window.removeEventListener('pointermove', onResizeMove)
    window.removeEventListener('pointerup', endResize)
    save()
  }

  function resetWidth(): void {
    inspectorWidth.value = INSPECTOR_DEFAULT_WIDTH
    save()
  }

  onUnmounted(endResize)

  return { inspectorWidth, startResize, endResize, resetWidth }
}
