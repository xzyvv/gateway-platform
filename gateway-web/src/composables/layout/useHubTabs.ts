/**
 * HubShell 的页签状态机：可见页签 / 分组 / 置顶 / 折叠 / URL 不变量。
 *
 * 从 HubShell.vue（D13：732 行的万能壳）拆出。壳层保留布局、尺寸上报、检查器三态与
 * 页头动作 Teleport；这里只负责「哪个页签可见、当前是哪个、地址栏怎么跟」。
 * 纯逻辑，便于单测；模板与样式不动，避免全站布局回归。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { LocationQuery } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { canAccessAdminOnly, canAccessQueryTarget } from '@/router/access/tabPermissions'
import { confirmDiscardDirty } from '@/utils/storage/dirtyGuard'
import { useHubTabPins } from './useHubTabPins'
import { useHubGroupCollapse } from './useHubGroupCollapse'

/** 导航需要的页签元数据；Hub 的具体页签类型（含 component/subtitle）结构化兼容即可 */
export interface HubNavTab {
  name: string
  label: string
  /** 通用管理员限制；业务 Hub 优先在 tabPermissions 集中登记，避免两处维护 */
  requireAdmin?: boolean
  /** 所属分组名；不填视为「默认」单分组 */
  group?: string
  /** 高频繁用页签置顶 */
  pin?: boolean
  /** 合并前的旧页签名：旧 ?tab=old 打开宿主页签并写 ?sub=old */
  aliases?: string[]
  /** 合并前的旧「页内工具」名：写 ?tool=old 交给工具抽屉 */
  toolAliases?: string[]
}

interface Options<T extends HubNavTab> {
  tabs: () => T[]
  fallbackTab: () => string
  groupLabels: () => Record<string, string>
  defaultCollapsedGroups: () => string[]
  /** 当前路由是否已判定为无权限 */
  isDenied: () => boolean
  /** 无权限时由壳层跳 403（壳层持有 router/access 的副作用） */
  onDenied: () => void
}

/** 未显式指定分组时的分组名，保证单分组场景也能走分组渲染分支 */
const DEFAULT_GROUP = '__default__'

