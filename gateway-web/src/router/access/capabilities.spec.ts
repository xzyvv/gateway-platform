import { describe, expect, it } from 'vitest'
import { identityCan, canAccessConfigTab, canAccessDeviceTab } from './capabilities'
import { canAccessPath, canAccessRouteQuery } from './tabPermissions'

describe('统一 capability：角色矩阵', () => {
  it('admin 拥有全部 capability', () => {
    const identity = { roleId: 'admin' as const, credential: 'primary' as const, scopes: ['*'] }
    expect(identityCan(identity, 'config.write')).toBe(true)
    expect(identityCan(identity, 'config.reload')).toBe(true)
    expect(identityCan(identity, 'config.read')).toBe(true)
    expect(identityCan(identity, 'device.write')).toBe(true)
    expect(identityCan(identity, 'point.write')).toBe(true)
    expect(identityCan(identity, 'user.manage')).toBe(true)
    expect(canAccessConfigTab(identity, 'runtime-config')).toBe(true)
    expect(canAccessDeviceTab(identity, 'quick-setup')).toBe(true)
  })

  it('operator 可写设备与点位，但不能进完整配置或用户管理页', () => {
    const identity = { roleId: 'operator' as const }
    expect(identityCan(identity, 'point.write')).toBe(true)
    expect(identityCan(identity, 'device.write')).toBe(true)
    expect(identityCan(identity, 'config.write')).toBe(false)
    expect(identityCan(identity, 'user.manage')).toBe(false)
    expect(canAccessDeviceTab(identity, 'quick-setup')).toBe(true)
    expect(canAccessConfigTab(identity, 'runtime-config')).toBe(false)
    expect(canAccessRouteQuery({ path: '/system/config', query: { tab: 'runtime-config' } }, identity)).toBe(false)
    expect(canAccessPath('/system?tab=api-keys', identity)).toBe(false)
  })

  it('viewer 不能进任何写入向导或完整配置页', () => {
    const identity = { roleId: 'viewer' as const }
    expect(identityCan(identity, 'config.write')).toBe(false)
    expect(identityCan(identity, 'user.manage')).toBe(false)
    expect(canAccessDeviceTab(identity, 'quick-setup')).toBe(false)
    expect(canAccessConfigTab(identity, 'runtime-config')).toBe(false)
    expect(canAccessPath('/system/config', identity)).toBe(false)
    // 设备清单等只读页签不受快速接入的写权限影响
    expect(canAccessDeviceTab(identity, 'devices')).toBe(true)
  })

  it('无 tab 的历史 /system/config 按运行参数鉴权；快速接入只看设备 Hub 的同名页签', () => {
    expect(canAccessPath('/system/config', 'operator')).toBe(false)
    expect(canAccessPath('/system/config', 'admin')).toBe(true)
    expect(canAccessPath('/devices?tab=quick-setup', 'operator')).toBe(true)
    expect(canAccessPath('/devices?tab=quick-setup', 'viewer')).toBe(false)
  })
})
