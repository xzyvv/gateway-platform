import { describe, expect, it } from 'vitest'
import type { RouteLocation } from 'vue-router'
import {
  buildLoginLocation,
  legacyRedirect,
  MAX_FALLBACK_FROM_LENGTH,
  normalizeFallbackFrom,
  resolvePostLoginTarget,
  safeInternalPath,
} from './redirects'

function sourceRoute(query: Record<string, unknown> = {}): RouteLocation {
  return {
    query,
    hash: '#source-row',
  } as unknown as RouteLocation
}

describe('登录回跳', () => {
  it('默认总览和根路径不增加 redirect 参数，保持原登录 URL', () => {
    expect(buildLoginLocation('/')).toEqual({ name: 'Login' })
    expect(buildLoginLocation('/overview')).toEqual({ name: 'Login' })
  })

  it('完整保留深链的 path、多值 query 与 hash，并作为单个 redirect 参数传递', () => {
    const fullPath = '/devices?tab=devices&device=dev-1&point=p%261&tag=a&tag=b#row-7'
    const location = buildLoginLocation(fullPath)

    expect(location).toEqual({
      name: 'Login',
      query: { redirect: fullPath },
    })
    expect(resolvePostLoginTarget(fullPath)).toBe(fullPath)
  })

  it('接受普通站内路径，包括编码后的查询内容', () => {
    expect(safeInternalPath('/data?device=dev%261#row')).toBe(true)
  })

  it.each([
    'https://evil.example.com/phishing',
    '//evil.example.com/phishing',
    '/\\evil.example.com/phishing',
    'javascript:alert(1)',
    'data:text/html,test',
    '',
    'relative/path',
  ])('拒绝站外或非法回跳目标：%s', (target) => {
    expect(safeInternalPath(target)).toBe(false)
    expect(resolvePostLoginTarget(target)).toBe('/overview')
  })

  it('登录页自身不能作为回跳目标，避免循环', () => {
    expect(resolvePostLoginTarget('/login?redirect=%2Foverview')).toBe('/overview')
  })

  it('非字符串及重复 query 参数不能作为回跳地址', () => {
    expect(resolvePostLoginTarget(['/devices', '/overview'])).toBe('/overview')
    expect(resolvePostLoginTarget(undefined)).toBe('/overview')
  })
})

describe('异常页来源地址', () => {
  it('保留长度上限内的完整站内路径', () => {
    const value = `/devices?device=dev-1#row`
    expect(normalizeFallbackFrom(value)).toBe(value)
    expect(normalizeFallbackFrom(`/devices?x=${'a'.repeat(MAX_FALLBACK_FROM_LENGTH)}`)).toBe('')
  })

  it('拒绝重复参数、站外地址和异常页自循环', () => {
    expect(normalizeFallbackFrom(['/devices', '/overview'])).toBe('')
    expect(normalizeFallbackFrom('//evil.example.com')).toBe('')
    expect(normalizeFallbackFrom('/forbidden?from=%2Foverview')).toBe('')
  })
})

describe('旧路径重定向', () => {
  it('保留来源 query/hash，固定 tab/sub/tool 覆盖旧值', () => {
    const redirect = legacyRedirect('/ops?tab=gateway-diag&sub=health-report')
    const result = redirect(sourceRoute({
      tab: 'old-devices',
      sub: 'old-sub',
      device: 'dev-1',
      point: 'p&1',
      tag: ['a', 'b'],
    }))

    expect(result).toMatchObject({
      path: '/ops',
      query: {
        tab: 'gateway-diag',
        sub: 'health-report',
        device: 'dev-1',
        point: 'p&1',
        tag: ['a', 'b'],
      },
      hash: '#source-row',
    })
  })

  it('可把旧 tab 转成新页面的 sub，且目标固定 tab 仍优先生效', () => {
    const redirect = legacyRedirect('/acquisition/console?tab=tester', {
      tabAliasToSub: { 'batch-command': 'batch-command' },
    })

    expect(redirect(sourceRoute({ tab: 'batch-command', device: 'dev-1' }))).toMatchObject({
      path: '/acquisition/console',
      query: { tab: 'tester', sub: 'batch-command', device: 'dev-1' },
    })
    expect(redirect(sourceRoute({ tab: 'tester', sub: 'read' }))).toMatchObject({
      query: { tab: 'tester', sub: 'read' },
    })
  })

  it('目标自带固定 fav=1 时覆盖来源 fav=0，其他参数仍保留', () => {
    // 与 /ops/batch-monitor 的真实重定向目标同形：实时数据已是概览 Hub 的页签
    const redirect = legacyRedirect('/overview?tab=realtime&fav=1')
    const result = redirect(sourceRoute({ fav: '0', device: 'dev-1' }))

    expect(result).toMatchObject({
      path: '/overview',
      query: { tab: 'realtime', fav: '1', device: 'dev-1' },
      hash: '#source-row',
    })
  })

  it('拒绝站外重定向目标', () => {
    expect(() => legacyRedirect('https://evil.example.com')).toThrow('站内绝对路径')
    expect(() => legacyRedirect('//evil.example.com')).toThrow('站内绝对路径')
  })
})
