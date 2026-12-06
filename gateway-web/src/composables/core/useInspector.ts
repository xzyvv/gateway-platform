/**
 * 右侧检查器（Side Inspector）的壳层协作。
 *
 * 布局目标是三栏：Hub 分组导航 / 内容 / 检查器。检查器的内容由具体页面提供
 * （设备表单、点位表单等），通过 Teleport 投递到 HubShell 预留的容器里；
 * 本模块只负责两件壳层事务：
 * - 是否存在检查器内容（决定第三栏列宽与抽屉开合）；
 * - 根据 Hub 内容区宽度选择 dialog / drawer / inline 三种容器形态。
 *
 * 这是检查器断点的唯一事实源。HubShell 将模式写到根节点
 * `data-inspector-mode`，样式只按属性选择器切换，不再维护第二套像素断点。
 * 非 Hub 页面没有 #hub-inspector-target，也不会上报宽度，必须使用普通弹窗，
 * 不能拿浏览器视口宽度猜测它可以挂第三栏。
 */
import { computed, onMounted, onUnmounted, ref, watch, type ComputedRef, type Ref } from 'vue'

/** 已挂载的检查器实例数：>0 时 HubShell 展开第三栏 */
// eslint-disable-next-line no-restricted-syntax
const hostCount = ref(0)

export const inspectorHostOpen = computed(() => hostCount.value > 0)

/**
 * 检查器容器在挂载/卸载时调用，维持第三栏的展开状态。
 * 只有真实存在 Hub 挂载节点的实例才计数，避免非 Hub 的空 Teleport 撑开壳层。
 */
export function useInspectorPresence(active: Ref<boolean>): void {
  let counted = false
  const sync = () => {
    if (active.value && !counted) {
      hostCount.value += 1
      counted = true
    } else if (!active.value && counted) {
      hostCount.value -= 1
      counted = false
    }
  }
  onMounted(sync)
  watch(active, sync)
  onUnmounted(() => {
    if (counted) hostCount.value -= 1
  })
}

/**
 * Hub 实际可用宽度（不含全局侧栏）：由 HubShell 用 ResizeObserver 上报。
 * 容器宽度比视口更准确——侧栏折叠、125% 缩放都会改变内容区宽度，
 * 用视口断点会在 1280 附近出现「视口够宽但三栏已经把表格压扁」的跳变。
 */
// eslint-disable-next-line no-restricted-syntax
const hubContentWidth = ref<number | null>(null)

/** HubShell 挂载/尺寸变化时上报容器宽度；卸载时传 null，离开 Hub 后强制弹窗 */
export function reportHubContentWidth(width: number | null): void {
  hubContentWidth.value = width
}

/** 960–1240：右侧抽屉；960 以下：普通弹窗。 */
export const INSPECTOR_DRAWER_MIN_WIDTH = 960
/** >1240：内容区第三栏内联；1240 整仍属于抽屉，避免边界两侧口径不一致。 */
export const INSPECTOR_INLINE_MIN_WIDTH = 1241

export type InspectorMode = 'dialog' | 'drawer' | 'inline'

/** 纯函数断点解析：无效/未知宽度一律按非 Hub 处理为 dialog。 */
export function resolveInspectorMode(width: number | null): InspectorMode {
  if (width === null || !Number.isFinite(width) || width < INSPECTOR_DRAWER_MIN_WIDTH) {
    return 'dialog'
  }
  return width >= INSPECTOR_INLINE_MIN_WIDTH ? 'inline' : 'drawer'
}

/**
 * 当前 Hub 应使用的检查器形态。
 *
 * 只有 HubShell 会上报宽度；非 Hub 页面、SSR、测试环境及 ResizeObserver
 * 尚未首次回调时均为 dialog。这里不再监听视口媒体查询。
 */
export function useInspectorMode(): ComputedRef<InspectorMode> {
  return computed(() => resolveInspectorMode(hubContentWidth.value))
}
