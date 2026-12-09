import type { Role } from '@/types/roles'
import { roleHasPermission, ROLES, type Permission } from '@/types/roles'

/**
 * 前端 capability 的统一输入。
 *
 * - 角色来自 whoami 的粗粒度推导，供开发 mock 与首帧兜底；
 * - `credential='primary'` / `unknown` 按角色矩阵处理（unknown 只可能是 whoami
 *   尚未返回的首帧，沿用历史 admin 默认值，whoami 后立即收敛）。
 */
export interface AccessIdentity {
  roleId: Role['id']
  credential?: 'primary' | 'unknown'
  scopes?: readonly string[]
}

/**
 * 判断真实凭证是否拥有某项 capability。
 *
 * 后端授权仍是最终依据；这里只负责让路由、菜单和按钮使用同一套可见性口径。
 */
export function identityCan(identity: AccessIdentity, perm: Permission): boolean {
  if (identity.roleId === 'admin') return true
  return roleHasPermission(ROLES[identity.roleId], perm)
}

/** 路由/菜单使用的轻量身份（避免依赖 Pinia，可在纯函数测试中直接构造）。 */
export type RouteIdentity = Role['id'] | AccessIdentity

export function normalizeIdentity(identity: RouteIdentity): AccessIdentity {
  return typeof identity === 'string' ? { roleId: identity } : identity
}

/** 配置 Hub 的页签访问 capability；未知页签交给 Hub 回退，不在此误伤。 */
export type ConfigHubTab = 'runtime-config'

export function canAccessConfigTab(identity: RouteIdentity, tab: string | undefined): boolean {
  const access = normalizeIdentity(identity)
  // 无 tab 的 /system/config 是历史运行参数入口；接入工作台已迁到设备 Hub。
  const value = tab ?? 'runtime-config'
  if (value === 'runtime-config') {
    // 只有具备配置写能力的角色可进入完整配置页（动作按钮仍按具体 capability 显隐）；
    // 只有设备/点位写权限的 operator 不允许进入，避免看到整份配置与回滚入口。
    return identityCan(access, 'config.write')
  }
  return true
}

/** 设备 Hub 的页签访问 capability；未知页签交给 Hub 回退，不在此误伤。 */
export function canAccessDeviceTab(identity: RouteIdentity, tab: string | undefined): boolean {
  const access = normalizeIdentity(identity)
  if (tab === 'quick-setup') {
    // 快速接入是真实写入向导：只读角色不开放。
    return identityCan(access, 'device.write')
      || identityCan(access, 'point.write')
      || identityCan(access, 'config.write')
  }
  return true
}
