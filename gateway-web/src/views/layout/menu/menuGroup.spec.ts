import { describe, it, expect } from 'vitest'
import {
  findActiveMenuItem,
  findGroupNameByPath,
  findGroupNameByRoute,
  resolveMenuActiveIndex,
} from './index'

describe('菜单 activeTarget 元数据', () => {
  it('快速接入是设备 Hub 的页签：同域内按 ?tab= 区分两个菜单项的高亮', () => {
    expect(findGroupNameByRoute('/devices', 'quick-setup')).toBe('设备')
    expect(findGroupNameByRoute('/devices', { tab: 'quick-setup' })).toBe('设备')
    expect(findGroupNameByRoute('/devices', new URLSearchParams('tab=quick-setup'))).toBe('设备')
    expect(resolveMenuActiveIndex('/devices', { tab: 'quick-setup' })).toBe('/devices?tab=quick-setup')
    expect(findActiveMenuItem('/devices', { tab: 'quick-setup' })?.title).toBe('快速接入')
    // 设备清单页签仍高亮「设备管理」，不能被快速接入抢占
    expect(resolveMenuActiveIndex('/devices', { tab: 'devices' })).toBe('/devices')
    expect(findActiveMenuItem('/devices', { tab: 'devices' })).toBeUndefined()
  })

  it('配置 Hub 不再承载接入工作台，整页归属系统组', () => {
    expect(findGroupNameByRoute('/system/config')).toBe('系统')
    expect(findGroupNameByRoute('/system/config', { tab: 'runtime-config' })).toBe('系统')
    expect(findGroupNameByPath('/system/config')).toBe('系统')
    expect(resolveMenuActiveIndex('/system/config')).toBe('/system/config')
    expect(findActiveMenuItem('/system/config', { tab: 'quick-setup' })).toBeUndefined()
  })

  it('query 为数组时也能命中；缺少声明参数或参数不同则不抢占归属', () => {
    expect(findGroupNameByRoute('/devices', { tab: ['other', 'quick-setup'] })).toBe('设备')
    expect(findActiveMenuItem('/devices', { tool: 'device-groups' })).toBeUndefined()
    expect(findGroupNameByRoute('/devices', { tab: 'quick-setup', sub: 'other' })).toBe('设备')
  })
})
