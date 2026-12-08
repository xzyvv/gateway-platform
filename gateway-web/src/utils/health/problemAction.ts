/**
 * 健康问题码 → 处置入口（唯一真源）。
 *
 * 后端 `build_health_problems`（gateway-api/src/web/api/system/handlers/status/report.rs）
 * 产出的 `problems[]` 只有 `level / code / message / hint`；总线级问题（`BUS_*`）额外带
 * `bus`（= 配置里的 `port_name`）。除此之外**没有 device / point 标识**。
 *
 * 因此处置入口只能落在「不需要预先选定会话目标」的页面上——凡是跳到需要会话的页签
 * （如采集诊断），用户必然要在顶栏重选一遍设备与点位，等于把排查变成两件事。
 * `BUS_*` 是唯一例外：带 `bus` 时直接落到该总线的设备清单（筛选键 `fbus`），
 * 省掉现场在设备页再挑一次总线。
 *
 * 早期映射把 QUEUE_* 指向 `/ops?tab=task-diagnosis`，而队列问题的处置动作是
 * 「确认上行通道是否长期停滞」，与点位级诊断无关；采集队列观测与队列处置也已并入
 * 「上行转发 › 上行状态」，故统一指向那里。
 *
 * 「当前异常」与「健康报告」两处共用这一份映射，避免两页各写一份后互相漂移。
 */

/** 处置入口的路由目标 */
export interface ProblemActionTarget {
  path: string
  query?: Record<string, string>
}

export interface ProblemAction {
  /** 按钮文案：说清「去了能做什么」，而不是页面名 */
  action: string
  to: ProblemActionTarget
}

/** 队列积压 / 容量压力 / 数据被淘汰：处置动作都在上行侧 */
const QUEUE_TARGET: ProblemActionTarget = { path: '/uplink', query: { tab: 'north-status' } }

/** 设备清单：总线问题的处置现场（按总线筛出掉线设备） */
const DEVICES_TARGET: ProblemActionTarget = { path: '/devices', query: { tab: 'devices' } }

/** 总线级问题码：只有这几类带 `bus`，可直达该总线的设备清单 */
const BUS_CODES: ReadonlySet<string> = new Set([
  'BUS_ALL_OFFLINE',
  'BUS_PARTIAL_OFFLINE',
  'BUS_LOW_SUCCESS_RATE',
])

const PROBLEM_ACTION: Record<string, ProblemAction> = {
  MQTT_DISCONNECTED: { action: '查看上行状态', to: QUEUE_TARGET },
  // 数据已被物理删除且不可恢复：先确认上行通道，而不是去点位级诊断
  QUEUE_DATA_EVICTED: { action: '查看队列与上行状态', to: QUEUE_TARGET },
  QUEUE_CAPACITY_PRESSURE: { action: '查看队列与上行状态', to: QUEUE_TARGET },
  QUEUE_BACKPRESSURE: { action: '查看队列与上行状态', to: QUEUE_TARGET },
  QUEUE_BACKLOG: { action: '查看队列与上行状态', to: QUEUE_TARGET },
  // 后端 hint 明确「无需处置」，入口只给结论依据
  QUEUE_LOCAL_HISTORY: {
    action: '查看健康报告',
    to: { path: '/ops', query: { tab: 'gateway-diag', sub: 'health-report' } },
  },
  // 死信数据在网关本地，重投入口在「系统 › 网关信息 › 设备端死信」
  DEAD_LETTER_PENDING: { action: '查看设备端死信', to: { path: '/system', query: { tab: 'overview' } } },
  // 死信库查不到 = outbox 库路径/磁盘问题，先看磁盘
  DEAD_LETTER_UNAVAILABLE: {
    action: '查看磁盘健康',
    to: { path: '/ops', query: { tab: 'bus-load', sub: 'disk-health' } },
  },
  BUS_ALL_OFFLINE: { action: '查看设备管理', to: DEVICES_TARGET },
  BUS_PARTIAL_OFFLINE: { action: '查看设备管理', to: DEVICES_TARGET },
  BUS_LOW_SUCCESS_RATE: { action: '查看设备管理', to: DEVICES_TARGET },
  DISK_SPACE_LOW: {
    action: '查看磁盘健康',
    to: { path: '/ops', query: { tab: 'bus-load', sub: 'disk-health' } },
  },
  DISK_SPACE_CRITICAL: {
    action: '查看磁盘健康',
    to: { path: '/ops', query: { tab: 'bus-load', sub: 'disk-health' } },
  },
  OTA_IN_PROGRESS: { action: '查看固件升级', to: { path: '/system', query: { tab: 'ota' } } },
}

/** 未登记的新问题码退化为「查看健康报告」，不静默吞掉 */
export const DEFAULT_PROBLEM_ACTION: ProblemAction = {
  action: '查看健康报告',
  to: { path: '/ops', query: { tab: 'gateway-diag', sub: 'health-report' } },
}

/**
 * 问题码 → 处置入口；未登记时回落到健康报告。
 *
 * `bus` 只对 `BUS_*` 生效：带上后入口落到该总线的设备清单（`fbus` 是页面筛选键，
 * 不得占用会话键 `bus`，见 docs/architecture/frontend-url-params.md）。旧后端不带
 * `bus` 时退回「全部设备」，不会因为缺字段而跳错页。
 */
export function problemActionFor(code: string, bus?: string): ProblemAction {
  const base = PROBLEM_ACTION[code] ?? DEFAULT_PROBLEM_ACTION
  const name = bus?.trim()
  if (!name || !BUS_CODES.has(code)) return base
  return { action: base.action, to: { path: base.to.path, query: { ...base.to.query, fbus: name } } }
}

/** 已登记处置入口的问题码（供测试守护覆盖率，避免后端新增 code 后长期无人认领） */
export function registeredProblemCodes(): string[] {
  return Object.keys(PROBLEM_ACTION)
}
