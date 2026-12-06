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
 * 带页签上下文的分组解析。
 *
 * 「快速接入」的菜单入口属于设备域，但落地路由是 /system/config?tab=quick-setup；
 * 只按 path 会把它误判为系统组。面包屑与侧栏展开都必须使用本函数。
 */
export function findGroupNameByRoute(path: string, tab?: unknown): string {
  if (path === '/system/config' && tab === 'quick-setup') return '设备'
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
  return computed(() => menuGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) =>
        (!item.requireAdmin || auth.roleId === 'admin')
        && canAccessPath(item.accessPath ?? item.path, auth.roleId)),
    }))
    .filter((group) => group.items.length > 0))
}

/** 侧栏搜索索引（页面 + Hub 页签深链），按当前角色过滤无权目标。 */
export function useNavIndex() {
  const auth = useAuthStore()
  return computed(() => (_navIndex as NavIndexItem[])
    .filter((item) => canAccessPath(item.target, auth.roleId)))
}

/** 原始搜索索引（全部）。契约测试与脚本使用；界面请使用 useNavIndex() 按角色过滤。 */
export const navIndexItems = _navIndex
