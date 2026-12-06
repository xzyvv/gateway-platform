<template>
  <div ref="hubRoot" class="hub-shell" :data-inspector-mode="inspectorMode">
    <!-- 左侧分组导航：全站 Hub 统一使用这一种页内导航范式。
         之前按页签数量在「左侧分组」和「顶部横向标签条」之间切换，同一个产品
         出现两套二级导航（页签少时还要在两者之间迁移），用户学习成本与视觉
         一致性都受影响；现固定为左侧分组，页签少时只是导航更短。 -->
    <nav class="hub-nav" aria-label="功能分组">
      <div v-for="g in groups" :key="g.name" class="hub-nav-group">
        <!-- 9 页签 Hub 的左侧导航很长：分组可折叠，收起后整屏只留高频入口。
             折叠状态按路由持久化，二次进入保持用户上次的组织方式。 -->
        <button
          v-if="g.label"
          type="button"
          class="hub-nav-group-label"
          :class="{ collapsed: isGroupCollapsed(g.name) }"
          :aria-expanded="!isGroupCollapsed(g.name)"
          :aria-controls="groupBodyId(g.name)"
          :title="isGroupCollapsed(g.name) ? `展开分组：${g.label}` : `收起分组：${g.label}`"
          @click="toggleGroup(g.name)"
        >
          <el-icon class="hub-nav-caret"><ArrowRight /></el-icon>
          <span>{{ g.label }}</span>
        </button>
        <div :id="groupBodyId(g.name)" class="hub-nav-group-body" role="group" :aria-label="g.label || '功能'">
          <!-- 用 v-if 而非 v-show：折叠后页签要真正移出 DOM，
               否则键盘 Tab 仍会聚焦到看不见的按钮 -->
          <template v-if="!g.label || !isGroupCollapsed(g.name)">
            <div v-for="tab in g.tabs" :key="tab.name" class="hub-nav-row">
              <button
                type="button"
                class="hub-nav-item"
                :class="{ active: tab.name === activeTab }"
                :aria-current="tab.name === activeTab ? 'page' : undefined"
                @click="selectTab(tab.name)"
              >
                <span>{{ tab.label }}</span>
              </button>
              <!-- 页签置顶：高频页签固定在分组最前，按 Hub 记住；悬停/聚焦时才出现，避免导航变花 -->
              <button
                type="button"
                class="hub-nav-pin"
                :class="{ on: isTabPinned(tab) }"
                :aria-pressed="isTabPinned(tab)"
                :title="isTabPinned(tab) ? `取消置顶：${tab.label}` : `置顶：${tab.label}`"
                @click.stop="toggleTabPin(tab.name)"
              >
                <el-icon><StarFilled v-if="isTabPinned(tab)" /><Star v-else /></el-icon>
              </button>
            </div>
          </template>
        </div>
      </div>
    </nav>

    <!-- 右侧内容：只渲染当前 tab（不常驻），切走即卸载 -->
    <div class="hub-body">
      <!-- 页头显示 Hub 名（= 菜单名 = meta.title）+ 分组小标题 + 副标题。
           当前页签名由左侧导航的选中态承担，页内区块标题统一用 h2，不再承载页面名。 -->
      <header class="hub-body-header">
        <div class="hub-heading-main">
          <p v-if="groupText" class="hub-body-eyebrow">{{ groupText }}</p>
          <div class="hub-title-line">
            <h1 class="hub-body-title">{{ hubTitle || currentTab?.label }}</h1>
            <span v-if="currentTab?.subtitle" class="hub-body-summary">{{ currentTab.subtitle }}</span>
            <el-tooltip v-if="currentTab?.subtitle" placement="bottom-start" :show-after="200">
              <template #content>
                <span class="hub-help-content">{{ currentTab.subtitle }}</span>
              </template>
              <button type="button" class="hub-help-button" aria-label="查看本页完整说明">
                <el-icon><QuestionFilled /></el-icon>
              </button>
            </el-tooltip>
          </div>
        </div>
        <!-- 业务页通过 PageHeaderActions 把新增/保存等主操作送到这里；
             无动作时不占位，长说明只保留一行，完整内容进入帮助浮层。 -->
        <div id="hub-page-header-actions" class="hub-page-header-actions" aria-label="页头主操作" />
      </header>

      <!-- 可选工具栏（如协议调试台的「调试目标」条）：放在页头与内容之间，
           没有传入插槽内容的 Hub 渲染结果不变 -->
      <slot name="toolbar" />

      <div v-if="currentTab" class="hub-content">
        <!-- 需要保留现场的 Hub（如报文调试）用 KeepAlive 缓存已访问 tab；
             普通 Hub 保持“切走即卸载”，避免后台定时器/图表长期常驻。

             max 取页签总数而不是写死的 5：协议调试台有 11 个页签，
             写死 5 时从第 6 个页签起就会按 LRU 淘汰最早缓存的页面，
             用户「点一遍再回去」时前面几页的抓包缓冲/单步队列已被静默丢弃——
             恰好是 keepAlive 本来要保住的东西。页签总数就是缓存的天然上界，
             按它取值即可「全部保留」且不会无界增长。 -->
        <KeepAlive v-if="keepAlive" :max="Math.max(1, visibleTabs.length)">
          <component :is="currentTab.component" :key="currentTab.name" />
        </KeepAlive>
        <component v-else :is="currentTab.component" :key="currentTab.name" />
      </div>
    </div>

    <!-- 右侧检查器：页面通过 Teleport 投递内容（设备/点位编辑等）。
         无内容时宽度收为 0；inline 作为第三栏，drawer 固定在右侧，
         dialog 不渲染检查器并由页面使用普通弹窗。三态共用 useInspector 断点。 -->
    <aside
      class="hub-inspector"
      :class="{ open: inspectorHostOpen }"
      :style="{ '--inspector-width': `${inspectorWidth}px` }"
      aria-label="详情检查器"
    >
      <!-- 宽度拖拽：双击恢复默认；容器变窄（抽屉模式）时由 CSS 隐藏 -->
      <button
        v-if="inspectorHostOpen"
        type="button"
        class="hub-resize"
        aria-label="拖动调整检查器宽度"
        title="拖动调整宽度，双击恢复默认"
        @pointerdown="startResize"
        @dblclick="resetWidth"
      />
      <div id="hub-inspector-target" class="hub-inspector-target">
        <slot name="inspector" />
      </div>
    </aside>
  </div>
