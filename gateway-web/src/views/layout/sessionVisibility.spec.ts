import { describe, expect, it } from 'vitest'
import { sessionBarVisibility } from './sessionVisibility'
import type { RouteLocationNormalized } from 'vue-router'

function route(name: string | undefined, query: Record<string, unknown> = {}): RouteLocationNormalized {
  return { name, query } as unknown as RouteLocationNormalized
}

describe('sessionBarVisibility', () => {
  it('点位读写与采集诊断可改选，显示设备 + 点位', () => {
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'tester' }))).toMatchObject({
      show: true, readonly: false, bus: false, device: true, point: true,
    })
    expect(sessionBarVisibility(route('OpsHub', { tab: 'task-diagnosis' }))).toMatchObject({
      show: true, readonly: false, bus: false, device: true, point: true,
    })
  })

  it('协议调试台的总线动作只显示总线；调试向导隐藏（自带选择）', () => {
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'register-scan' }))).toMatchObject({
      show: true, readonly: false, bus: true, device: false, point: false,
    })
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'debug-wizard' })).show).toBe(false)
  })

  it('报文页签按分段判：捕获段是结果过滤器（隐藏），编辑/单步显示总线', () => {
    // FE-13：三段合并为 ?tab=packet，分段名沿用旧页签名；旧深链在 HubShell 转写前也要一致。
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'packet' })).show).toBe(false)
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'packet', sub: 'packet-capture' })).show).toBe(false)
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'packet', sub: 'packet-editor' }))).toMatchObject({
      show: true, readonly: false, bus: true, device: false, point: false,
    })
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'packet', sub: 'step-debug' })).show).toBe(true)
    // 旧页签名深链（HubShell 转写前）
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'packet-capture' })).show).toBe(false)
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'packet-editor' })).show).toBe(true)
    expect(sessionBarVisibility(route('ProtocolConsoleHub', { tab: 'step-debug' })).show).toBe(true)
  })

  it('设备/点位/历史/质量页只读展示已选目标：不改选、不写地址栏', () => {
    // 这几页的 bus/device/point 是列表筛选（空 = 全部），与会话目标语义不同；
    // 若给成可改选并同步地址栏，设备/点位清单的 action=edit 深链会定位到无关对象。
    expect(sessionBarVisibility(route('DeviceHub', { tab: 'devices' }))).toMatchObject({
      show: true, readonly: true, bus: true, device: true, point: false,
    })
    expect(sessionBarVisibility(route('DeviceHub', { tab: 'health-score' })).readonly).toBe(true)
    // 接入工作台：页内自带总线 / 设备 / 点位选择，只读条只用于确认会话目标已跟随
    expect(sessionBarVisibility(route('DeviceHub', { tab: 'quick-setup' }))).toMatchObject({
      show: true, readonly: true, bus: true, device: true, point: true,
    })
    expect(sessionBarVisibility(route('PointHub', { tab: 'points' }))).toMatchObject({
      show: true, readonly: true, bus: false, device: true, point: true,
    })
    expect(sessionBarVisibility(route('DataPipelineHub', { tab: 'history' }))).toMatchObject({
      show: true, readonly: true, bus: false, device: true, point: true,
    })
    expect(sessionBarVisibility(route('DataPipelineHub', { tab: 'data-quality' }))).toMatchObject({
      show: true, readonly: true, bus: false, device: true, point: true,
    })
    // 即使地址栏已带 device/point（筛选/深链），也仍是只读展示
    expect(sessionBarVisibility(route('DataPipelineHub', {
      tab: 'history', device: 'dev1', point: 'p1', point_id: 'p1',
    })).readonly).toBe(true)
  })

  it('其余列表筛选、多对象查询与批量任务不显示，避免把「全部」误当成会话目标', () => {
    for (const name of ['OverviewHub', 'UplinkHub', 'SystemHub', 'ConfigHub']) {
      expect(sessionBarVisibility(route(name)).show, name).toBe(false)
    }
    // 同 Hub 的其它页签不是单对象操作页
    expect(sessionBarVisibility(route('DeviceHub', { tab: 'device-templates' })).show).toBe(false)
    expect(sessionBarVisibility(route('DeviceHub', { tab: 'batch-import' })).show).toBe(false)
    expect(sessionBarVisibility(route('PointHub', { tab: 'formula-points' })).show).toBe(false)
    expect(sessionBarVisibility(route('DataPipelineHub', { tab: 'data-compression' })).show).toBe(false)
    // 日志支持多对象查询，空条件不是「当前目标」
    expect(sessionBarVisibility(route('SystemHub', { tab: 'logs', device: 'dev1' })).show).toBe(false)
    // 批量命令允许选择多个点位；全局单目标条不能替代页内目标清单。
    expect(sessionBarVisibility(route('ProtocolConsoleHub', {
      tab: 'tester', sub: 'batch-command', device: 'dev1',
    })).show).toBe(false)
    // 采集诊断之外的运维页也不显示
    expect(sessionBarVisibility(route('OpsHub', { tab: 'performance' })).show).toBe(false)
    // 连通与探测页的默认分段（连接测试）逐设备执行，不需要会话目标
    expect(sessionBarVisibility(route('OpsHub', { tab: 'connection-test' })).show).toBe(false)
    expect(sessionBarVisibility(route('OpsHub', { tab: 'connection-test', sub: 'link-test' })).show).toBe(false)
  })

  it('连通与探测页的探测分段按总线显示会话条（连接测试不需要目标）', () => {
    for (const sub of ['slave-scan', 'auto-detect']) {
      expect(sessionBarVisibility(route('OpsHub', { tab: 'connection-test', sub }))).toMatchObject({
        show: true, readonly: false, bus: true, device: false, point: false,
      })
    }
  })
})
