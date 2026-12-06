import { describe, expect, it } from 'vitest'
import {
  canAccessAdminOnly,
  canAccessPath,
  canAccessRouteQuery,
  canAccessQueryTarget,
} from './tabPermissions'

describe('页签级权限策略', () => {
  it('系统管理页签仅管理员可访问，日志页签对所有角色开放', () => {
    for (const tab of ['overview', 'scheduled-tasks', 'ota', 'api-keys', 'peripherals']) {
      expect(canAccessRouteQuery({ path: '/system', query: { tab } }, 'operator')).toBe(false)
      expect(canAccessRouteQuery({ path: '/system', query: { tab } }, 'viewer')).toBe(false)
      expect(canAccessRouteQuery({ path: '/system', query: { tab } }, 'admin')).toBe(true)
    }
    expect(canAccessRouteQuery({ path: '/system', query: { tab: 'logs' } }, 'viewer')).toBe(true)
  })

  it('旧页签名和页内分段使用同一权限口径', () => {
    expect(canAccessRouteQuery({ path: '/system', query: { tab: 'watchdog' } }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/system', query: { tab: 'certificates' } }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/system', query: { tab: 'logs', sub: 'audit-log' } }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/system', query: { tab: 'audit-log' } }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/system', query: { tab: 'audit-log' } }, 'admin')).toBe(true)
  })

  it('受限父页签的内部段落统一继承管理员限制，无需逐段重复登记', () => {
    expect(canAccessRouteQuery({
      path: '/system', query: { tab: 'api-keys', sub: 'certificates' },
    }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({
      path: '/system', query: { tab: 'peripherals', sub: 'gpio-control' },
    }, 'viewer')).toBe(false)
    expect(canAccessRouteQuery({
      path: '/system', query: { tab: 'scheduled-tasks', sub: 'watchdog' },
    }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({
      path: '/system', query: { tab: 'api-keys', sub: 'certificates' },
    }, 'admin')).toBe(true)
  })

  it('上行配置与测试抽屉仅管理员可见，运行状态和队列排障保持开放', () => {
    expect(canAccessRouteQuery({ path: '/uplink', query: { tab: 'forward-config' } }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/uplink', query: { tab: 'forward-config', tool: 'uplink-tester' } }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/uplink', query: { tab: 'north-status', tool: 'queue-triage' } }, 'operator')).toBe(true)
    expect(canAccessRouteQuery({ path: '/uplink', query: { tab: 'uplink-tester' } }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/uplink', query: { tab: 'uplink-tester' } }, 'admin')).toBe(true)
  })

  it('其他 Hub 的未知 tab 交给路由契约和 Hub 回退，不在权限表中误伤', () => {
    expect(canAccessRouteQuery({ path: '/ops', query: { tab: 'ota' } }, 'viewer')).toBe(true)
    expect(canAccessRouteQuery({ path: '/points', query: { tab: 'points', tool: 'point-clone' } }, 'viewer')).toBe(true)
    expect(canAccessQueryTarget({ path: '/system', query: { tab: 'unknown' } }, 'viewer')).toBe(true)
  })

  it('配置 Hub：operator 只能进明确的 quick-setup，无 tab 历史链接按运行参数鉴权', () => {
    expect(canAccessRouteQuery({ path: '/system/config', query: {} }, 'operator')).toBe(false)
    expect(canAccessRouteQuery({ path: '/system/config', query: { tab: 'quick-setup' } }, 'operator')).toBe(true)
    expect(canAccessRouteQuery({ path: '/system/config', query: { tab: 'quick-setup' } }, 'admin')).toBe(true)
    for (const tab of ['runtime-config', 'config-versions', 'config-io', 'wizard']) {
      expect(canAccessRouteQuery({ path: '/system/config', query: { tab } }, 'operator')).toBe(false)
      expect(canAccessRouteQuery({ path: '/system/config', query: { tab } }, 'admin')).toBe(true)
    }
    expect(canAccessRouteQuery({ path: '/system/config', query: { tab: 'quick-setup' } }, 'viewer')).toBe(false)
  })

  it('静态链接检查支持完整 path/query，并保护配置管理整页', () => {
    expect(canAccessPath('/system?tab=ota', 'operator')).toBe(false)
    expect(canAccessPath('/system?tab=logs&sub=audit-log#row', 'operator')).toBe(false)
    expect(canAccessPath('/system?tab=logs#realtime', 'viewer')).toBe(true)
    expect(canAccessPath('/system/config?tab=runtime-config', 'operator')).toBe(false)
    expect(canAccessPath('/system/config?tab=runtime-config', 'admin')).toBe(true)
    expect(canAccessPath('/system/config?tab=quick-setup', 'operator')).toBe(true)
    // 旧快速接入路径会重定向到新页签；静态预检不再把它当管理员页
    expect(canAccessPath('/devices/quick-setup', 'operator')).toBe(true)
    expect(canAccessPath('/acquisition/comm-tuning', 'operator')).toBe(false)
    expect(canAccessPath('/devices/quick-setup', 'admin')).toBe(true)
    expect(canAccessAdminOnly('admin')).toBe(true)
    expect(canAccessAdminOnly('viewer')).toBe(false)
  })
})
