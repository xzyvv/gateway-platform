import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { routes } from './routes'
import {
  ACTIONS,
  QUERY_KEYS,
  ROUTE_NAMES,
  SUB_TABS,
  TABS,
  busConfigSectionLink,
  connectionTestLink,
  historyBoardLink,
  realtimeLink,
  coreLocation,
  debugWizardLink,
  deviceBatchImportLink,
  devicesLink,
  diagnosisLink,
  healthReportLink,
  historyLink,
  logsLink,
  mqttConfigSectionLink,
  onboardingLink,
  packetCaptureLink,
  pointsLink,
  protocolConvertLink,
  readActionQuery,
  statsReportLink,
  testerLink,
  uplinkTesterLink,
  webhookConfigSectionLink,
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
      // 页面筛选键与会话键分离：点位清单的设备选择读 fdevice
      fdevice: 'd 1',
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
    expect(packet.query).toMatchObject({
      tab: 'packet', sub: 'packet-capture', bus: 'bus1',
      // 抓包页按总线/设备过滤读筛选键
      fbus: 'bus1', fdevice: 'dev1',
    })
  })

  it('点位读写带对象会话落到采集调试台（清单 → 调试不必重选目标）', () => {
    const tester = resolveQuery(testerLink({ bus: 'bus1', device: 'dev1' }))
    expect(tester.path).toBe('/acquisition/console')
    expect(tester.query).toMatchObject({ tab: 'tester', bus: 'bus1', device: 'dev1' })
  })

  it('连接测试与调试向导互相指向，并带上对象会话', () => {
    // 连通性执行只在连接测试做：向导的链路类检查项跳到这里，连接测试失败后跳回向导
    const session = { bus: 'bus1', device: 'dev1' }
    const ct = resolveQuery(connectionTestLink(session))
    expect(ct.path).toBe('/ops')
    expect(ct.query).toMatchObject({ tab: TABS.connectionTest, bus: 'bus1', device: 'dev1' })

    const wizard = resolveQuery(debugWizardLink(session))
    expect(wizard.path).toBe('/acquisition/console')
    expect(wizard.query).toMatchObject({ tab: TABS.debugWizard, bus: 'bus1', device: 'dev1' })
  })

  it('日志、协议转换、统计报告和接入工作台使用登记的子目标', () => {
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
    // 接入工作台归位到设备 Hub：预填走一次性键，不占用会话键
    expect(resolveQuery(onboardingLink({ bus: 'COM3', slaveId: 7 }))).toMatchObject({
      path: '/devices',
      query: { tab: TABS.quickSetup, onb_bus: 'COM3', onb_slave: '7' },
    })
    // 「读取失败 → 核对总线参数」等只读场景仍指到运行参数的总线分节（页内定位统一用 sub）
    expect(resolveQuery(busConfigSectionLink())).toMatchObject({
      path: '/system/config',
      query: { tab: TABS.runtimeConfig, sub: 'buses' },
    })
    // N1：MQTT / Webhook 的参数与启用只有运行参数一处可写，通道转发只给深链
    expect(resolveQuery(mqttConfigSectionLink())).toMatchObject({
      path: '/system/config',
      query: { tab: TABS.runtimeConfig, sub: 'mqtt' },
    })
    expect(resolveQuery(webhookConfigSectionLink())).toMatchObject({
      path: '/system/config',
      query: { tab: TABS.runtimeConfig, sub: 'webhook' },
    })
    // 实时数据 ↔ 历史数据互链：两页都有趋势图，但数据源与生命周期不同
    expect(resolveQuery(historyBoardLink())).toMatchObject({
      path: '/data',
      query: { tab: TABS.history },
    })
    expect(resolveQuery(realtimeLink())).toMatchObject({
      path: '/overview',
      query: { tab: TABS.overviewRealtime },
    })
    // 建议设备名同样走一次性键，不占用会话键
    expect(resolveQuery(onboardingLink({ bus: 'COM3', slaveId: 7, name: 'COM3_slave_7' })).query).toMatchObject({
      onb_name: 'COM3_slave_7',
    })
    // 建站最后一段「验证转发」落到上行配置页签内的上行测试抽屉
    expect(resolveQuery(uplinkTesterLink())).toMatchObject({
      path: '/uplink',
      query: { tab: TABS.forwardConfig, tool: 'uplink-tester' },
    })
  })

  it('健康报告深链固定落到运维 › 健康诊断 › 健康报告分段', () => {
    // 引用方（结论条 / 总览入口）都走这个构造器，不各自手写 path/query
    const health = resolveQuery(healthReportLink())
    expect(health.path).toBe('/ops')
    expect(health.query).toMatchObject({ tab: TABS.gatewayDiag, sub: SUB_TABS.healthReport })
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

describe('readActionQuery — 深链动作白名单', () => {
  it('只认已登记的深链动作，其余取值一律忽略', () => {
    // 现场风险：审计页曾把 action 当筛选值写进 URL，别页读到就会「打开列表自动弹编辑」。
    expect(readActionQuery({ action: ACTIONS.edit })).toBe('edit')
    expect(readActionQuery({ action: ACTIONS.create })).toBe('create')
    expect(readActionQuery({ action: ACTIONS.newRule })).toBe('new-rule')
    expect(readActionQuery({ action: 'config.update' })).toBeUndefined()
    expect(readActionQuery({ action: '' })).toBeUndefined()
    expect(readActionQuery({})).toBeUndefined()
  })

  it('多值与数组形态取首个并同样走白名单', () => {
    expect(readActionQuery({ action: ['edit', 'create'] })).toBe('edit')
    expect(readActionQuery({ action: ['config.update'] })).toBeUndefined()
    expect(readActionQuery({ action: null })).toBeUndefined()
  })
})