</template>

<script setup lang="ts">
/**
 * HubShell：所有聚合页（SystemHub/OpsHub/UplinkHub/ConfigHub 等）的统一外壳。
 *  - 接收 tabs 元数据数组（name/label/component/subtitle/group）
 *  - 业务角色权限查 router/access/tabPermissions；requireAdmin 仅作通用组件能力
 *  - 平台能力裁剪由各 Hub 传入 tabs
 *  - 同步 URL ?tab= 参数：未知或能力不可见时回退首个可用 tab；
 *    命中角色限制的深链由全局守卫 / 当前组件跳 403，不静默回退。
 *
 * ## 分组 + 受控卸载
 * el-tabs 的 lazy 会让访问过的页签永久常驻，轮询、图表和 WebSocket 无法释放。
 * 这里只渲染 activeTab，切走即卸载；全站统一左侧分组导航。
 * 切换前由 handleBeforeLeave 做脏检查，用户拒绝时不卸载、不丢未保存数据。
 *
 * 使用方只需声明 tabs 数组：
 *   <HubShell :tabs="[
 *     { name: 'overview', label: '网关信息', group: 'daily', component: SystemOverview },
 *   ]" :group-labels="{ daily: '日常' }" fallback-tab="overview" />
 */
import { ref, computed, watch, onMounted, onUnmounted, nextTick, provide } from 'vue'
import type { Component } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { LocationQuery } from 'vue-router'
import { ArrowRight, Star, StarFilled, QuestionFilled } from '@element-plus/icons-vue'
import { useAuthStore } from '@/stores/auth'
import { canAccessAdminOnly, canAccessQueryTarget } from '@/router/access/tabPermissions'
import { useCurrentRouteAccess } from '@/router/access/useRouteAccess'
import { confirmDiscardDirty } from '@/utils/storage/dirtyGuard'
import { setHubTabLabel } from '@/composables/core/useHubContext'
import { globalGet, globalSet } from '@/utils/storage/gatewayStorage'
import { inspectorHostOpen, reportHubContentWidth, useInspectorMode } from '@/composables/core/useInspector'
import { useHubTabPins } from '@/composables/layout/useHubTabPins'
import { useInspectorResize } from '@/composables/layout/useInspectorResize'
import { pageHeaderActionsKey } from '@/components/PageHeaderActions'

