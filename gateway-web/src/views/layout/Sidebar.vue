<template>
  <el-aside :width="collapsed ? '64px' : '220px'" class="sidebar" :class="{ collapsed }">
    <div class="logo">
      <div class="logo-icon">
        <!-- 与登录页同一份品牌标识（BrandMark），保证两处造型完全一致 -->
        <BrandMark :size="24" />
      </div>
      <span v-show="!collapsed" class="logo-text">工业网关</span>
    </div>
    <div v-show="!collapsed" class="menu-search">
      <el-input v-model="menuKeyword" size="small" placeholder="搜索菜单 / 功能..." aria-label="搜索菜单" clearable>
        <template #prefix><el-icon><Search /></el-icon></template>
      </el-input>
    </div>
    <div v-if="menuKeyword && searchResults.length === 0" class="menu-empty" role="status">
      无匹配菜单
      <span>换个关键词试试（页面名、功能名、页签均可）</span>
    </div>
    <el-menu
      ref="menuRef"
      :default-active="activeMenu"
      :default-openeds="defaultOpeneds"
      :collapse="collapsed"
      :collapse-transition="true"
      router
      @select="onMenuSelect"
      background-color="var(--dark-bg)"
      text-color="var(--dark-text-secondary)"
      active-text-color="var(--dark-accent)"
    >
      <template v-if="menuKeyword">
        <!-- 搜索结果按业务域分组：40+ 条索引平铺时，同名/近名功能难以区分 -->
        <el-menu-item-group v-for="group in searchGroups" :key="group.name" :title="group.name">
          <el-menu-item
            v-for="item in group.items"
            :key="item.id"
            :index="item.target"
            @mouseenter="prefetch(item.target)"
            @focus="prefetch(item.target)"
          >
            <el-icon><component :is="item.icon" /></el-icon>
            <template #title>
              <span>{{ item.title }}</span>
              <!-- 补「业务域 › 功能名」路径：搜索命中里既有菜单项也有页签级条目，单看标题分不清 -->
              <span class="menu-item-path">{{ item.pathLabel }}</span>
            </template>
          </el-menu-item>
        </el-menu-item-group>
      </template>
      <template v-else>
        <!-- 最近访问：只记录从侧栏/搜索结果进去的功能，最多 5 条，存本机 -->
        <el-menu-item-group v-if="recentResults.length" title="最近访问">
          <el-menu-item
            v-for="item in recentResults"
            :key="`recent-${item.id}`"
            :index="item.target"
            @mouseenter="prefetch(item.target)"
            @focus="prefetch(item.target)"
          >
            <el-icon><component :is="item.icon" /></el-icon>
            <template #title>
              <span>{{ item.title }}</span>
              <span class="menu-item-path">{{ item.pathLabel }}</span>
            </template>
          </el-menu-item>
        </el-menu-item-group>
        <el-sub-menu v-for="group in filteredMenuGroups" :key="group.name" :index="group.name">
          <template #title>
            <el-icon><component :is="group.icon" /></el-icon>
            <span>{{ group.name }}</span>
          </template>
          <el-menu-item
            v-for="item in group.items"
            :key="item.path"
            :index="item.path"
            :title="item.description"
            @mouseenter="prefetch(item.path)"
            @focus="prefetch(item.path)"
          >
            <el-icon><component :is="item.icon" /></el-icon>
            <template #title>{{ item.title }}</template>
          </el-menu-item>
        </el-sub-menu>
      </template>
    </el-menu>
  </el-aside>
</template>

<script setup lang="ts">
/**
 * Layout 侧栏
 *
 * 负责：logo + 菜单搜索 + 折叠菜单（响应路由高亮）。
 * 通过 props 与父组件握手：collapsed 双向绑定（v-model），
 * 暴露 defaultOpeneds 计算结果由 route 变化驱动。
 *
 * 不在本组件内维护：
 *   - 折叠状态（父组件管，本组件只接收状态）
 *   - 网关/健康/主题等其它顶栏事
 */
import { ref, computed, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Search } from '@element-plus/icons-vue'
import BrandMark from '@/components/BrandMark.vue'
import { prefetchRoute } from '@/router/prefetch'
import { useFilteredMenuGroups, useNavIndex, findGroupNameByRoute } from './menu'
import { globalGet, globalSet } from '@/utils/storage/gatewayStorage'
import type { NavIndexItem } from './menu/types'

defineProps<{
  /** 是否折叠（受控） */
  collapsed: boolean
}>()
defineEmits<{
  (e: 'update:collapsed', v: boolean): void
}>()

const route = useRoute()
const router = useRouter()
/**
 * 悬停/聚焦菜单项时预取目标页 chunk。
 * 点击前的悬停通常有 150ms 以上，足够触发下载，切页时不必再等 chunk。
 */
function prefetch(path: string) {
  prefetchRoute(router, path)
}
const filteredMenuGroups = useFilteredMenuGroups()
// 搜索索引摊平了「菜单项」与「Hub 页签级深链」，
// 因此侧栏搜索也能命中「从站扫描」「参数探测」等只存在于 ?tab= 深链里的页签。
const navIndex = useNavIndex()

const menuKeyword = ref('')
// el-menu 实例引用：default-openeds 只在挂载时读取一次（见 element-plus menu.mjs:182），
// 路由变化后需主动调 open() 展开当前分组，否则从搜索跳转的项会藏在折叠分组里。
const menuRef = ref<{ open: (index: string) => void } | null>(null)

