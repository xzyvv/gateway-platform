import type { LocationQuery } from 'vue-router'
import type { Role } from '@/types/roles'
import { routes } from '@/router/routes'

/**
 * 页签 / 页内分段 / 工具抽屉的界面访问策略。
 *
 * 路由 meta.requireAdmin 只能保护整个页面；Hub 内的 ?tab=、?sub=、?tool= 曾各自
 * 判断角色，直接输入无权限深链时又会被当成“无效页签”静默回退。这里集中登记
 * 这些受限目标，供全局守卫、HubShell、SubTabPanel 和导航搜索共同使用。
 *
 * 注意：角色只控制界面入口，真正授权仍由后端 API scope 执行。
 * 硬件能力、功能开关造成的动态隐藏不属于角色权限，仍由各 Hub 自行过滤。
 */
export type TabAccessRole = Role['id']

type RestrictedQueryKey = 'tab' | 'sub' | 'tool'

interface RestrictedTarget {
  path: string
  key: RestrictedQueryKey
  values: readonly string[]
  roles: readonly TabAccessRole[]
}

const ADMIN_ONLY = ['admin'] as const

/** 配置 Hub 中除「快速接入」外的页签均可改写/回滚整份配置 */
const CONFIG_ADMIN_TABS = new Set(['runtime-config', 'config-versions', 'config-io'])

/** 整页管理权限直接复用路由 meta，避免新增 requireAdmin 页面时漏登记第二份名单。 */
const adminOnlyPaths = new Set(
  routes
    .filter((route) => route.meta?.requireAdmin === true)
    .map((route) => route.path),
)

/** 旧路径会重定向到管理员页；仅用于静态搜索/菜单预检，实际导航由重定向后的守卫再判一次。 */
const legacyAdminOnlyPaths = new Set(['/acquisition/comm-tuning'])

const restrictedTargets: readonly RestrictedTarget[] = [
  {
    path: '/system',
    key: 'tab',
    values: ['overview', 'scheduled-tasks', 'ota', 'api-keys', 'peripherals'],
    roles: ADMIN_ONLY,
  },
  // 已合并页签的旧名同样受限；不能只保护转换后的宿主页签。
  {
    path: '/system',
    key: 'tab',
    values: ['watchdog', 'certificates', 'cellular-status', 'gpio-control'],
    roles: ADMIN_ONLY,
  },
  {
    path: '/system',
    key: 'sub',
    values: ['audit-log'],
    roles: ADMIN_ONLY,
  },
  {
    path: '/system',
    key: 'tab',
    values: ['audit-log'],
    roles: ADMIN_ONLY,
  },
  {
    path: '/uplink',
    key: 'tab',
    values: ['forward-config', 'uplink-tester'],
    roles: ADMIN_ONLY,
  },
  {
    path: '/uplink',
    key: 'tool',
    values: ['uplink-tester'],
    roles: ADMIN_ONLY,
  },
]

export interface QueryTarget {
  path: string
  query: LocationQuery | Record<string, unknown>
}

function queryValues(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  return []
}

function allowsRole(roles: readonly TabAccessRole[], role: TabAccessRole): boolean {
  return roles.includes(role)
}

/** 判断某个 URL query 目标是否允许当前角色访问。未知目标不在这里处理。 */
export function canAccessQueryTarget(
  target: QueryTarget,
  role: TabAccessRole,
): boolean {
  if (adminOnlyPaths.has(target.path) && role !== 'admin') return false
  return canAccessRestrictedQuery(target, role)
}

function canAccessRestrictedQuery(target: QueryTarget, role: TabAccessRole): boolean {
  if (target.path === '/devices/quick-setup' && role === 'viewer') return false
  if (target.path === '/system/config' && role !== 'admin') {
    // viewer 只读：快速接入会真实写入，因此整个配置 Hub 都不开放。
    if (role === 'viewer') return false
    const tab = queryValues(target.query.tab)
    // operator：无 tab（Hub 默认落到快速接入）与 quick-setup 放行；其余页签一律管理员。
    if (tab.some((value) => CONFIG_ADMIN_TABS.has(value) || value === 'wizard')) return false
  }
  for (const restriction of restrictedTargets) {
    if (restriction.path !== target.path) continue
    // key=tab 的规则同时覆盖该页签的所有 sub/tool，新增内部段落无需重复登记。
    const values = queryValues(target.query[restriction.key])
    const restricted = values.some((value) => restriction.values.includes(value))
    if (restricted && !allowsRole(restriction.roles, role)) return false
  }
  return true
}

/** 通用 HubTab.requireAdmin 的统一判定；具体业务目标应优先登记在本表。 */
export function canAccessAdminOnly(role: TabAccessRole): boolean {
  return role === 'admin'
}

/** 守卫使用的完整 query 判定；旧 ?tab= 名已在 restrictedTargets 中登记。 */
export function canAccessRouteQuery(target: QueryTarget, role: TabAccessRole): boolean {
  return canAccessQueryTarget(target, role)
}

/** 从字符串站内链接提取权限检查所需的 path/query；仅供导航索引等静态目标使用。 */
export function canAccessPath(pathWithQuery: string, role: TabAccessRole): boolean {
  const withoutHash = pathWithQuery.split('#', 1)[0] ?? ''
  const question = withoutHash.indexOf('?')
  const path = question < 0 ? withoutHash : withoutHash.slice(0, question)
  const search = question < 0 ? '' : withoutHash.slice(question + 1)
  if (legacyAdminOnlyPaths.has(path) && role !== 'admin') return false
  const query: Record<string, string> = {}
  new URLSearchParams(search).forEach((value, key) => { query[key] = value })
  return canAccessRouteQuery({ path, query }, role)
}
