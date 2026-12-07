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

/** 960–1240：右侧抽屉；960 以下：普通弹窗。 */
export const INSPECTOR_DRAWER_MIN_WIDTH = 960
/**
 * >1240：内容区第三栏内联；1240 整仍属于抽屉，避免边界两侧口径不一致。
 *
 * 阈值不要下调（FE-05 实测）：1366×768 + 125% 缩放的有效视口约 1093px，扣掉折叠侧栏 64px
 * 与主内容留白 32px 后 Hub 容器约 997px。此宽度下再放 380px 第三栏，内容区只剩约 480px，
 * 设备/点位表格必须横向滚动——这一档交给抽屉（可手动停靠）而不是内联。
 * 要让该分辨率常驻第三栏，只能先压缩 Hub 页签导航或检查器默认宽度，属布局改造。
 */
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
