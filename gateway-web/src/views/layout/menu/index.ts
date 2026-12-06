/**
 * menu 模块聚合出口：
 * - 类型定义见 ./types
 * - 菜单组按业务域拆分到 ./groups/*，新增菜单组请按业务域放置并在下方导入
 * - 侧栏搜索索引（页面 + Hub 页签深链）见 ./navIndex
 *
 * 用法（替代原 menuGroups）：
 *   import { useFilteredMenuGroups, navIndexItems } from './layout/menu'
 *
 * menuGroups 现在保留原始未过滤版本，仅给脚本生成 / 文档使用；
 * 页面渲染请用 useFilteredMenuGroups() 返回的 computed。
 */
import { computed } from 'vue'
import type { MenuGroup, MenuItem, NavIndexItem } from './types'
import { overviewGroup } from './groups/overview'
import { devicesGroup } from './groups/devices'
import { pointsGroup } from './groups/points'
import { acquisitionGroup } from './groups/acquisition'
import { dataGroup } from './groups/data'
import { uplinkGroup } from './groups/uplink'
import { opsGroup } from './groups/ops'
import { systemGroup } from './groups/system'
import { navIndexItems as _navIndex } from './navIndex'
import { useAuthStore } from '@/stores/auth'
import { canAccessPath } from '@/router/access/tabPermissions'

export type { MenuItem, MenuGroup, NavIndexItem }

/** 原始菜单组。脚本生成 / 文档 / E2E 用。 */
export const menuGroups: MenuGroup[] = [
  overviewGroup,
  devicesGroup,
  pointsGroup,
  acquisitionGroup,
  dataGroup,
  uplinkGroup,
  opsGroup,
  systemGroup,
]

/**
 * 按路由路径解析所属菜单分组名。
 * 侧栏展开态与 Layout 面包屑共用此单一来源，避免各自重写匹配规则。
 *
 * 匹配规则：path.startsWith(菜单项 path)。
 * 约定菜单项 path 与路由域一致——路由归属与菜单分组不一致的入口应把路由迁到对应域
 * （如数据加密原先在 /data/encryption，却归「系统」组，已迁至 /system/encryption）。
 */
export function findGroupNameByPath(path: string): string {
  const g = menuGroups.find((grp) => grp.items.some((i) => path.startsWith(i.path)))
  return g ? g.name : ''
}

/**
 * 带页签上下文的路由查询参数。
 * 兼容旧调用方只传 `tab` 字符串；新调用方应直接传 `route.query`。
 */
type RouteQueryContext = Record<string, unknown> | URLSearchParams | string | string[] | null | undefined

function normalizeQuery(query: RouteQueryContext | undefined): Record<string, unknown> {
  if (query instanceof URLSearchParams) return Object.fromEntries(query.entries())
  if (query && typeof query === 'object' && !Array.isArray(query)) {
    return query as Record<string, unknown>
  }
  return query === undefined || query === null ? {} : { tab: query }
}

function queryMatches(actual: unknown, expected: string): boolean {
  if (Array.isArray(actual)) return actual.some((value) => String(value) === expected)
  return actual !== undefined && actual !== null && String(actual) === expected
}

/** 判断当前路由是否命中菜单项显式声明的 activeTarget（path + 声明的 query 参数）。 */
export function menuItemMatchesRoute(item: MenuItem, path: string, query?: RouteQueryContext): boolean {
  if (!item.activeTarget) return false
  const [targetPath, queryString = ''] = item.activeTarget.split('?')
  if (targetPath !== path) return false
  const actualQuery = normalizeQuery(query)
  for (const [key, value] of new URLSearchParams(queryString).entries()) {
    if (!queryMatches(actualQuery[key], value)) return false
  }
  return true
}

/**
 * 按当前路由找到显式声明 activeTarget 的菜单项。
 * 这是跨域页签归属与侧栏高亮的唯一映射来源；未声明时返回 undefined。
 */
export function findActiveMenuItem(path: string, query?: RouteQueryContext): MenuItem | undefined {
  for (const group of menuGroups) {
    const hit = group.items.find((item) => menuItemMatchesRoute(item, path, query))
    if (hit) return hit
  }
  return undefined
}

/**
 * 侧栏 el-menu 的 active index。
 *
 * 命中 activeTarget 时返回菜单自己的 path（可能是旧路径），否则仍用当前 path。
 * 不在组件里针对具体页面写 `if (path === ... && tab === ...)`。
 */
export function resolveMenuActiveIndex(path: string, query?: RouteQueryContext): string {
  return findActiveMenuItem(path, query)?.path ?? path
}

/**
 * 带页签上下文的分组解析。
 *
 * 优先使用菜单项的 activeTarget 元数据；没有显式映射时沿用 path 前缀归属。
 * 例如「快速接入」菜单属于设备组，但实际落地 `/system/config?tab=quick-setup`，
 * 该关系声明在 devicesGroup 的菜单项上，而不是在这里增加路径特判。
 */
export function findGroupNameByRoute(path: string, query?: RouteQueryContext): string {
  const activeItem = findActiveMenuItem(path, query)
  if (activeItem) {
    const group = menuGroups.find((grp) => grp.items.includes(activeItem))
    if (group) return group.name
  }
  return findGroupNameByPath(path)
}

/**
 * 返回指定分组的首个菜单项路径（面包屑「分组」层可点击目标）。
 * 找不到分组时返回空串。
 */
export function findGroupFirstPath(groupName: string): string {
  const g = menuGroups.find((grp) => grp.name === groupName)
  return g?.items[0]?.path ?? ''
}

/**
 * 菜单组按整页权限过滤；Hub 内的管理页签由搜索索引和 HubShell 继续收敛。
 * 保留 computed 包装与函数名以兼容既有调用方。
 */
export function useFilteredMenuGroups() {
  const auth = useAuthStore()
  const identity = () => ({
    roleId: auth.roleId,
    credential: auth.credential,
    scopes: auth.scopes,
  })
  return computed(() => menuGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => canAccessPath(item.activeTarget ?? item.path, identity())),
    }))
    .filter((group) => group.items.length > 0))
}

/** 侧栏搜索索引（页面 + Hub 页签深链），按当前真实 capability 过滤无权目标。 */
export function useNavIndex() {
  const auth = useAuthStore()
  return computed(() => {
    const identity = {
      roleId: auth.roleId as 'admin' | 'operator' | 'viewer',
      credential: auth.credential,
      scopes: auth.scopes,
    }
    return (_navIndex as NavIndexItem[])
      .filter((item) => canAccessPath(item.target, identity))
  })
}

/** 原始搜索索引（全部）。契约测试与脚本使用；界面请使用 useNavIndex() 按角色过滤。 */
export const navIndexItems = _navIndex