export interface HubTab {
  name: string
  label: string
  /** 通用管理员限制；业务 Hub 优先在 tabPermissions 集中登记，避免两处维护。 */
  requireAdmin?: boolean
  component: Component
  /** 副标题：分组模式下显示在内容区页头，帮助用户理解这一页做什么 */
  subtitle?: string
  /** 所属分组名；不填视为「默认」单分组（不显示分组标题，仅列页签） */
  group?: string
  /**
   * 置顶标记：高频操作 tab（如 RuntimeConfig）声明后，在 visibleTabs 排序时排到分组最前。
   * 不设则按声明顺序。
   */
  pin?: boolean
  /**
   * 合并前的旧页签名：旧深链 ?tab=old 打开本页签，并写入 ?sub=old 交给内部
   * SubTabPanel 定位分段。用于多页合并为一个页签后仍兼容旧书签与外部链接。
   */
  aliases?: string[]
  /**
   * 合并前的「页内工具」旧名：旧深链 ?tab=old 打开本页签，并写入 ?tool=old，
   * 由页面内的工具抽屉定位。与 aliases（写 ?sub= 交给 SubTabPanel）区分，
   * 避免工具名与页内分段名共用同一个 query key。
   */
  toolAliases?: string[]
}

/** 未显式指定分组时的分组名，保证单分组场景也能走分组渲染分支判断 */
const DEFAULT_GROUP = '__default__'

const props = withDefaults(defineProps<{
  tabs: HubTab[]
  /** URL 无 tab 且无可见 tab 时使用的兜底名 */
  fallbackTab: string
  /** group 名 → 展示文案；未给出的分组用 group 名本身 */
  groupLabels?: Record<string, string>
  /**
   * 是否缓存已访问的 tab（默认 false）。
   * 仅用于会话型调试页（抓包缓冲、单步队列、回放进度），切换 tab 不再丢现场；
   * 普通 Hub 保持卸载以释放轮询/图表资源。
   */
  keepAlive?: boolean
  /**
   * 首次进入时默认收起的分组名（「常用优先」）：
   * 13 页签的 SystemHub 一次铺开会把常用项挤出首屏，低频分组（高级/固件与证书）默认收起，
   * 首屏只留高频入口。用户手动展开后的状态仍按路由持久化，下次进入尊重用户选择。
   */
  defaultCollapsedGroups?: string[]
}>(), {
  groupLabels: () => ({}),
  keepAlive: false,
  defaultCollapsedGroups: () => [],
})

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const { denied: currentTargetDenied, forbidCurrentTarget } = useCurrentRouteAccess()

// 标题行动作目标：onMounted 后允许 Teleport，避免挂载初期目标节点不存在。
const headerActionsReady = ref(false)
provide(pageHeaderActionsKey, { id: 'hub-page-header-actions', ready: headerActionsReady })
onMounted(async () => {
  await nextTick()
  headerActionsReady.value = true
})

/** 用户置顶与声明式 `pin` 叠加：用户 pin 优先，其余保持声明顺序，且只在同分组内前置 */
const { isPinned, togglePin: toggleTabPin } = useHubTabPins(() => route.path)
function isTabPinned(t: HubTab): boolean {
  return t.pin === true || isPinned(t.name)
}

// 第三栏宽度：拖拽 + localStorage 记忆（逻辑在 composable，便于单测）
const { inspectorWidth, startResize, resetWidth } = useInspectorResize()

