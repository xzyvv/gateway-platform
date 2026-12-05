import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { routes } from './routes'
import {
  ACTIONS,
  QUERY_KEYS,
  ROUTE_NAMES,
  SUB_TABS,
  TABS,
  configWizardLink,
  coreLocation,
  deviceBatchImportLink,
  devicesLink,
  diagnosisLink,
  historyLink,
  logsLink,
  packetCaptureLink,
  pointsLink,
  protocolConvertLink,
  statsReportLink,
  withObjectSession,
} from './links'

const router = createRouter({ history: createMemoryHistory(), routes })

function resolveQuery(location: Parameters<typeof router.resolve>[0]) {
  const resolved = router.resolve(location)
  expect(resolved.name, `命名路由无法解析：${String(location)}`).toBeTruthy()
  return { path: resolved.path, query: resolved.query, fullPath: resolved.fullPath }
}

describe('核心链接构造器', () => {
  it.each(Object.entries(ROUTE_NAMES))('路由名 %s 已在路由表注册', (_key, name) => {
    expect(router.hasRoute(name)).toBe(true)
  })

  it('设备与点位入口使用统一 path/tab', () => {
    expect(resolveQuery(devicesLink()).path).toBe('/devices')
    expect(resolveQuery(devicesLink()).query).toMatchObject({ tab: 'devices' })
    expect(resolveQuery(deviceBatchImportLink()).query).toMatchObject({ tab: 'batch-import' })
    expect(resolveQuery(pointsLink({ device: 'd 1', bus: 'b/1' })).query).toMatchObject({
      tab: 'points', device: 'd 1', bus: 'b/1',
    })
  })

  it('历史、诊断、报文和向导保留对象会话，历史同时写 point_id', () => {
    const session = { bus: 'bus1', device: 'dev1', point: 'p/1' }
    const history = resolveQuery(historyLink(session))
    expect(history.path).toBe('/data')
    expect(history.query).toMatchObject({ tab: 'history', point: 'p/1', point_id: 'p/1', device: 'dev1' })

    const diagnosis = resolveQuery(diagnosisLink(session))
    expect(diagnosis.path).toBe('/ops')
    expect(diagnosis.query).toMatchObject({ tab: 'task-diagnosis', device: 'dev1', point: 'p/1' })

    const packet = resolveQuery(packetCaptureLink(session))
    expect(packet.path).toBe('/acquisition/console')
    expect(packet.query).toMatchObject({ tab: 'packet-capture', bus: 'bus1' })
  })

  it('日志、协议转换、统计报告和配置向导使用登记的子目标', () => {
    expect(resolveQuery(logsLink({ point: 'p1', level: 'error' })).query).toMatchObject({
      tab: 'logs', filter: 'p1', level: 'error',
    })
    expect(resolveQuery(protocolConvertLink({ device: 'd1' })).query).toMatchObject({
      tab: TABS.forwardConfig,
      sub: SUB_TABS.protocolConvert,
      action: ACTIONS.newRule,
      device: 'd1',
    })
    expect(resolveQuery(statsReportLink()).query).toMatchObject({
      tab: 'bus-load', sub: 'stats-report',
    })
    expect(resolveQuery(configWizardLink())).toMatchObject({
      path: '/system/config',
      query: { tab: 'runtime-config', tool: 'wizard' },
    })
  })

  it('空值不写入；额外 query 可覆盖默认 tab；会话只补缺不覆盖显式筛选', () => {
    const base = coreLocation(ROUTE_NAMES.points, TABS.points, {
      device: '',
      point: undefined,
      highlight: 'p1',
    })
    expect(base).toEqual({ name: 'PointHub', query: { tab: 'points', highlight: 'p1' } })

    const overridden = coreLocation(ROUTE_NAMES.points, TABS.points, { tab: 'other' })
    expect(overridden).toMatchObject({ query: { tab: 'other' } })

    const merged = withObjectSession(coreLocation(ROUTE_NAMES.points, TABS.points, {
      [QUERY_KEYS.device]: 'explicit',
    }), { device: 'session', point: 'p1' })
    expect(merged).toMatchObject({ query: { device: 'explicit', point: 'p1' } })
  })
})
