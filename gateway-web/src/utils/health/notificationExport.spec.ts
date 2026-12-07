import { describe, expect, it } from 'vitest'
import type { AppNotification } from '@/stores/notifications'
import {
  buildAllNotificationsText,
  buildNotificationJson,
  redactNotificationText,
  safeNotificationRoute,
} from './notificationExport'

function notification(over: Partial<AppNotification> = {}): AppNotification {
  return {
    id: 1,
    type: 'error',
    title: '保存失败',
    message: '请求失败',
    timestamp: new Date('2026-12-07T08:00:00Z').getTime(),
    read: false,
    ...over,
  }
}

describe('通知导出脱敏', () => {
  it('遮蔽 Bearer、token/password、URL query 与私钥', () => {
    const text = redactNotificationText(
      'Bearer abc.def.ghi token=plain-text password: hunter2 '
      + 'https://host/api?access_token=secret123 '
      + '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----',
    )
    expect(text).toContain('Bearer ***')
    expect(text).toContain('token=***')
    expect(text).toContain('password: ***')
    expect(text).toContain('access_token=***')
    expect(text).not.toContain('abc.def.ghi')
    expect(text).not.toContain('plain-text')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('secret123')
    expect(text).not.toContain('MIIabc')
  })

  it('JSON 风格凭据和 URL userinfo 也不会进入导出文本', () => {
    const text = redactNotificationText(
      '响应 {"access_token":"json-secret","password":"p@ss"} '
      + 'https://user:pass@host/api?x=1',
    )
    expect(text).toContain('"access_token":"***"')
    expect(text).toContain('"password":"***"')
    expect(text).toContain('https://***@host/api')
    expect(text).not.toContain('json-secret')
    expect(text).not.toContain('p@ss')
  })

  it('来源路由保留路径和参数名，丢弃所有 query 值与 URL 凭据', () => {
    expect(safeNotificationRoute('/points?device=电表A&token=abc#detail?id=p1'))
      .toBe('/points?device=***&token=***#detail?id=***')
    expect(safeNotificationRoute('http://user:pass@192.168.1.2:8080/points?device=d1'))
      .toBe('/points?device=***')
  })

  it('请求关联键保留排查所需方法/路径/序号，但不导出 query 值', () => {
    const json = buildNotificationJson([notification({
      requestKey: 'GET:/api/devices?token=secret&page=2:1700000000000:7',
    })])
    expect(JSON.parse(json).items[0].requestKey)
      .toBe('GET:/api/devices?token=***&page=***:1700000000000:7')
    expect(json).not.toContain('secret')
  })

  it('JSON 含 schema、保留策略、请求关联和脱敏后的完整记录', () => {
    const json = buildNotificationJson([notification({
      code: 4002,
      traceId: 'trace-1',
      requestKey: 'POST:/api/points:1',
      from: '/points?token=secret',
      message: '保存失败 token=do-not-export',
    })], Date.parse('2026-12-07T09:00:00Z'))
    const parsed = JSON.parse(json)
    expect(parsed).toMatchObject({
      schema: 'gateway-notifications/v1',
      retention: { maxItems: 50, ttlDays: 7 },
      items: [{
        code: 4002,
        traceId: 'trace-1',
        requestKey: 'POST:/api/points:1',
        from: '/points?token=***',
      }],
    })
    expect(json).not.toContain('do-not-export')
    expect(json).not.toContain('secret')
  })

  it('全部复制文本复用相同脱敏，并明确空列表', () => {
    expect(buildAllNotificationsText([])).toBe('暂无通知记录')
    const text = buildAllNotificationsText([
      notification({ message: 'Authorization: Bearer top-secret' }),
    ])
    expect(text).toContain('Bearer ***')
    expect(text).not.toContain('top-secret')
  })
})
