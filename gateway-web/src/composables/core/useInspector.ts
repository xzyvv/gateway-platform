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
import { globalGet, globalSet } from '@/utils/storage/gatewayStorage'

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

/** 960–979：右侧抽屉；960 以下：普通弹窗。 */
export const INSPECTOR_DRAWER_MIN_WIDTH = 960
/**
 * ≥980：内容区第三栏内联；979 整仍属于抽屉，避免边界两侧口径不一致。
 *
 * 阈值由「内容区下限」反推，而不是拍脑袋（FE-05 实测 + R4 复核）：
 * - 上报的是 `.hub-shell` 宽度（含页签导航列），把导航改成顶部横条**不会**改变上报值，
 *   只会让内容区多出 132px；所以不能按「1241 − 132」直接下调到 1100。
 * - 旧口径：shell ≥1241 才内联，内容区 ≈ 1241 − 132（竖导航）− 16（gap）− 380 = 713px。
 * - 新口径：shell ≤1240 时导航改横条（见 HUB_NAV_TOP_MAX_WIDTH），内容区 = shell − 16 − 340。
 *   取 980 时内容区下限 ≈ 624px；1366×768 + 125% 缩放（shell ≈ 997px）落在内联，内容区 ≈ 641px，
 *   换来总线/设备/点位与检查器真正同屏——这是明确接受的取舍，不是纯收益。
 * - 若要守住旧的 713px 内容区，阈值应为 1069；那就等于 997px 档仍旧只能抽屉，R4 的目标落空。
 */
export const INSPECTOR_INLINE_MIN_WIDTH = 980

/**
 * Hub 页签导航改为顶部横条的壳层宽度上限（≤1240 用横条）。
 *
 * 与检查器断点同一事实源（HubShell 上报的容器宽度），由 HubShell 写到根节点
 * `data-nav-mode`，样式只按属性选择器切换：不能用视口媒体查询，否则 1241 视口 + 宽侧栏
 * 会同时出现「竖导航 + 内联检查器」，内容区被压到约 500px。
 */
export const HUB_NAV_TOP_MAX_WIDTH = 1240

export type HubNavMode = 'top' | 'side'

/** 页签导航形态：未知宽度（非 Hub / 首次回调前）按竖导航渲染，不猜测视口。 */
export const hubNavMode = computed<HubNavMode>(() => {
  const width = hubContentWidth.value
  if (width === null || !Number.isFinite(width)) return 'side'
  return width <= HUB_NAV_TOP_MAX_WIDTH ? 'top' : 'side'
})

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

/**
 * drawer 模式下用户可手动把检查器「停靠为第三栏」，与列表同屏对照。
 *
 * 断点口径不动：960–1240 仍是抽屉，只是壳层按用户选择渲染成内联第三栏。
 * 选择记忆在本地（UI 偏好，不随网关隔离），下次进来保持上次的形态。
 */
const DOCK_STORAGE_KEY = 'gw-hub-inspector-docked'

// eslint-disable-next-line no-restricted-syntax
const docked = ref(readDocked())

function readDocked(): boolean {
  try {
    return globalGet(DOCK_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function useInspectorDock(): { docked: Ref<boolean>; toggleDock: () => void } {
  function toggleDock(): void {
    docked.value = !docked.value
    try {
      globalSet(DOCK_STORAGE_KEY, docked.value ? '1' : '0')
    } catch {
      // 记不住也不影响本次使用
    }
  }
  return { docked, toggleDock }
}

/** 壳层实际渲染形态：drawer + 已停靠 → 按内联第三栏渲染（HubShell 写 data-inspector-mode 用） */
export function resolveShellMode(mode: InspectorMode, isDocked: boolean): InspectorMode {
  return mode === 'drawer' && isDocked ? 'inline' : mode
}

/** HubShell 直接消费的壳层形态（断点三态 + 停靠选择） */
export const inspectorShellMode = computed<InspectorMode>(() =>
  resolveShellMode(resolveInspectorMode(hubContentWidth.value), docked.value),
)