// 容器宽度上报：页面与 data-inspector-mode 共用同一套三态断点。
const hubRoot = ref<HTMLElement | null>(null)
const inspectorMode = useInspectorMode()
let hubResizeObserver: ResizeObserver | null = null

// v2.0：不再按 tier 过滤（调试/分析功能全免费）。角色权限统一查
// router/access/tabPermissions；平台能力过滤由各 Hub 传入裁剪后的 tabs。
// 排序：用户/声明 pin 置顶 → 其余保持声明顺序（Array.sort 稳定）
const visibleTabs = computed(() =>
  props.tabs
    .filter((t) => (!t.requireAdmin || canAccessAdminOnly(auth.roleId))
      && canAccessQueryTarget(
        { path: route.path, query: { tab: t.name } },
        auth.roleId,
      ))
    .sort((a, b) => Number(isTabPinned(b)) - Number(isTabPinned(a))),
)

/** 按 group 归并，保持 tabs 声明顺序 */
const groups = computed(() => {
  const map = new Map<string, HubTab[]>()
  for (const t of visibleTabs.value) {
    const key = t.group ?? DEFAULT_GROUP
    const list = map.get(key)
    if (list) list.push(t)
    else map.set(key, [t])
  }
  return [...map.entries()].map(([name, tabs]) => ({
    name,
    // 默认分组不显示标题：单分组 Hub 只列页签，避免把内部占位名 "__default__" 暴露给用户
    label: name === DEFAULT_GROUP ? '' : props.groupLabels[name] ?? name,
    tabs,
  }))
})

/**
 * 父级（Hub / 菜单）名：取路由 meta.title，与侧栏菜单项同名。
 *
 * H1 统一用这个名字：菜单名 = meta.title = Hub 名 = H1，
 * 页签名（具体视图）只出现在左侧分组导航上。
 * 这样从菜单点进来，页面标题与菜单、浏览器标题、面包屑第二层完全一致。
 */
const hubTitle = computed(() => (route.meta?.title as string) || '')

/**
 * 当前页签所属分组的展示名（页头小标题）。
 * - 未声明 group（单分组退化场景）不显示，避免冒出无意义的「默认」；
 * - 与页名相同也不显示：如日志 Hub 的分组「运行日志」就等于菜单名，重复一次只是噪声。
 */
const groupText = computed(() => {
  const g = currentTab.value?.group
  if (!g || g === DEFAULT_GROUP) return ''
  const label = props.groupLabels[g] ?? g
  return label === hubTitle.value ? '' : label
})

/**
 * 分组折叠状态：按路由持久化到 localStorage。
 * 9 页签 Hub 一次铺开 9 行导航会挤占内容区，收起低频分组后只需 2~3 行。
 */
// 默认收起的分组打底，再叠加用户已持久化的选择（用户的显式展开要能覆盖默认值）
const collapsedGroups = ref<Record<string, boolean>>({
  ...defaultCollapsed(),
  ...loadCollapsedGroups(),
})

function defaultCollapsed(): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const g of props.defaultCollapsedGroups) out[g] = true
  return out
}

function collapseStorageKey(): string {
  return `gw-hub-collapsed:${route.path}`
}

