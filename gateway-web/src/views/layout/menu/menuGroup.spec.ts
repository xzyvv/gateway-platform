import { describe, expect, it } from 'vitest'
import {
  findActiveMenuItem,
  findGroupNameByPath,
  findGroupNameByRoute,
  resolveMenuActiveIndex,
} from './index'

describe('菜单 activeTarget 元数据', () => {
  it('快速接入虽然落在 /system/config，仍归属设备组并高亮旧菜单 index', () => {
    expect(findGroupNameByRoute('/system/config', 'quick-setup')).toBe('设备')
    expect(findGroupNameByRoute('/system/config', { tab: 'quick-setup' })).toBe('设备')
    expect(findGroupNameByRoute('/system/config', new URLSearchParams('tab=quick-setup'))).toBe('设备')
    expect(resolveMenuActiveIndex('/system/config', { tab: 'quick-setup' })).toBe('/devices/quick-setup')
    expect(findActiveMenuItem('/system/config', { tab: 'quick-setup' })?.title).toBe('快速接入')
    // 不带 tab 的配置 Hub 是管理员运行参数，仍归系统组
    expect(findGroupNameByRoute('/system/config')).toBe('系统')
    expect(findGroupNameByPath('/system/config')).toBe('系统')
    expect(resolveMenuActiveIndex('/system/config')).toBe('/system/config')
  })

  it('其他配置页签保持系统组和默认高亮', () => {
    expect(findGroupNameByRoute('/system/config', 'runtime-config')).toBe('系统')
    expect(findGroupNameByRoute('/system/config', { tab: 'config-versions' })).toBe('系统')
    expect(resolveMenuActiveIndex('/system/config', { tab: 'runtime-config' })).toBe('/system/config')
  })

  it('query 为数组时也能命中；缺少声明参数或参数不同则不抢占归属', () => {
    expect(findGroupNameByRoute('/system/config', { tab: ['other', 'quick-setup'] })).toBe('设备')
    expect(findActiveMenuItem('/system/config', { tool: 'wizard' })).toBeUndefined()
    expect(findGroupNameByRoute('/system/config', { tab: 'quick-setup', sub: 'other' })).toBe('设备')
  })
})
