import { describe, expect, it } from 'vitest'
import { sessionBarVisibility } from './sessionVisibility'
import type { RouteLocationNormalized } from 'vue-router'

function route(name: string | undefined, query: Record<string, unknown> = {}): RouteLocationNormalized {
  return { name, query } as unknown as RouteLocationNormalized
}

describe('sessionBarVisibility', () => {
  it('点位读写与采集诊断显示设备 + 点位', () => {
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'tester' }))).toMatchObject({
      show: true, bus: false, device: true, point: true,
    })
    expect(sessionBarVisibility(route('OpsHub', { tab: 'task-diagnosis' }))).toMatchObject({
      show: true, bus: false, device: true, point: true,
    })
  })

  it('协议调试台的总线动作只显示总线；抓包与调试向导隐藏（语义不同/自带选择）', () => {
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'register-scan' }))).toMatchObject({
      show: true, bus: true, device: false, point: false,
    })
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'packet-capture' })).show).toBe(false)
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'debug-wizard' })).show).toBe(false)
  })

  it('列表筛选页与无对象页面不显示，避免把「全部」误当成会话目标', () => {
    for (const name of ['Overview', 'DeviceHub', 'PointHub', 'DataPipelineHub', 'UplinkHub', 'SystemHub']) {
      expect(sessionBarVisibility(route(name)).show, name).toBe(false)
    }
    // 采集诊断之外的运维页也不显示
    expect(sessionBarVisibility(route('OpsHub', { tab: 'performance' })).show).toBe(false)
  })
})