function loadCollapsedGroups(): Record<string, boolean> {
  try {
    const raw = globalGet(collapseStorageKey())
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

function saveCollapsedGroups(): void {
  try {
    globalSet(collapseStorageKey(), JSON.stringify(collapsedGroups.value))
  } catch {
    // 隐私模式 / 配额满：折叠仍可用，只是不记住，无需打扰用户
  }
}

function isGroupCollapsed(name: string): boolean {
  return collapsedGroups.value[name] === true
}

function toggleGroup(name: string): void {
  collapsedGroups.value = { ...collapsedGroups.value, [name]: !isGroupCollapsed(name) }
  saveCollapsedGroups()
}

/** 稳定 id：给分组内容区提供 aria-controls 目标 */
function groupBodyId(name: string): string {
  return `hub-group-${name}`
}

/**
 * 旧页签名 → 宿主页签 + 迁移后的 query。
 * - aliases：写 ?sub=，交给页内 SubTabPanel 定位分段；
 * - toolAliases：写 ?tool=，交给页内工具抽屉定位。
 * 旧「点位工具」容器（point-tools）历史上把具体工具放在 ?sub=，
 * 迁移时保留该值，避免只落到默认工具。
 */
function aliasRedirect(name: string): { owner: HubTab; query: LocationQuery } | null {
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
  return visibleTabs.value[0]?.name ?? props.fallbackTab
}

const activeTab = ref(pickInitialTab())

const currentTab = computed(() => {
  if (currentTargetDenied.value) return undefined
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
  if (currentTargetDenied.value) return
  if (tab === route.query.tab) return
  // 切换主页签时清掉上一个合并页留下的 ?sub= / ?tool=，避免地址栏残留无关分段或工具
  const rest = { ...route.query }
  delete rest.sub
  delete rest.tool
  router.replace({ query: { ...rest, tab } })
})

// 顶栏面包屑补一层当前 tab；Hub 卸载时清空，避免离开后残留
watch(currentTab, (t) => setHubTabLabel(t?.label ?? ''), { immediate: true })
onUnmounted(() => setHubTabLabel(''))

onMounted(() => {
  if (!hubRoot.value || typeof ResizeObserver === 'undefined') return
  hubResizeObserver = new ResizeObserver(([entry]) => {
    const width = entry?.contentRect.width
    if (typeof width === 'number') reportHubContentWidth(width)
  })
  hubResizeObserver.observe(hubRoot.value)
})

onUnmounted(() => {
  hubResizeObserver?.disconnect()
  hubResizeObserver = null
  reportHubContentWidth(null)
})

// 地址栏不变量：留在本 Hub 时 URL 上的 tab 必须就是界面上显示的 tab
const hubPath = route.path

/** 把 URL 上的 tab 改写为当前实际显示的 tab（幂等，已一致时不触发 replace） */
function syncUrlTab(): void {
  if (currentTargetDenied.value) return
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
  if (currentTargetDenied.value) {
    forbidCurrentTarget()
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
  // 首次无权限目标由下方 immediate watch 统一跳转，避免重复 replace。
  if (currentTargetDenied.value) return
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
  if (currentTargetDenied.value) return
  if (route.path !== hubPath) return
  if (typeof route.query.tab === 'string') return
  if (visibleTabs.value.length === 0) return
  router.replace({ query: { ...route.query, tab: activeTab.value } })
})
// 可见 tab 集合变化后（如角色切换），若当前 tab 不可见则回退到第一个可见 tab
watch(visibleTabs, (list) => {
  // 权限拒绝由 currentTargetDenied watch 统一处理，这里只处理能力裁剪。
  if (currentTargetDenied.value) return
  if (!list.some((t) => t.name === activeTab.value)) {
    activeTab.value = list[0]?.name ?? props.fallbackTab
  }
})
// 会话内角色被降级时，即使 URL 未变化也不能继续挂载受限组件。
watch(currentTargetDenied, (denied) => {
  if (denied) forbidCurrentTarget()
}, { immediate: true })
</script>

<style scoped>
.hub-shell {
  display: flex;
  gap: var(--spacing-card-gap);
  align-items: flex-start;
  /* 容器查询：第三栏的 inline / 抽屉 / 隐藏按 Hub 实际可用宽度切换，
     不再用视口断点，避免 1280 附近侧栏折叠或缩放导致的跳变 */
  container-type: inline-size;
  container-name: hub;
}
.hub-nav {
  /* 132px：配合侧栏折叠，把宽度让给内容；6 字页签仍可单行显示。 */
  flex: 0 0 132px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  position: sticky;
  top: 0;
  /* 细竖线区分全局侧栏，表明这是页内二级导航 */
  border-right: 1px solid var(--border-light);
  padding-right: 12px;
  /* 长导航（9 页签）自身可滚动：max-height 为视口高度减去上下留白，
     否则 1366×768 下底部页签会被裁掉且滚不到。 */
  max-height: calc(100vh - 96px);
  overflow-y: auto;
  overflow-x: hidden;
  /* 细滚动条，避免挤占窄栏文字 */
  scrollbar-width: thin;
}
/* 会话条出现时顶部多约 48px（route-page 属 Layout，需 :global）。 */
:global(.route-page:has(.global-session)) .hub-nav {
  max-height: calc(100vh - 144px);
}
.hub-nav::-webkit-scrollbar { width: 6px; }
.hub-nav::-webkit-scrollbar-thumb {
  background: var(--el-border-color-darker);
  border-radius: 3px;
}
.hub-nav::-webkit-scrollbar-track { background: transparent; }
.hub-nav-group { display: flex; flex-direction: column; gap: 2px; }
.hub-nav-group-label {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--radius-small);
  background: transparent;
  font: inherit;
  font-size: 0.75rem;
  color: var(--text-secondary);
  letter-spacing: 0.04em;
  text-align: left;
  cursor: pointer;
}
.hub-nav-group-label:hover { background: var(--el-fill-color-lighter); color: var(--text-regular); }
.hub-nav-caret {
  font-size: 12px;
  transform: rotate(90deg);
  transition: transform 0.18s ease;
}
.hub-nav-group-label.collapsed .hub-nav-caret { transform: rotate(0deg); }
.hub-nav-group-body { display: flex; flex-direction: column; gap: 2px; }
.hub-nav-row { position: relative; display: flex; }
.hub-nav-item {
  appearance: none;
  border: 0;
  /* 常驻 3px 透明左边框：激活时只换颜色，不产生文字位移 */
  border-left: 3px solid transparent;
  background: transparent;
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  text-align: left;
  padding: 8px 26px 8px 9px;
  border-radius: 0 var(--radius-small) var(--radius-small) 0;
  font-size: 0.875rem;
  color: var(--text-secondary);
  cursor: pointer;
  line-height: 1.4;
}
.hub-nav-pin {
  position: absolute;
  right: 2px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-small);
  background: transparent;
  color: var(--text-secondary);
  opacity: 0;
  cursor: pointer;
  transition: opacity 0.15s ease, color 0.15s ease;
}
.hub-nav-pin :deep(svg) { width: 12px; height: 12px; }
.hub-nav-row:hover .hub-nav-pin,
.hub-nav-row:focus-within .hub-nav-pin,
.hub-nav-pin.on { opacity: 1; }
.hub-nav-pin:hover { background: var(--el-fill-color); color: var(--el-color-primary); }
.hub-nav-pin.on { color: var(--el-color-primary); }
.hub-nav-item:hover { background: var(--el-fill-color-light); color: var(--text-regular); }
.hub-nav-item.active {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  border-left-color: var(--el-color-primary);
  font-weight: 600;
}

