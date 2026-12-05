import type { LocationQueryRaw, RouteLocationRaw } from 'vue-router'

/**
 * 站内核心链接的路由名与查询键单一来源。
 *
 * 业务代码优先使用命名路由和这里的构造器，避免同一个 tab 在不同页面写成
 * 不同 path/query；来自搜索索引、重定向和动态向导的数据仍可使用字符串路径。
 */
export const ROUTE_NAMES = {
  overview: 'Overview',
  realtime: 'RealtimeMonitor',
  devices: 'DeviceHub',
  points: 'PointHub',
  console: 'ProtocolConsoleHub',
  data: 'DataPipelineHub',
  uplink: 'UplinkHub',
  ops: 'OpsHub',
  system: 'SystemHub',
  config: 'ConfigHub',
} as const

export const QUERY_KEYS = {
  tab: 'tab',
  sub: 'sub',
  tool: 'tool',
  section: 'section',
  action: 'action',
  highlight: 'highlight',
  bus: 'bus',
  device: 'device',
  point: 'point',
  pointId: 'point_id',
  filter: 'filter',
  level: 'level',
} as const

export const TABS = {
  devices: 'devices',
  batchImport: 'batch-import',
  points: 'points',
  history: 'history',
  dataQuality: 'data-quality',
  packetCapture: 'packet-capture',
  debugWizard: 'debug-wizard',
  taskDiagnosis: 'task-diagnosis',
  busLoad: 'bus-load',
  gatewayDiag: 'gateway-diag',
  logs: 'logs',
  forwardConfig: 'forward-config',
  northStatus: 'north-status',
  runtimeConfig: 'runtime-config',
} as const

export const SUB_TABS = {
  healthScore: 'health-score',
  statsReport: 'stats-report',
  diskHealth: 'disk-health',
  healthReport: 'health-report',
  configHealth: 'config-health',
  protocolConvert: 'protocol-convert',
  auditLog: 'audit-log',
  /** 日志与审计页的三个分段；异常清单已收敛到该页 */
  attention: 'attention',
  realtimeLogs: 'realtime',
} as const

export const TOOLS = {
  uplinkTester: 'uplink-tester',
  queueTriage: 'queue-triage',
  wizard: 'wizard',
} as const

export const ACTIONS = {
  edit: 'edit',
  create: 'create',
  newRule: 'new-rule',
} as const

export interface ObjectSessionQuery {
  bus?: string
  device?: string
  point?: string
}

export type LinkExtraQuery = Record<string, string | number | boolean | null | undefined>

function appendQuery(target: LocationQueryRaw, extra: LinkExtraQuery): void {
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null || value === '') continue
    target[key] = typeof value === 'boolean' ? String(value) : value
  }
}

/** 构造命名路由链接；空 tab 不写入，额外参数可覆盖默认 tab。 */
export function coreLocation(
  name: string,
  tab?: string,
  extra: LinkExtraQuery = {},
): RouteLocationRaw {
  const query: LocationQueryRaw = {}
  if (tab) query[QUERY_KEYS.tab] = tab
  appendQuery(query, extra)
  return { name, query }
}

/** 将对象会话补进 query；已有值优先，避免覆盖页面自己的筛选条件。 */
export function withObjectSession(
  location: RouteLocationRaw,
  session: ObjectSessionQuery,
): RouteLocationRaw {
  if (typeof location === 'string') return location
  const query: LocationQueryRaw = { ...(location.query ?? {}) }
  for (const key of [QUERY_KEYS.bus, QUERY_KEYS.device, QUERY_KEYS.point] as const) {
    const value = session[key]?.trim()
    if (value && query[key] === undefined) query[key] = value
  }
  return { ...location, query }
}

export function devicesLink(extra: LinkExtraQuery = {}): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.devices, TABS.devices, extra)
}

export function deviceBatchImportLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.devices, TABS.batchImport)
}

export function pointsLink(
  session: ObjectSessionQuery = {},
  extra: LinkExtraQuery = {},
): RouteLocationRaw {
  return withObjectSession(coreLocation(ROUTE_NAMES.points, TABS.points, extra), session)
}

export function historyLink(
  session: ObjectSessionQuery & { point: string },
): RouteLocationRaw {
  const point = session.point?.trim()
  return withObjectSession(coreLocation(ROUTE_NAMES.data, TABS.history, {
    [QUERY_KEYS.pointId]: point,
  }), session)
}

export function diagnosisLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(
    coreLocation(ROUTE_NAMES.ops, TABS.taskDiagnosis),
    session,
  )
}

export function packetCaptureLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(
    coreLocation(ROUTE_NAMES.console, TABS.packetCapture),
    session,
  )
}

export function debugWizardLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(
    coreLocation(ROUTE_NAMES.console, TABS.debugWizard),
    session,
  )
}

/**
 * 日志与审计：用设备/点位 ID 作为关键词过滤，级别默认 error。
 * 日志正文未必包含结构化字段，因此关键词是现有能力下最稳妥的定位方式。
 *
 * 显式落到「实时日志」分段：该页默认分段已改为「当前异常」，
 * 带关键词的深链若不指定 sub 会停在异常清单上，过滤条件就白带了。
 */
export function logsLink(options: { device?: string; point?: string; level?: string } = {}): RouteLocationRaw {
  const keyword = (options.point || options.device || '').trim()
  return coreLocation(ROUTE_NAMES.system, TABS.logs, {
    [QUERY_KEYS.sub]: SUB_TABS.realtimeLogs,
    [QUERY_KEYS.filter]: keyword,
    [QUERY_KEYS.level]: options.level,
  })
}

/** 当前异常：告警收敛后异常清单的唯一入口（总览与顶栏徽章都跳这里）。 */
export function attentionLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.system, TABS.logs, {
    [QUERY_KEYS.sub]: SUB_TABS.attention,
  })
}

export function protocolConvertLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(coreLocation(ROUTE_NAMES.uplink, TABS.forwardConfig, {
    [QUERY_KEYS.sub]: SUB_TABS.protocolConvert,
    [QUERY_KEYS.action]: ACTIONS.newRule,
  }), session)
}

export function statsReportLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.ops, TABS.busLoad, {
    [QUERY_KEYS.sub]: SUB_TABS.statsReport,
  })
}

export function configWizardLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.config, TABS.runtimeConfig, {
    [QUERY_KEYS.tool]: TOOLS.wizard,
  })
}
