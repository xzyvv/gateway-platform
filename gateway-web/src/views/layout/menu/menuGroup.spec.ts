import { describe, expect, it } from 'vitest'
import { findGroupNameByPath, findGroupNameByRoute } from './index'

describe('findGroupNameByRoute', () => {
  it('快速接入虽然落在 /system/config，仍归属设备组', () => {
    expect(findGroupNameByRoute('/system/config', 'quick-setup')).toBe('设备')
    // 不带 tab 的配置 Hub 是管理员运行参数，仍归系统组
    expect(findGroupNameByRoute('/system/config')).toBe('系统')
    expect(findGroupNameByPath('/system/config')).toBe('系统')
  })

  it('其他配置页签保持系统组', () => {
    expect(findGroupNameByRoute('/system/config', 'runtime-config')).toBe('系统')
    expect(findGroupNameByRoute('/system/config', 'config-versions')).toBe('系统')
  })
})