.hub-body { flex: 1; min-width: 0; }
.hub-body-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 38px;
  margin-bottom: var(--spacing-card-gap);
}
.hub-heading-main { min-width: 0; flex: 1 1 auto; }
/* 页头小标题（当前页签所属分组）：层级靠字号与色阶拉开，不额外加分隔线 */
.hub-body-eyebrow {
  margin: 0 0 2px;
  font-size: 0.6875rem;
  color: var(--text-secondary);
  letter-spacing: 0.04em;
}
.hub-title-line { display: flex; align-items: center; gap: 10px; min-width: 0; }
.hub-body-title { margin: 0; font-size: 1.125rem; font-weight: 600; flex-shrink: 0; }
/* 一句话结论与标题同行；长说明省略，完整内容进入帮助浮层 */
.hub-body-summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}
.hub-help-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: var(--text-secondary);
  background: transparent;
  cursor: help;
}
.hub-help-button:hover, .hub-help-button:focus-visible {
  color: var(--color-primary);
  background: var(--color-primary-lightest);
}
.hub-help-content { max-width: 420px; line-height: 1.6; }
.hub-page-header-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: 0 0 auto;
  flex-wrap: wrap;
}
.hub-page-header-actions:empty { display: none; }
.hub-content { min-width: 0; }

