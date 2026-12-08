import type { LocationQueryRaw, RouteLocationRaw } from 'vue-router'

/**
 * 站内核心链接的路由名与查询键单一来源。
 *
 * 业务代码优先使用命名路由和这里的构造器，避免同一个 tab 在不同页面写成
 * 不同 path/query；来自搜索索引、重定向和动态向导的数据仍可使用字符串路径。
 */
export const ROUTE_NAMES = {
  overview: 'OverviewHub',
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
  /**
   * 审计日志的动作筛选键：与深链动作 `action` 拆开，否则在审计页选个筛选
   * 就会让其它页误判为「打开编辑」。详见 docs/architecture/frontend-url-params.md。
   */
  auditAction: 'audit_action',
  highlight: 'highlight',
  /**
   * 接入工作台的一次性预填键：只由「就地建设备」入口写入，工作台挂载时读取一次。
   * 不得改用裸 bus / device —— 那是对象会话键，由 useObjectSession 独占。
   */
  onboardingBus: 'onb_bus',
  onboardingSlave: 'onb_slave',
  onboardingName: 'onb_name',
  bus: 'bus',
  device: 'device',
  point: 'point',
  /**
   * 页面筛选键：页面自己的过滤条件不得占用会话裸键（bus/device/point），
   * 否则在页面里选个筛选就会静默改写调试目标。详见
   * docs/architecture/frontend-url-params.md。
   */
  fbus: 'fbus',
  fdevice: 'fdevice',
  fpoint: 'fpoint',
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
  /** 报文页签（捕获 / 编辑 / 单步三段合并后的页签名） */
  packet: 'packet',
  /** 采集调试台的日常闭环页签：选设备与点位 → 读写 → 看原始报文 */
  tester: 'tester',
  debugWizard: 'debug-wizard',
  taskDiagnosis: 'task-diagnosis',
  /** 运维 › 连接测试：逐设备采集链路 / 上行通道连通性的执行页 */
  connectionTest: 'connection-test',
  busLoad: 'bus-load',
  gatewayDiag: 'gateway-diag',
  logs: 'logs',
  forwardConfig: 'forward-config',
  northStatus: 'north-status',
  runtimeConfig: 'runtime-config',
  quickSetup: 'quick-setup',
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
} as const

export const ACTIONS = {
  edit: 'edit',
  create: 'create',
  newRule: 'new-rule',
} as const

/** 深链动作取值白名单：不认识的取值一律忽略，避免别页写入的同名键触发动作 */
const ACTION_VALUES: ReadonlySet<string> = new Set(Object.values(ACTIONS))

/**
 * 读取一次性深链动作（`?action=xxx`）。
 *
 * `action` 只承载深链动作，审计日志的动作筛选已改用 `audit_action`；这里再按白名单
 * 校验一次，URL 里残留的旧值或别页写入的同名键都不会误触发「自动打开编辑」。
 */
export function readActionQuery(query: LocationQueryRaw): string | undefined {
  const raw = query[QUERY_KEYS.action]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && ACTION_VALUES.has(value) ? value : undefined
}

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

/** 会话键 → 页面筛选键：页面筛选与会话目标必须分键，否则互相覆盖。 */
const FILTER_KEY_BY_SESSION: Record<keyof ObjectSessionQuery, string> = {
  bus: QUERY_KEYS.fbus,
  device: QUERY_KEYS.fdevice,
  point: QUERY_KEYS.fpoint,
}

/**
 * 把会话目标同时落到目标页自己的筛选键上（只补缺）。
 *
 * 页面筛选键已与会话裸键分离：不显式补这一步，站内跳转虽然带着会话目标，
 * 目标页的筛选条件却不会跟过来（抓包页要重选总线、点位页要重选设备）。
 */
