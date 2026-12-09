import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { usePermission } from './usePermission'
import { useAuthStore } from '@/stores/auth'

/**
 * 后端只有主 token（管理员等价）；前端角色矩阵只用于按钮显隐。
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

  it('operator 不能新建总线/模板/保存上行', () => {
    const auth = useAuthStore()
    auth.roleId = 'operator'
    const { can } = usePermission()
    expect(can('config.write')).toBe(false)
    expect(can('device.write')).toBe(true)
    expect(can('point.write')).toBe(true)
  })

  it('viewer 不能写', () => {
    const auth = useAuthStore()
    auth.roleId = 'viewer'
    const { can } = usePermission()
    expect(can('point.write')).toBe(false)
    expect(can('config.write')).toBe(false)
    expect(can('device.read')).toBe(true)
  })
})
