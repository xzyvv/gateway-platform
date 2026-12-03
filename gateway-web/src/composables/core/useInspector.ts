/**
 * 右侧检查器（Side Inspector）的壳层协作。
 *
 * 布局目标是三栏：Hub 分组导航 / 内容 / 检查器。检查器的内容由具体页面提供
 * （设备表单、点位表单等），通过 Teleport 投递到 HubShell 预留的容器里；
 * 本模块只负责两件壳层事务：
 * - 是否存在检查器内容（决定第三栏列宽与抽屉开合）；
 * - 当前视口是否启用检查器（≥1280 启用；更窄回退到原有弹窗）。
 */
import { computed, onMounted, onUnmounted, ref, type Ref } from 'vue'

/** 已挂载的检查器实例数：>0 时 HubShell 展开第三栏 */
// eslint-disable-next-line no-restricted-syntax
const hostCount = ref(0)

export const inspectorHostOpen = computed(() => hostCount.value > 0)

/** 检查器容器在挂载/卸载时调用，维持第三栏的展开状态 */
export function useInspectorPresence(): void {
  onMounted(() => {
    hostCount.value += 1
  })
  onUnmounted(() => {
    if (hostCount.value > 0) hostCount.value -= 1
  })
}

/**
 * Hub 实际可用宽度（不含全局侧栏）：由 HubShell 用 ResizeObserver 上报。
 * 容器宽度比视口更准确——侧栏折叠、125% 缩放都会改变内容区宽度，
 * 用视口断点会在 1280 附近出现「视口够宽但三栏已经把表格压扁」的跳变。
 */
// eslint-disable-next-line no-restricted-syntax
const hubContentWidth = ref<number | null>(null)

/** HubShell 挂载/尺寸变化时上报容器宽度；卸载时传 null 回退到视口判断 */
export function reportHubContentWidth(width: number | null): void {
  hubContentWidth.value = width
}

/** 检查器可用的最小 Hub 内容宽度：低于此值页面回退弹窗（与 CSS 容器查询阈值一致） */
export const INSPECTOR_MIN_HUB_WIDTH = 960

/** 检查器断点：视口 ≥1280 的兜底判断（无 ResizeObserver 时使用） */
export const INSPECTOR_MEDIA_QUERY = '(min-width: 1280px)'

/**
 * 当前视口是否使用检查器。
 *
 * 非浏览器环境（单元测试 / SSR）一律返回 false：此时页面走原有 el-dialog，
 * 既有测试与行为不受布局改造影响。
 */
export function useInspectorMode(): Ref<boolean> {
  const supported = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  const matches = ref(supported ? window.matchMedia(INSPECTOR_MEDIA_QUERY).matches : false)

  if (supported) {
    const mql = window.matchMedia(INSPECTOR_MEDIA_QUERY)
    const onChange = (e: MediaQueryListEvent) => {
      matches.value = e.matches
    }
    mql.addEventListener?.('change', onChange)
    onUnmounted(() => mql.removeEventListener?.('change', onChange))
  }

  // 有容器宽度时以 Hub 内容区为准；没有（非 Hub 页面 / 测试环境）才回退视口
  return computed(() =>
    hubContentWidth.value !== null ? hubContentWidth.value >= INSPECTOR_MIN_HUB_WIDTH : matches.value,
  )
}
