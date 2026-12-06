import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { usePermission } from './usePermission'
import { useAuthStore } from '@/stores/auth'

/**
 * API 密钥可能只有单一写 scope（如 points:write），不能仅凭 operator 角色
 * 就显示设备/总线写入口。这里锁定「角色矩阵 + 真实 scope」的交集判定。
 */
describe('usePermission.can', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('主 token / admin 角色按角色矩阵放行', () => {
    const auth = useAuthStore()
    auth.roleId = 'admin'
    auth.credential = 'primary'
    const { can } = usePermission()
    expect(can('config.write')).toBe(true)
    expect(can('device.write')).toBe(true)
  })

  it('operator 但无 config:write 时不能新建总线/模板/保存上行', () => {
    const auth = useAuthStore()
    auth.roleId = 'operator'
    auth.credential = 'api_key'
    auth.scopes = ['devices:write', 'points:write']
    const { can } = usePermission()
    expect(can('config.write')).toBe(false)
    expect(can('device.write')).toBe(true)
    expect(can('point.write')).toBe(true)
  })

  it('只有 points:write 的密钥不应看到设备写入口', () => {
    const auth = useAuthStore()
    auth.roleId = 'operator'
    auth.credential = 'api_key'
    auth.scopes = ['points:write']
    const { can } = usePermission()
    expect(can('device.write')).toBe(false)
    expect(can('point.write')).toBe(true)
    // 读接口只要求密钥有效，不校验 read scope
    expect(can('device.read')).toBe(true)
  })

  it('只有 config:write 的密钥也能新建总线/模板，但不能创建设备或点位', () => {
    const auth = useAuthStore()
    // whoami 会把任意 write scope 推导为 operator，config:write 也不例外
    auth.roleId = 'operator'
    auth.credential = 'api_key'
    auth.scopes = ['config:write']
    const { can } = usePermission()
    expect(can('config.write')).toBe(true)
    expect(can('device.write')).toBe(false)
    expect(can('point.write')).toBe(false)
  })

  it('viewer（无任何 write scope）不能写', () => {
    const auth = useAuthStore()
    auth.roleId = 'viewer'
    auth.credential = 'api_key'
    auth.scopes = ['points:read']
    const { can } = usePermission()
    expect(can('point.write')).toBe(false)
    expect(can('config.write')).toBe(false)
  })
})