export function withPageFilters(
  location: RouteLocationRaw,
  filters: ObjectSessionQuery,
): RouteLocationRaw {
  if (typeof location === 'string') return location
  const query: LocationQueryRaw = { ...(location.query ?? {}) }
  for (const [sessionKey, filterKey] of Object.entries(FILTER_KEY_BY_SESSION)) {
    const key = sessionKey as keyof ObjectSessionQuery
    const value = filters[key]?.trim()
    // 链接已显式带会话键时以它为准，不再补筛选键，避免两套值打架
    if (!value || query[key] !== undefined || query[filterKey] !== undefined) continue
    query[filterKey] = value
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
  const base = coreLocation(ROUTE_NAMES.points, TABS.points, extra)
  // 点位清单的「当前设备」是页面筛选：会话设备要同时落到 fdevice，页面才会停在该设备。
  // 先补筛选键再补会话键：筛选键只补缺，不能盖掉链接里显式写的会话键。
  return withObjectSession(withPageFilters(base, { device: session.device }), session)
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
  // FE-13：捕获是「报文调试」页签内的分段（?tab=packet&sub=packet-capture）
  const base = coreLocation(ROUTE_NAMES.console, TABS.packet, { [QUERY_KEYS.sub]: TABS.packetCapture })
  // 抓包页按总线/设备过滤现场帧：筛选键与设备清单一致用 f 前缀
  return withObjectSession(
    withPageFilters(base, { bus: session.bus, device: session.device }),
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
 * 运维 › 连接测试：逐设备采集链路 / 上行通道连通性的**执行页**。
 *
 * 调试向导里「链路通不通」这一类检查不再自己探测，统一跳到这里执行
 * （带着总线/设备会话），避免同一件事在两个入口各做一遍。
 */
export function connectionTestLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(
    coreLocation(ROUTE_NAMES.ops, TABS.connectionTest),
    session,
  )
}

/**
 * 点位读写：采集调试台里唯一以「设备」为入口的日常闭环（读写 → 看原始报文）。
 *
 * 设备清单的会话条是只读的（页面筛选不写地址栏，见 sessionVisibility.ts），
 * 从清单去调试台只能靠行内深链把总线 + 设备带过去，否则目标页要重选一遍。
 */
export function testerLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(
    coreLocation(ROUTE_NAMES.console, TABS.tester),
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

/**
 * 运维 › 健康诊断 › 健康报告：网关级健康结论与明细的唯一权威页。
 *
 * 组件状态、分级问题清单与逐总线明细只在这一页完整绘制，其它页面（运行总览、
 * 系统 › 网关信息、自诊断）一律只留结论并深链到这里，避免同一份
 * /api/health/report 快照在多处各画一遍。
 */
export function healthReportLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.ops, TABS.gatewayDiag, {
    [QUERY_KEYS.sub]: SUB_TABS.healthReport,
  })
}

/**
 * 运行参数 › 总线分节。
 *
 * 接入工作台就地新建的总线只填端口 / 波特率 / 协议，其余串口与网络参数按工业默认值补齐；
 * 超时 / 重试 / 重试间隔已在工作台就地可改，这里是「其余默认值项」的精调落点。
 */
export function busConfigSectionLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.config, TABS.runtimeConfig, {
    [QUERY_KEYS.section]: 'buses',
  })
}

/**
 * 运行参数 › MQTT 分节。
 *
 * 工作台不再自带第二套上行表单：MQTT 主通道统一在「运行参数 › MQTT」编辑
 * （与「上行配置」抽屉同一个 MqttConfigTab），这里只给一个直达入口。
 */
export function mqttConfigSectionLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.config, TABS.runtimeConfig, {
    [QUERY_KEYS.section]: 'mqtt',
  })
}

/**
 * 接入工作台（总线 → 设备 → 点位 一屏三段）。
 *
 * 工作台是设备 Hub 的「快速接入」页签：设备/点位/扫描结果上的「就地建设备」入口
 * 统一走这里，不再有配置管理里的第二套向导壳。
 *
 * 预填（总线 / 从站地址 / 建议设备名）走一次性键 onb_bus / onb_slave / onb_name，
 * 不占用会话键 bus / device。
 */
export function onboardingLink(
  prefill: { bus?: string; slaveId?: number; name?: string } = {},
): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.devices, TABS.quickSetup, {
    [QUERY_KEYS.onboardingBus]: prefill.bus,
    [QUERY_KEYS.onboardingSlave]: prefill.slaveId,
    [QUERY_KEYS.onboardingName]: prefill.name,
  })
}

/**
 * 上行测试：上行配置页签内的抽屉（`?tool=uplink-tester`）。
 *
 * 建站链路的最后一段是「验证转发真的发出去了」，工作台不搬第二套上行表单，
 * 只给到这一个既有抽屉的直达入口。
 */
export function uplinkTesterLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.uplink, TABS.forwardConfig, {
    [QUERY_KEYS.tool]: TOOLS.uplinkTester,
  })
}