/* 第三栏：检查器。无内容时 0 宽，有内容时按用户拖拽宽度常驻（320–560px） */
.hub-inspector {
  --inspector-width: 380px;
  flex: 0 0 0;
  width: 0;
  overflow: hidden;
  transition: flex-basis 0.18s ease, width 0.18s ease;
}
.hub-inspector.open {
  position: relative;
  flex: 0 0 var(--inspector-width, 380px);
  width: var(--inspector-width, 380px);
  align-self: stretch;
  border-left: 1px solid var(--border-light);
}
.hub-inspector-target {
  height: 100%;
  min-height: 0;
}
.hub-resize {
  position: absolute;
  left: -4px;
  top: 0;
  bottom: 0;
  width: 8px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: col-resize;
  z-index: 2;
}
.hub-resize:hover,
.hub-resize:focus-visible {
  background: var(--el-color-primary-light-7);
  outline: none;
}
/* 960–1240：第三栏改为右侧抽屉，避免把内容区压到无法阅读。
   像素阈值只存在于 useInspector.ts，这里由 HubShell 写入的模式驱动。 */
.hub-shell[data-inspector-mode='drawer'] {
  .hub-inspector.open {
    position: fixed;
    top: 60px;
    right: 0;
    bottom: 0;
    z-index: 1900;
    width: 400px;
    max-width: 92vw;
    flex: none;
    padding: 0;
    border-left: 1px solid var(--border-light);
    background: var(--el-bg-color);
    box-shadow: var(--el-box-shadow-dark, 0 8px 24px rgba(0, 0, 0, 0.18));
    overflow-y: auto;
  }
  .hub-resize { display: none; }
}
/* <960：检查器不出现（页面同步回退到普通弹窗），避免遮挡内容 */
.hub-shell[data-inspector-mode='dialog'] .hub-inspector { display: none; }

/* 中等窄屏（1280px）：左侧分组导航紧凑化，为内容区腾出空间。
 * 1366×768 + 125% 缩放下有效视口 ~1093px，HubShell nav 从 168px → 124px，
 * 内容区多 44px 对表格横向滚动缓解明显。
 * 副标题同档让位（原 1024px 断点归并到这里）：优先保证标题与首行业务内容可见。 */
@media (max-width: 1280px) {
  .hub-shell { gap: 10px; }
  .hub-nav { flex-basis: 124px; min-width: 124px; }
  .hub-nav-group-label { padding: 6px 8px; font-size: 0.75rem; }
  .hub-nav-item { padding: 7px 8px; font-size: 0.8125rem; border-radius: var(--radius-small); }
  .hub-body-summary { max-width: 36vw; }
}
/* 窄屏：左侧分组导航退化为顶部横向滚动条，避免挤压内容区 */
@media (max-width: 768px) {
  .hub-shell { flex-direction: column; }
  .hub-nav {
    flex: none;
    width: 100%;
    flex-direction: row;
    gap: 12px;
    overflow-x: auto;
    /* 窄屏改为横向排列，纵向不再需要限高；竖分隔线同步换成下划线 */
    max-height: none;
    overflow-y: hidden;
    padding: 0 0 4px;
    border-right: 0;
    border-bottom: 1px solid var(--border-light);
  }
  .hub-nav-group { flex-direction: row; align-items: center; gap: 6px; }
  /* 横向滚动条上分组标题与页签同排；折叠仍生效，条目收起后只留标题 */
  .hub-nav-group-label { width: auto; padding: 4px 6px; white-space: nowrap; }
  .hub-nav-group-body { flex-direction: row; gap: 6px; }
  .hub-nav-row { flex: none; }
  .hub-nav-item { white-space: nowrap; padding-right: 10px; }
  /* 横向导航空间有限，置顶按钮仅桌面侧栏提供 */
  .hub-nav-pin { display: none; }
  .hub-body-header { align-items: flex-start; gap: 8px; }
  .hub-title-line { flex-wrap: wrap; row-gap: 2px; }
  .hub-body-summary { flex-basis: 100%; max-width: 100%; order: 3; }
  .hub-page-header-actions { gap: 4px; }
}
</style>