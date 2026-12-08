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
  /**
   * 页内定位参数：全站唯一一种。Hub 主页签用 tab，页内分段 / 区块一律用 sub；
   * 旧 ?section=（运行参数分节）由路由守卫归一化成 sub，新链接不再生成。
   */
  sub: 'sub',
  tool: 'tool',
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

/**
 * Hub 主页签（`?tab=`）全量取值：9 个 Hub 共 30 个页签，一个不漏。
 *
 * 与各 Hub 组件 `tabs[].name` 的一致性由 linkConstants.spec.ts 双向守护：
 * 组件里新增页签而这里漏登记（或这里写了组件里没有的幽灵值）都会让门禁失败。
 * 两个 Hub 各有一个 `overview` 页签（概览 › 运行总览 / 系统 › 网关信息），
 * 因此拆成 overview 与 systemOverview 两个键，避免按值反查时混淆。
 */
export const TABS = {
  // ── 概览 /overview ──
  overview: 'overview',
  /** 概览 › 实时数据；与 SUB_TABS.realtimeLogs 同值不同键，命名上区分开避免混用 */
  overviewRealtime: 'realtime',
  // ── 设备 /devices ──
  devices: 'devices',
  quickSetup: 'quick-setup',
  deviceTemplates: 'device-templates',
  batchImport: 'batch-import',
  // ── 点位 /points ──
  points: 'points',
  formulaPoints: 'formula-points',
  // ── 采集调试 /acquisition/console ──
  /** 采集调试台的日常闭环页签：选设备与点位 → 读写 → 看原始报文 */
  tester: 'tester',
  debugWizard: 'debug-wizard',
  registerScan: 'register-scan',
  /** 报文页签（捕获 / 编辑 / 单步三段合并后的页签名） */
  packet: 'packet',
  // ── 数据 /data ──
  history: 'history',
  dataCompression: 'data-compression',
  dataQuality: 'data-quality',
  // ── 配置管理 /system/config ──
  runtimeConfig: 'runtime-config',
  configVersions: 'config-versions',
  configIo: 'config-io',
  // ── 系统 /system ──
  /** 系统 › 网关信息；与 TABS.overview 同值不同键 */
  systemOverview: 'overview',
  scheduledTasks: 'scheduled-tasks',
  ota: 'ota',
  logs: 'logs',
  apiKeys: 'api-keys',
  peripherals: 'peripherals',
  // ── 上行 /uplink ──
  forwardConfig: 'forward-config',
  northStatus: 'north-status',
  // ── 运维 /ops ──
  taskDiagnosis: 'task-diagnosis',
  /** 运维 › 连通与探测：逐设备采集链路 / 上行通道连通性的执行页 */
  connectionTest: 'connection-test',
  gatewayDiag: 'gateway-diag',
  busLoad: 'bus-load',
} as const

/**
 * 页内分段与区块（`?sub=`）全量取值。
 *
 * 三类来源：SubTabPanel 分段（各 Board 的 `tabs[].name`）、页内区块
 * （如 protocol-convert）、运行参数分节（useConfigActions 的 CONFIG_TABS）。
 * 覆盖性由 linkConstants.spec.ts 守护。
 */
export const SUB_TABS = {
  // ── 采集调试：点位读写 / 寄存器扫描 / 报文调试 ──
  batchCommand: 'batch-command',
  modbusMap: 'modbus-map',
  packetCapture: 'packet-capture',
  packetEditor: 'packet-editor',
  stepDebug: 'step-debug',
  // ── 点位：回收站 ──
  pointTrash: 'point-trash',
  // ── 运维：运行观测 / 健康诊断 / 连通与探测 ──
  statsReport: 'stats-report',
  metricsDashboard: 'metrics-dashboard',
  diskHealth: 'disk-health',
  healthReport: 'health-report',
  configHealth: 'config-health',
  /** 自诊断：分段名与宿主页签同名（/ops?tab=gateway-diag&sub=gateway-diag） */
  gatewayDiag: 'gateway-diag',
  /** 连通与探测页的默认分段（连接测试） */
  linkTest: 'link-test',
  slaveScan: 'slave-scan',
  autoDetect: 'auto-detect',
  // ── 系统：自动化 / 安全凭据 / 日志与审计 / 平台外设 ──
  watchdog: 'watchdog',
  diagnosticConsole: 'diagnostic-console',
  certificates: 'certificates',
  /** 日志与审计页的三个分段；异常清单已收敛到该页 */
  attention: 'attention',
  realtimeLogs: 'realtime',
  auditLog: 'audit-log',
  cellularStatus: 'cellular-status',
  gpioControl: 'gpio-control',
  // ── 配置管理：导入导出 ──
  fragmentImport: 'fragment-import',
  // ── 设备：批量接入 ──
  discoverWizard: 'discover-wizard',
  // ── 上行：页内区块（useSectionOpen 展开，不是 SubTabPanel 分段） ──
  protocolConvert: 'protocol-convert',
  // ── 运行参数分节（与 useConfigActions 的 CONFIG_TABS 一一对应） ──
  configBuses: 'buses',
  configCommParams: 'comm-params',
  configWeb: 'web',
  configMqtt: 'mqtt',
  configNtp: 'ntp',
  configTelemetry: 'telemetry',
  configQueue: 'queue',
  configWebhook: 'webhook',
  configOpcua: 'opcua',
  configModbusServer: 'modbus-server',
  configModbusPassthrough: 'modbus-passthrough',
  configRaw: 'raw',
} as const

