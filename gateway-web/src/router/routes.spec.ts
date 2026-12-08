import { describe, it, expect } from 'vitest'
import type { RouteLocation } from 'vue-router'
import { routes } from '@/router/routes'
import { getRedirectTarget } from '@/router/redirects'

/**
 * 路由元数据契约测试
 *
 * 路由表是「新增页面」时最容易漏改的地方（标题、管理员标记、懒加载、重定向目标），
 * 且漏了不会报错、只会静默表现成"标签页标题是空的"或"菜单点了没反应"。
 * 这里把四条约定固定下来，并用快照兜住 meta 的意外改动。
 */

/** 有组件定义的页面路由（排除 redirect-only 记录） */
const pageRoutes = routes.filter((r) => typeof r.component === 'function' || Array.isArray(r.component))

/** redirect-only 记录（路径别名跳转，如快捷入口）；兼容函数式旧链重定向。 */
const redirectRoutes = routes.filter((r) => getRedirectTarget(r.redirect) !== null)

describe('路由元数据', () => {
  it('每个页面路由都有 name 和 meta.title', () => {
    const missing = pageRoutes
      .filter((r) => !r.name || !r.meta?.title)
      .map((r) => r.path)

    expect(missing).toEqual([])
  })

  it('path 与 name 全局唯一', () => {
    const paths = routes.map((r) => r.path)
    expect(new Set(paths).size).toBe(paths.length)

    const names = pageRoutes.map((r) => String(r.name))
    expect(new Set(names).size).toBe(names.length)
  })

  it('页面组件必须是懒加载函数（不得静态 import，破坏分包）', () => {
    // 静态组件会让该页面连同依赖进入首屏 chunk；与 vite.config 的分包策略冲突。
    const eager = pageRoutes.filter((r) => typeof r.component !== 'function').map((r) => r.path)
    expect(eager).toEqual([])
  })

  it('redirect 目标必须是已登记的路由路径', () => {
    const known = new Set(routes.map((r) => r.path))
    const broken = redirectRoutes
      .map((r) => ({ from: r.path, to: getRedirectTarget(r.redirect)!.split('?')[0]! }))
      .filter(({ to }) => !known.has(to))

    expect(broken).toEqual([])
  })

  it('每条旧链重定向都保留来源业务参数和 hash，并用固定参数覆盖旧 tab', () => {
    expect(redirectRoutes.length).toBeGreaterThan(0)
    const legacyRecords = redirectRoutes.filter(
      (r) => typeof r.redirect === 'function' && 'target' in r.redirect,
    )
    expect(legacyRecords).toHaveLength(redirectRoutes.length)

    for (const record of legacyRecords) {
      const result = (record.redirect as unknown as (to: RouteLocation) => {
        query?: Record<string, unknown>
        hash?: string
      })({
        query: {
          device: 'dev-1',
          point_id: 'p1,p2',
          tag: ['a', 'b'],
          tab: 'stale-tab',
        },
        hash: '#source-row',
      } as unknown as RouteLocation)

      expect(result.query?.device, record.path).toBe('dev-1')
      expect(result.query?.point_id, record.path).toBe('p1,p2')
      expect(result.query?.tag, record.path).toEqual(['a', 'b'])
      expect(result.hash, record.path).toBe('#source-row')

      const target = getRedirectTarget(record.redirect)!
      const fixed = new URLSearchParams(target.split('?')[1] ?? '')
      fixed.forEach((value, key) => {
        expect(result.query?.[key], `${record.path} 的固定参数 ${key}`).toBe(value)
      })
    }
  })

  it('requireAdmin 若存在必须为 true（避免写成字符串导致守卫误判）', () => {
    const invalid = routes
      .filter((r) => 'requireAdmin' in (r.meta ?? {}))
      .filter((r) => (r.meta as { requireAdmin?: unknown }).requireAdmin !== true)
      .map((r) => r.path)

    expect(invalid).toEqual([])
  })

  it('9 个 Hub 路由的 path / name / title / 懒加载精确登记', () => {
    // 显式台账取代整表快照：新增/删除 Hub 会直接给出可读的差异，
    // 不再需要事后 `vitest -u` 同步一个几百行的快照文件。
    const expected = [
      { path: '/overview', name: 'OverviewHub', title: '概览' },
      { path: '/devices', name: 'DeviceHub', title: '设备管理' },
      { path: '/points', name: 'PointHub', title: '点位管理' },
      { path: '/acquisition/console', name: 'ProtocolConsoleHub', title: '采集调试' },
      { path: '/data', name: 'DataPipelineHub', title: '数据流水' },
      { path: '/uplink', name: 'UplinkHub', title: '上行转发' },
      { path: '/ops', name: 'OpsHub', title: '运维监控' },
      { path: '/system', name: 'SystemHub', title: '系统设置' },
      { path: '/system/config', name: 'ConfigHub', title: '配置管理' },
    ].sort((a, b) => a.path.localeCompare(b.path))

    const actual = pageRoutes
      .map((r) => ({
        path: r.path,
        name: String(r.name),
        title: r.meta?.title as string,
        hub: r.meta?.hub === true,
        lazy: typeof r.component === 'function',
      }))
      .sort((a, b) => a.path.localeCompare(b.path))

    expect(actual).toEqual(expected.map((r) => ({ ...r, hub: true, lazy: true })))
  })
})