export function useHubTabs<T extends HubNavTab>(opts: Options<T>) {
  const auth = useAuthStore()
  const route = useRoute()
  const router = useRouter()

  /** 用户置顶与声明式 `pin` 叠加：用户 pin 优先，其余保持声明顺序，且只在同分组内前置 */
  const { isPinned, togglePin: toggleTabPin } = useHubTabPins(() => route.path)
  function isTabPinned(t: T): boolean {
    return t.pin === true || isPinned(t.name)
  }

  // 角色权限统一查 router/access/tabPermissions；平台能力过滤由各 Hub 传入裁剪后的 tabs。
  // 排序：用户/声明 pin 置顶 → 其余保持声明顺序（Array.sort 稳定）
  const visibleTabs = computed(() =>
    opts.tabs()
      .filter((t) => (!t.requireAdmin || canAccessAdminOnly(auth))
        && canAccessQueryTarget(
          { path: route.path, query: { tab: t.name } },
          auth,
        ))
      .sort((a, b) => Number(isTabPinned(b)) - Number(isTabPinned(a)))
  )

  /** 按 group 归并，保持 tabs 声明顺序 */
  const groups = computed(() => {
    const map = new Map<string, T[]>()
    for (const t of visibleTabs.value) {
      const key = t.group ?? DEFAULT_GROUP
      const list = map.get(key)
      if (list) list.push(t)
      else map.set(key, [t])
    }
    return [...map.entries()].map(([name, tabs]) => ({
      name,
      // 默认分组不显示标题：单分组 Hub 只列页签，避免把内部占位名 "__default__" 暴露给用户
      label: name === DEFAULT_GROUP ? '' : opts.groupLabels()[name] ?? name,
      tabs,
    }))
  })

  /**
   * 父级（Hub / 菜单）名：取路由 meta.title，与侧栏菜单项同名。
   * H1 统一用这个名字：菜单名 = meta.title = Hub 名 = H1。
   */
  const hubTitle = computed(() => (route.meta?.title as string) || '')

  /**
   * 当前页签所属分组的展示名（页头小标题）。
   * - 未声明 group（单分组退化场景）不显示，避免冒出无意义的「默认」；
   * - 与页名相同也不显示，重复一次只是噪声。
   */
  const groupText = computed(() => {
    const g = currentTab.value?.group
    if (!g || g === DEFAULT_GROUP) return ''
    const label = opts.groupLabels()[g] ?? g
    return label === hubTitle.value ? '' : label
  })

  /** 分组折叠状态：按路由持久化到 localStorage（逻辑在 composable，便于单测） */
  const { isGroupCollapsed, toggleGroup, groupBodyId } = useHubGroupCollapse(
    () => route.path,
    opts.defaultCollapsedGroups,
  )

  /**
   * 旧页签名 → 宿主页签 + 迁移后的 query。
   * - aliases：写 ?sub=，交给页内 SubTabPanel 定位分段；
   * - toolAliases：写 ?tool=，交给页内工具抽屉定位。
   * 旧「点位工具」容器（point-tools）历史上把具体工具放在 ?sub=，迁移时保留该值。
   */
  function aliasRedirect(name: string): { owner: T; query: LocationQuery } | null {
    const owner = visibleTabs.value.find(
      (t) => t.aliases?.includes(name) || t.toolAliases?.includes(name),
    )
    if (!owner) return null

    const query: LocationQuery = { ...route.query, tab: owner.name }
    if (owner.toolAliases?.includes(name)) {
      const legacySub = typeof route.query.sub === 'string' ? route.query.sub : ''
      const tool = name === 'point-tools' && legacySub ? legacySub : name
      delete query.sub
      query.tool = tool
    } else {
      query.sub = name
    }
    return { owner, query }
  }

  function pickInitialTab(): string {
    const q = route.query.tab as string | undefined
    if (q && visibleTabs.value.some((t) => t.name === q)) return q
    // 旧深链：?tab=health-report 等已合并的页签名，落到宿主页签（地址栏在 onMounted 改写）
    if (q) {
      const redirect = aliasRedirect(q)
      if (redirect) return redirect.owner.name
    }
    return visibleTabs.value[0]?.name ?? opts.fallbackTab()
  }

  const activeTab = ref(pickInitialTab())

  const currentTab = computed(() => {
    if (opts.isDenied()) return undefined
    return visibleTabs.value.find((t) => t.name === activeTab.value)
  })

  // 未保存更改守卫：tab 切换前检查脏注册表（同路由 query 变化不触发 router.beforeEach）
  // Bug-W6 (fix)：仅清理当前路由 path 的脏标记，保留其他 tab/scope 的未保存数据。
  async function handleBeforeLeave(): Promise<boolean> {
    return await confirmDiscardDirty(route.path)
  }

  /**
   * 页签切换入口（侧栏项与顶部标签共用）：先过脏检查，确认后才切。
   * 显式 await，返回 false 时绝不改变 activeTab —— 组件也就不会被卸载。
   */
  async function selectTab(name: string): Promise<void> {
    if (name === activeTab.value) return
    if (!(await handleBeforeLeave())) return
    activeTab.value = name
  }

  watch(activeTab, (tab) => {
    if (opts.isDenied()) return
    if (tab === route.query.tab) return
    // 切换主页签时清掉上一个合并页留下的 ?sub= / ?tool=，避免地址栏残留无关分段或工具
    const rest = { ...route.query }
    delete rest.sub
    delete rest.tool
    router.replace({ query: { ...rest, tab } })
  })

  // 地址栏不变量：留在本 Hub 时 URL 上的 tab 必须就是界面上显示的 tab
  const hubPath = route.path

  /** 把 URL 上的 tab 改写为当前实际显示的 tab（幂等，已一致时不触发 replace） */
  function syncUrlTab(): void {
    if (opts.isDenied()) return
    if (route.path !== hubPath) return
    if (route.query.tab === activeTab.value) return
    router.replace({ query: { ...route.query, tab: activeTab.value } })
  }

  /**
   * URL 驱动的切换（浏览器前进/后退、侧栏或外部链接带 ?tab=）同样必须先过脏检查。
   * 否则 activeTab 直接改值会导致旧 tab 组件被卸载，未保存数据静默丢失。
   * 用户拒绝丢弃时把地址栏拉回当前 tab，保证 URL 与界面一致。
   */
  watch(() => route.query.tab, async (tab) => {
    if (opts.isDenied()) {
      opts.onDenied()
      return
    }
    if (typeof tab !== 'string' || tab === activeTab.value) return
    // 旧页签名（合并前）：先改地址栏为「宿主页签 + sub」，再切 activeTab，
    // 这样下面的 activeTab watcher 不会再把 sub 清掉
    const redirect = aliasRedirect(tab)
    if (redirect) {
      if (await confirmDiscardDirty(route.path)) {
        await router.replace({ query: redirect.query })
        activeTab.value = redirect.owner.name
      } else {
        syncUrlTab()
      }
      return
    }
    // 无效 tab（拼错、旧链接、角色切换后已不可见的页签）：界面会静默回退到首个可见
    // tab，此时地址栏必须跟着改，否则刷新/分享会一次次落回同一个无效值
    if (!visibleTabs.value.some((t) => t.name === tab)) {
      syncUrlTab()
      return
    }
    if (await confirmDiscardDirty(route.path)) {
      activeTab.value = tab
    } else {
      router.replace({ query: { ...route.query, tab: activeTab.value } })
    }
  })

  // 首次进入就带着无效 tab 或旧页签名：watch 不会为初始值触发，这里补一次同步
  onMounted(() => {
    // 首次无权限目标由 denied watch 统一跳转，避免重复 replace。
    if (opts.isDenied()) return
    if (typeof route.query.tab !== 'string') {
      // 裸路径同样补全首个可见页签；非管理员的首个可见项可能是 logs/north-status。
      syncUrlTab()
      return
    }
    const q = route.query.tab
    const redirect = aliasRedirect(q)
    if (redirect) {
      router.replace({ query: redirect.query })
      return
    }
    syncUrlTab()
  })

  /**
   * 地址栏不变量：留在本 Hub 时 URL 必须带 ?tab=。
   * 页内其他状态（如点位页选设备）会用 useQueryState 重写 query，而它只保留已有 key，
   * 若进页时 URL 本就没有 tab，重写后 tab 依然缺席 —— 刷新或分享链接会丢掉页签定位。
   * 这里统一兜底补回；route.path 已变则说明正在离开本页，绝不能把 tab 写到新路由上。
   */
  watch(() => route.fullPath, () => {
    if (opts.isDenied()) return
    if (route.path !== hubPath) return
    if (typeof route.query.tab === 'string') return
    if (visibleTabs.value.length === 0) return
    router.replace({ query: { ...route.query, tab: activeTab.value } })
  })

  // 可见 tab 集合变化后（如角色切换），若当前 tab 不可见则回退到第一个可见 tab
  watch(visibleTabs, (list) => {
    // 权限拒绝由 denied watch 统一处理，这里只处理能力裁剪。
    if (opts.isDenied()) return
    if (!list.some((t) => t.name === activeTab.value)) {
      activeTab.value = list[0]?.name ?? opts.fallbackTab()
    }
  })

  return {
    visibleTabs,
    groups,
    hubTitle,
    groupText,
    activeTab,
    currentTab,
    selectTab,
    isTabPinned,
    toggleTabPin,
    isGroupCollapsed,
    toggleGroup,
    groupBodyId,
  }
}
