import { describe, expect, it } from 'vitest'
import { identityCan, canAccessConfigTab, canAccessDeviceTab } from './capabilities'
import { canAccessPath, canAccessRouteQuery } from './tabPermissions'

const apiKey = (scopes: string[], roleId: 'admin' | 'operator' | 'viewer' = 'operator') => ({
  roleId,
  credential: 'api_key' as const,
  scopes,
})

describe('统一 capability：角色矩阵与 API Key scope', () => {
  it('config:write 可保存/重载完整配置，但不获得用户管理或系统管理', () => {
    const identity = apiKey(['config:write'])
    expect(identityCan(identity, 'config.write')).toBe(true)
    expect(identityCan(identity, 'config.reload')).toBe(true)
    expect(identityCan(identity, 'config.read')).toBe(true)
    expect(identityCan(identity, 'device.write')).toBe(false)
    expect(identityCan(identity, 'point.write')).toBe(false)
    expect(identityCan(identity, 'user.manage')).toBe(false)
    expect(identityCan(identity, 'ota.upgrade')).toBe(false)
    expect(identityCan(identity, 'ota.rollback')).toBe(false)
    expect(canAccessConfigTab(identity, 'runtime-config')).toBe(true)
    expect(canAccessConfigTab(identity, 'config-versions')).toBe(true)
    expect(canAccessConfigTab(identity, 'config-io')).toBe(true)
    expect(canAccessDeviceTab(identity, 'quick-setup')).toBe(true)
  })

  it('points:write 只能进入快速接入，不能进完整配置或用户管理页', () => {
    const identity = apiKey(['points:write'])
    expect(identityCan(identity, 'point.write')).toBe(true)
    expect(identityCan(identity, 'device.write')).toBe(false)
    expect(identityCan(identity, 'config.write')).toBe(false)
    expect(canAccessDeviceTab(identity, 'quick-setup')).toBe(true)
    expect(canAccessConfigTab(identity, 'runtime-config')).toBe(false)
    expect(canAccessRouteQuery({ path: '/system/config', query: { tab: 'config-io' } }, identity)).toBe(false)
    expect(canAccessPath('/system?tab=api-keys', identity)).toBe(false)
  })

  it('devices:write 可进入快速接入，但不能代替点位写 scope', () => {
    const identity = apiKey(['devices:write'])
    expect(canAccessDeviceTab(identity, 'quick-setup')).toBe(true)
    expect(identityCan(identity, 'point.write')).toBe(false)
    expect(canAccessConfigTab(identity, 'runtime-config')).toBe(false)
  })

  it('只读 API Key 不能进任何写入向导或完整配置页，即使角色名被推导为 admin', () => {
    const identity = apiKey([], 'admin')
    expect(identityCan(identity, 'config.write')).toBe(false)
    expect(identityCan(identity, 'user.manage')).toBe(false)
    expect(canAccessDeviceTab(identity, 'quick-setup')).toBe(false)
    expect(canAccessConfigTab(identity, 'runtime-config')).toBe(false)
    expect(canAccessPath('/system/config', identity)).toBe(false)
  })

  it('主 token / 旧网关继续使用角色矩阵；viewer 不能进快速接入或配置写页', () => {
    expect(canAccessConfigTab('admin', 'runtime-config')).toBe(true)
    expect(canAccessConfigTab('operator', 'runtime-config')).toBe(false)
    expect(canAccessDeviceTab('operator', 'quick-setup')).toBe(true)
    expect(canAccessDeviceTab('viewer', 'quick-setup')).toBe(false)
    // 设备清单等只读页签不受快速接入的写权限影响
    expect(canAccessDeviceTab('viewer', 'devices')).toBe(true)
    expect(canAccessPath('/system/config', 'operator')).toBe(false)
    expect(canAccessPath('/system/config', 'admin')).toBe(true)
  })

  it('无 tab 的历史 /system/config 按运行参数鉴权；快速接入只看设备 Hub 的同名页签', () => {
    expect(canAccessPath('/system/config', 'operator')).toBe(false)
    expect(canAccessPath('/system/config', apiKey(['points:write']))).toBe(false)
    expect(canAccessPath('/system/config', apiKey(['config:write']))).toBe(true)
    expect(canAccessPath('/devices?tab=quick-setup', apiKey(['points:write']))).toBe(true)
    expect(canAccessPath('/devices?tab=quick-setup', 'viewer')).toBe(false)
  })
})
