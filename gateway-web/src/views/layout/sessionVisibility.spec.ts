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

  it('列表筛选、多对象查询与批量任务不显示，避免把「全部」误当成会话目标', () => {
    for (const name of ['Overview', 'DeviceHub', 'PointHub', 'DataPipelineHub', 'UplinkHub', 'SystemHub', 'ConfigHub']) {
      expect(sessionBarVisibility(route(name)).show, name).toBe(false)
    }
    // 历史/质量/日志即使带 device/point query，也仍是筛选条件，不是单目标操作。
    expect(sessionBarVisibility(route('DataPipelineHub', {
      tab: 'history', device: 'dev1', point: 'p1', point_id: 'p1',
    })).show).toBe(false)
    expect(sessionBarVisibility(route('DataPipelineHub', { tab: 'data-quality', device: 'dev1' })).show).toBe(false)
    expect(sessionBarVisibility(route('SystemHub', { tab: 'logs', device: 'dev1' })).show).toBe(false)
    // 批量命令允许选择多个点位；全局单目标条不能替代页内目标清单。
    expect(sessionBarVisibility(route('ProtocolConsoleHub', {
      tab: 'tester', sub: 'batch-command', device: 'dev1',
    })).show).toBe(false)
    // 采集诊断之外的运维页也不显示
    expect(sessionBarVisibility(route('OpsHub', { tab: 'performance' })).show).toBe(false)
    expect(sessionBarVisibility(route('OpsHub', { tab: 'connection-test' })).show).toBe(false)
  })
})