type SearchResult = Pick<NavIndexItem, 'id' | 'title' | 'icon' | 'target'> & { pathLabel: string }

function toSearchResult(c: NavIndexItem): SearchResult {
  return { id: c.id, title: c.title, icon: c.icon, target: c.target, pathLabel: pathLabelOf(c.target, c.title) }
}

const searchResults = computed(() => {
  const kw = menuKeyword.value.trim().toLowerCase()
  if (!kw) return []
  return navIndex.value.flatMap((c) => {
    const hit = c.title.toLowerCase().includes(kw)
      || (c.subtitle ?? '').toLowerCase().includes(kw)
      || (c.alias ?? '').toLowerCase().includes(kw)
      || c.target.toLowerCase().includes(kw)
    if (!hit) return []
    return [toSearchResult(c)]
  })
})

/** 搜索结果按业务域分组：40+ 条索引平铺时，同名/近名功能难以区分 */
const searchGroups = computed(() => {
  const map = new Map<string, SearchResult[]>()
  for (const item of searchResults.value) {
    const group = item.pathLabel.split(' › ')[0] || '功能'
    const list = map.get(group)
    if (list) list.push(item)
    else map.set(group, [item])
  }
  return [...map.entries()].map(([name, items]) => ({ name, items }))
})

// ===== 最近访问：只记功能入口，最多 5 条，按浏览器本机保存 =====
const RECENT_KEY = 'gw-search-recent'
const RECENT_MAX = 5
const recentTargets = ref<string[]>(loadRecentTargets())

function loadRecentTargets(): string[] {
  try {
    const raw = globalGet(RECENT_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string').slice(0, RECENT_MAX)
      : []
  } catch {
    return []
  }
}

/** 菜单项 index 可能是不带 query 的路径，按 path 兜底匹配到索引条目 */
function findNavItem(target: string): NavIndexItem | undefined {
  return navIndex.value.find((c) => c.target === target)
    ?? navIndex.value.find((c) => c.target.split('?')[0] === target.split('?')[0])
}

const recentResults = computed(() =>
  recentTargets.value.flatMap((target) => {
    const c = findNavItem(target)
    return c ? [toSearchResult(c)] : []
  }),
)

function rememberRecent(target: string): void {
  if (!target.startsWith('/')) return
  const canonical = findNavItem(target)?.target ?? target
  if (recentTargets.value[0] === canonical) return
  recentTargets.value = [canonical, ...recentTargets.value.filter((t) => t !== canonical)].slice(0, RECENT_MAX)
  try {
    globalSet(RECENT_KEY, JSON.stringify(recentTargets.value))
  } catch {
    // 隐私模式 / 配额满：最近访问仍可用，只是不记住
  }
}

/**
 * 搜索结果里的层级路径「业务域 › 功能名」。
 * 搜索命中的多是页签级条目，只显示标题时
 * 「数据质量」「设备管理」这类同名功能无法分辨属于哪个业务域。
 */
function pathLabelOf(target: string, title: string): string {
  const [path, query = ''] = target.split('?')
  const tab = new URLSearchParams(query).get('tab') ?? undefined
  const group = findGroupNameByRoute(path ?? '', tab)
  return group ? `${group} › ${title}` : title
}

const activeMenu = computed(() => {
  // 搜索态下渲染的菜单项 :index 是完整 target（含 ?tab=），按 fullPath 匹配才能命中；
  // 分组态下菜单项 :index 是纯路径，而 HubShell 挂载后会把 ?tab= 写进 URL，
  // EP 按 index 与 activeIndex 精确匹配，fullPath 会让 16/25 个菜单项整栏失去高亮
  // （如 /devices?tab=devices ≠ 菜单 index /devices），因此分组态一律按 route.path 匹配。
  if (menuKeyword.value) {
    const hit = navIndex.value.find((c) => c.target === route.fullPath)
    if (hit) return hit.target
  }
  if (route.path === '/system/config' && route.query.tab === 'quick-setup') {
    return '/devices/quick-setup'
  }
  return route.path
})

/** 选中任意功能项：记入最近访问，并退出搜索态恢复分组菜单 */
function onMenuSelect(index: string) {
  rememberRecent(index)
  menuKeyword.value = ''
}

const defaultOpeneds = computed(() => {
  // 复用 menu 层的单一来源（与面包屑同一套匹配规则），
  // 避免侧栏与面包屑对同一路径给出不同分组（如 /system/encryption）。
  const name = findGroupNameByRoute(route.path, route.query.tab)
  // 组名必须在当前可见分组里存在：过滤后组可能被裁掉，
  // 用已不存在的组名展开会落空（侧栏看不到任何展开项）。
  const groups = filteredMenuGroups.value
  const visible = groups.some((g) => g.name === name) ? name : ''
  return visible ? [visible] : (groups[0]?.name ? [groups[0].name] : ['仪表盘'])
})

// breadcrumb 当前分组（暴露给 Layout 顶部面包屑用）
const currentGroup = computed(() => findGroupNameByRoute(route.path, route.query.tab))

// 路由切换后主动展开当前项所在分组（default-openeds 不响应式）
watch(
  () => route.path,
  () => {
    const g = currentGroup.value
    if (!g) return
    // 等子菜单注册完成后再 open，否则 subMenus 里找不到该分组
    nextTick(() => menuRef.value?.open(g))
  },
)

defineExpose({ activeMenu, defaultOpeneds, currentGroup, searchResults, menuKeyword })
</script>

<style src="./Sidebar.css" />