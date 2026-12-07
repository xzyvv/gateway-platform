import type { Role } from '@/types/roles'
import { roleHasPermission, ROLES, type Permission } from '@/types/roles'

/**
 * 前端 capability 的统一输入。
 *
 * - 角色来自 whoami 的粗粒度推导，供开发 mock 与首帧兜底；
 * - `credential='api_key'` 时必须以 `scopes` 为准，不能先过 operator 角色矩阵；
 * - `credential='primary'` / `unknown` 按角色矩阵处理（unknown 只可能是 whoami
 *   尚未返回的首帧，沿用历史 admin 默认值，whoami 后立即收敛）。
 */
export interface AccessIdentity {
  roleId: Role['id']
  credential?: 'primary' | 'api_key' | 'unknown'
  scopes?: readonly string[]
}

/** 后端 scope 到前端写 capability 的唯一映射。 */
const WRITE_SCOPE_BY_PERMISSION: Partial<Record<Permission, string>> = {
  'config.write': 'config:write',
  // 后端 reload 与保存同属配置写域，没有单独的 config:reload scope。
  'config.reload': 'config:write',
  'device.write': 'devices:write',
  'point.write': 'points:write',
}

/**
 * 判断真实凭证是否拥有某项 capability。
 *
 * 后端授权仍是最终依据；这里只负责让路由、菜单和按钮使用同一套可见性口径。
 * `config.write` 对应后端 `config:write`：可保存、导入、回滚和热重载配置；
 * 它不等于用户/系统管理，也不会获得明文密钥导出等仅主 token 的能力。
 */
export function identityCan(identity: AccessIdentity, perm: Permission): boolean {
  // API Key 必须以真实 scopes 为准；即使用户名被推导为 admin，也不能绕过 scope。
  if (identity.credential === 'api_key') {
    const scopes = identity.scopes ?? []
    if (scopes.includes('*') || scopes.includes('admin')) return true

    const scope = WRITE_SCOPE_BY_PERMISSION[perm]
    if (scope) return scopes.includes(scope)

    // 读接口只要求密钥有效，不校验 read scope；用户/系统管理能力除外。
    if (perm === 'user.manage' || perm === 'ota.upgrade' || perm === 'ota.rollback') return false
    if (perm === 'system.read') return false
    // config.read 对任意有效密钥开放（GET 配置仅要求有效 token）。
    if (perm === 'config.read' || perm === 'device.read' || perm === 'point.read' || perm === 'logs.read') {
      return true
    }
    return false
  }

  if (identity.roleId === 'admin') return true
  return roleHasPermission(ROLES[identity.roleId], perm)
}

/** 路由/菜单使用的轻量身份（避免依赖 Pinia，可在纯函数测试中直接构造）。 */
export type RouteIdentity = Role['id'] | AccessIdentity

export function normalizeIdentity(identity: RouteIdentity): AccessIdentity {
  return typeof identity === 'string' ? { roleId: identity } : identity
}

/** 配置 Hub 的页签访问 capability；未知页签交给 Hub 回退，不在此误伤。 */
export type ConfigHubTab = 'runtime-config' | 'config-versions' | 'config-io'

export function canAccessConfigTab(identity: RouteIdentity, tab: string | undefined): boolean {
  const access = normalizeIdentity(identity)
  // 无 tab 的 /system/config 是历史运行参数入口；接入工作台已迁到设备 Hub。
  const value = tab ?? 'runtime-config'
  if (value === 'runtime-config' || value === 'config-versions' || value === 'config-io') {
    // config:write 密钥可进入完整配置页（动作按钮仍按具体 capability 显隐）；
    // 只有设备/点位写权限的 operator 不允许进入，避免看到整份配置与回滚入口。
    return identityCan(access, 'config.write')
  }
  return true
}

/** 设备 Hub 的页签访问 capability；未知页签交给 Hub 回退，不在此误伤。 */
export function canAccessDeviceTab(identity: RouteIdentity, tab: string | undefined): boolean {
  const access = normalizeIdentity(identity)
  if (tab === 'quick-setup') {
    // 快速接入是真实写入向导：只读角色/无任何相关写 scope 的密钥不开放。
    return identityCan(access, 'device.write')
      || identityCan(access, 'point.write')
      || identityCan(access, 'config.write')
  }
  return true
}