/**
 * 页内工具抽屉（`?tool=`）全量取值。
 *
 * 工具不是 Hub 主页签，无法从 tabs 声明自动提取，因此这里与
 * navTargets.spec.ts 的 toolNamesByBase 白名单保持一致。
 */
export const TOOLS = {
  /** 上行配置页签的抽屉 */
  uplinkTester: 'uplink-tester',
  /** 上行状态页的抽屉 */
  queueTriage: 'queue-triage',
  /** 设备清单的抽屉 */
  deviceGroups: 'device-groups',
  /** 点位清单批量面板的各分段：?tool= 直接落到对应分段 */
  pointClone: 'point-clone',
  findReplace: 'find-replace',
  addrCalculator: 'addr-calculator',
  addressOffset: 'address-offset',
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

/**
 * 路由名取值类型：只接受 ROUTE_NAMES 里的名字。
 *
 * 之前是 `string`，拼错路由名要等运行时 404 或元测试才发现；收窄成联合类型后
 * 编译期就能拦住（站内字符串路径仍可用于搜索索引与重定向等动态场景）。
 */
export type RouteName = (typeof ROUTE_NAMES)[keyof typeof ROUTE_NAMES]

/** 构造命名路由链接；空 tab 不写入，额外参数可覆盖默认 tab。 */
export function coreLocation(
  name: RouteName,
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

/**
 * 数据 › 历史数据（不带点位）。
 *
 * 「实时数据」页的趋势图是 WebSocket 帧在前端内存里的滚动窗口（刷新即丢），
 * 需要可留存、可复现的完整趋势时用它跳到历史数据页再选点位。
 */
export function historyBoardLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.data, TABS.history)
}

/**
 * 概览 › 实时数据。
 *
 * 历史数据页给出「看实时值」的回跳：历史页给的是落盘数据，现场要看「现在还在不在跳」
 * 必须回实时页，两页互链避免用户自己在两个 Hub 之间找。
 */
export function realtimeLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(coreLocation(ROUTE_NAMES.overview, TABS.overviewRealtime), session)
}

export function diagnosisLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(
    coreLocation(ROUTE_NAMES.ops, TABS.taskDiagnosis),
    session,
  )
}

export function packetCaptureLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  // FE-13：捕获是「报文调试」页签内的分段（?tab=packet&sub=packet-capture）
  const base = coreLocation(ROUTE_NAMES.console, TABS.packet, { [QUERY_KEYS.sub]: SUB_TABS.packetCapture })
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
 * 运维 › 连通与探测 › 从站扫描：找出总线上未知的从站地址。
 *
 * 从站扫描与参数探测原是「采集调试 › 从站探测」页签的两段，R9 起与连接测试合并为
 * 同一页的分段；调试向导里的「地址对不对」一类检查统一跳到这里执行。
 */
export function slaveScanLink(session: ObjectSessionQuery = {}): RouteLocationRaw {
  return withObjectSession(
    coreLocation(ROUTE_NAMES.ops, TABS.connectionTest, {
      [QUERY_KEYS.sub]: SUB_TABS.slaveScan,
    }),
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

/** 配置审计：审计记录的唯一入口（系统 › 日志与审计 › 配置审计）。 */
export function auditLogLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.system, TABS.logs, {
    [QUERY_KEYS.sub]: SUB_TABS.auditLog,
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
 * 运行参数 › 总线分节（只读展示）。
 *
 * 总线参数（波特率 / 帧格式 / 对端地址 / 协议变体 / 采集调优）的唯一可写入口是接入工作台
 * 的总线段（就地保存并立即生效）；本页只保留总线身份（名称 / 协议）与删除。
 * 仍需要指到这一页的只有「读取失败 → 核对总线参数」这类只读场景。
 */
export function busConfigSectionLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.config, TABS.runtimeConfig, {
    [QUERY_KEYS.sub]: SUB_TABS.configBuses,
  })
}

/**
 * 运行参数 › MQTT 分节。
 *
 * N1 起 MQTT / Webhook 的连接参数与启用开关只有这一处可写（草稿 + 后端校验 + 二次确认
 * + 版本记录）；「上行 › 通道转发」只保留运行态与连通性测试，改参数一律深链到这里。
 */
export function mqttConfigSectionLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.config, TABS.runtimeConfig, {
    [QUERY_KEYS.sub]: SUB_TABS.configMqtt,
  })
}

/** 运行参数 › Webhook 分节：与 MQTT 同理，通道转发不再自带第二套可写表单。 */
export function webhookConfigSectionLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.config, TABS.runtimeConfig, {
    [QUERY_KEYS.sub]: SUB_TABS.configWebhook,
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

// ── 通用页签入口：业务页面跳「某个页签看一眼」时用，避免手写路径字符串 ──────

/** 运维 › 运行观测（总线负载 / 采集统计 / 运行指标 / 磁盘健康的宿主页签）。 */
export function busLoadLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.ops, TABS.busLoad)
}

/** 运维 › 运行观测 › 运行指标：概览的「今日采集量」与「查看运行指标」直达这里。 */
export function metricsDashboardLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.ops, TABS.busLoad, {
    [QUERY_KEYS.sub]: SUB_TABS.metricsDashboard,
  })
}

/** 上行转发 › 上行状态：采集队列积压与断连续传的权威页。 */
export function northStatusLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.uplink, TABS.northStatus)
}

/** 系统设置 › 网关信息（该 Hub 的默认页签）。 */
export function systemLink(): RouteLocationRaw {
  return coreLocation(ROUTE_NAMES.system, TABS.systemOverview)
}
