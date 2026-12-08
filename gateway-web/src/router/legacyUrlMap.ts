/**
 * 历史 URL 兼容规则台账。
 *
 * 页面合并 / 改名后，旧书签与外部深链不能直接失效，于是全站累积了三层兼容规则：
 *
 * | 层 | 实现位置 | 机制 | 本台账条数 |
 * |---|---|---|---|
 * | route-redirect | `routes/index.ts` 的 `legacyRedirect` | 旧 path → 新 path+query | 13 |
 * | hub-alias | 各 Hub `tabs[].aliases` / `toolAliases` | 同 Hub 内 `?tab=旧名` → `?tab=宿主&sub\|tool=旧名` | 28 |
 * | guard | `router/index.ts` 的 `beforeEach` | 跨 Hub 迁移，HubShell 处理不了 | 5 |
 *
 * 这三层过去只散落在实现里，没有统一台账，导致两个问题：
 * ① 「到底还有多少旧地址在兼容」只能靠翻代码；② 「某条能不能删」没有判据。
 * 本文件只做登记，不改变任何行为；实现仍是权威，台账与实现的一致性由
 * legacyUrlMap.spec.ts 守护（不一致即门禁失败）。
 *
 * ── 删除判据（同时满足才可移除某条规则）──────────────────────
 *  1. 外部依赖已确认不存在：运维确认没有第三方系统、交付文档、现场书签引用该旧地址；
 *  2. 保留期已满：自 introducedBy 记录的轮次起，至少跨 2 个对外发布版本；
 *  3. 移除顺序：先删本台账条目，再删对应实现，最后跑门禁（lint → type-check → test）。
 * 缺少 1 的确认时一律保留——旧地址失效只会表现为「点了链接回到 404」，
 * 现场很难第一时间归因到是兼容规则被删。
 * ─────────────────────────────────────────────────────────
 */

import type { LocationQuery, LocationQueryRaw, RouteLocationRaw } from 'vue-router'

export type LegacyLayer = 'route-redirect' | 'hub-alias' | 'guard'

export interface LegacyUrlRule {
  /** 旧地址：path 与必须同时命中的 query 条件（缺省表示只看 path；值 '*' 表示该键存在即可） */
  from: { path: string; query?: Record<string, string> }
  /**
   * 规范地址。
   *
   * - 字面量：直接写入；
   * - `'@xxx'`：取原 query 里 `xxx` 的值（用于「旧 tab 名转成 sub」这类搬值场景）；
   * - 其余未提及的原 query 键一律保留，避免迁移时丢掉筛选条件与会话键。
   */
  to: { path: string; query: Record<string, string> }
  /** 归一化实现所在层 */
  layer: LegacyLayer
  /** 引入该兼容的轮次标记（用于按删除判据评估保留期） */
  introducedBy: string
  /** 为什么要留这条兼容 */
  reason: string
  /** 仅 guard 层：归一化时必须丢弃的原参数（被迁移走的旧 sub 等） */
  dropQuery?: readonly string[]
  /** 仅 guard 层：to.query 的这些键若原 query 已有同名值，则保留原值不覆盖 */
  keepExisting?: readonly string[]
}

export const LEGACY_URL_RULES: readonly LegacyUrlRule[] = [
  // ── route-redirect：旧 path 整段下线 ─────────────────────────
  {
    from: { path: '/overview/realtime' },
    to: { path: '/overview', query: { tab: 'realtime' } },
    layer: 'route-redirect',
    introducedBy: '概览 Hub 化',
    reason: '原「实时数据」独立页并入概览 Hub 的页签',
  },
  {
    from: { path: '/devices/ops' },
    to: { path: '/devices', query: { tab: 'devices' } },
    layer: 'route-redirect',
    introducedBy: 'R8',
    reason: '原「设备运维」Hub 并入设备 Hub；其中的设备健康评分已下线',
  },
  {
    from: { path: '/devices/batch-import' },
    to: { path: '/devices', query: { tab: 'batch-import' } },
    layer: 'route-redirect',
    introducedBy: '批量接入收敛',
    reason: '批量导入从独立页降为设备 Hub 的页签',
  },
  {
    from: { path: '/devices/batch-command' },
    to: { path: '/acquisition/console', query: { tab: 'tester', sub: 'batch-command' } },
    layer: 'route-redirect',
    introducedBy: '批量命令并入点位读写',
    reason: '批量命令成为点位读写页的页内分段',
  },
  {
    from: { path: '/points/address-tools' },
    to: { path: '/points', query: { tab: 'points', tool: 'addr-calculator' } },
    layer: 'route-redirect',
    introducedBy: '地址换算降级为工具抽屉',
    reason: '原「地址换算」Hub 并入点位清单的工具抽屉',
  },
  {
    from: { path: '/acquisition/tester' },
    to: { path: '/acquisition/console', query: { tab: 'tester' } },
    layer: 'route-redirect',
    introducedBy: '点位读写并入协议调试台',
    reason: '原点位读写一级入口并入采集调试台；旧 ?tab=batch-command 由 tabAliasToSub 转分段',
  },
  {
    from: { path: '/acquisition/comm-tuning' },
    to: { path: '/system/config', query: { tab: 'runtime-config', sub: 'comm-params' } },
    layer: 'route-redirect',
    introducedBy: 'R6',
    reason: '原「采集调优」Hub 的通信参数并入运行参数分节',
  },
  {
    from: { path: '/data/quality' },
    to: { path: '/data', query: { tab: 'data-quality' } },
    layer: 'route-redirect',
    introducedBy: '数据质量并入数据流水',
    reason: '原「数据质量」Hub 并入数据流水 Hub 的质量与治理分组',
  },
  {
    from: { path: '/ops/perf' },
    to: { path: '/ops', query: { tab: 'bus-load' } },
    layer: 'route-redirect',
    introducedBy: '运维三 Hub 合并',
    reason: '原「性能监控」Hub 并入运维监控，按原落地页签重定向',
  },
  {
    from: { path: '/ops/comm' },
    to: { path: '/ops', query: { tab: 'connection-test' } },
    layer: 'route-redirect',
    introducedBy: '运维三 Hub 合并',
    reason: '原「链路诊断」Hub 并入运维监控，按原落地页签重定向',
  },
  {
    from: { path: '/ops/health' },
    to: { path: '/ops', query: { tab: 'gateway-diag' } },
    layer: 'route-redirect',
    introducedBy: '运维三 Hub 合并',
    reason: '原「健康巡检」Hub 并入运维监控，按原落地页签重定向',
  },
  {
    from: { path: '/ops/batch-monitor' },
    to: { path: '/overview', query: { tab: 'realtime', fav: '1' } },
    layer: 'route-redirect',
    introducedBy: 'W1',
    reason: '「收藏监控」独立页下线，与实时数据的收藏筛选同源',
  },
  {
    from: { path: '/system/logs' },
    to: { path: '/system', query: { tab: 'logs' } },
    layer: 'route-redirect',
    introducedBy: '系统两 Hub 合并',
    reason: '原「运行日志」Hub 并入系统 Hub 的日志分组',
  },

  // ── hub-alias：同 Hub 内旧 tab 名 → 宿主页签 + sub/tool ────────
  {
    from: { path: '/overview', query: { tab: 'realtime-monitor' } },
    to: { path: '/overview', query: { tab: 'realtime', sub: 'realtime-monitor' } },
    layer: 'hub-alias',
    introducedBy: '概览 Hub 化',
    reason: '实时数据独立页时期的 tab 名',
  },
  {
    from: { path: '/devices', query: { tab: 'health-score' } },
    to: { path: '/devices', query: { tab: 'devices', sub: 'health-score' } },
    layer: 'hub-alias',
    introducedBy: 'R8',
    reason: '设备健康评分页签已下线，旧深链仍落到设备清单',
  },
  {
    from: { path: '/devices', query: { tab: 'device-groups' } },
    to: { path: '/devices', query: { tab: 'devices', tool: 'device-groups' } },
    layer: 'hub-alias',
    introducedBy: 'R6',
    reason: '设备分组从页签降为设备清单的工具抽屉',
  },
  {
    from: { path: '/devices', query: { tab: 'discover-wizard' } },
    to: { path: '/devices', query: { tab: 'batch-import', sub: 'discover-wizard' } },
    layer: 'hub-alias',
    introducedBy: '批量接入收敛',
    reason: '设备发现并入批量接入页的页内分段',
  },
  {
    from: { path: '/points', query: { tab: 'point-trash' } },
    to: { path: '/points', query: { tab: 'points', sub: 'point-trash' } },
    layer: 'hub-alias',
    introducedBy: '回收站降级为分段',
    reason: '已删除点位从页签降为点位清单的页内分段',
  },
  {
    from: { path: '/points', query: { tab: 'point-tools' } },
    to: { path: '/points', query: { tab: 'points', tool: 'point-tools' } },
    layer: 'hub-alias',
    introducedBy: '点位工具降级为抽屉',
    reason: '旧「点位工具」容器曾把具体工具放在 ?sub=；HubShell 迁移时若旧链接已带 sub 会以 sub 为准',
  },
  {
    from: { path: '/points', query: { tab: 'point-clone' } },
    to: { path: '/points', query: { tab: 'points', tool: 'point-clone' } },
    layer: 'hub-alias',
    introducedBy: '点位工具降级为抽屉',
    reason: '点位克隆从页签降为批量面板的对应分段',
  },
  {
    from: { path: '/points', query: { tab: 'find-replace' } },
    to: { path: '/points', query: { tab: 'points', tool: 'find-replace' } },
    layer: 'hub-alias',
    introducedBy: '点位工具降级为抽屉',
    reason: '查找替换从页签降为批量面板的对应分段',
  },
  {
    from: { path: '/points', query: { tab: 'addr-calculator' } },
    to: { path: '/points', query: { tab: 'points', tool: 'addr-calculator' } },
    layer: 'hub-alias',
    introducedBy: '点位工具降级为抽屉',
    reason: '地址换算从页签降为点位清单的独立工具抽屉',
  },
  {
    from: { path: '/points', query: { tab: 'address-offset' } },
    to: { path: '/points', query: { tab: 'points', tool: 'address-offset' } },
    layer: 'hub-alias',
    introducedBy: '点位工具降级为抽屉',
    reason: '地址偏移从页签降为批量面板的对应分段',
  },
  {
    from: { path: '/acquisition/console', query: { tab: 'batch-command' } },
    to: { path: '/acquisition/console', query: { tab: 'tester', sub: 'batch-command' } },
    layer: 'hub-alias',
    introducedBy: '批量命令并入点位读写',
    reason: '批量命令从页签降为点位读写的页内分段',
  },
  {
    from: { path: '/acquisition/console', query: { tab: 'modbus-map' } },
    to: { path: '/acquisition/console', query: { tab: 'register-scan', sub: 'modbus-map' } },
    layer: 'hub-alias',
    introducedBy: 'R9',
    reason: '地址占用并入寄存器扫描页的页内分段',
  },
  {
    from: { path: '/acquisition/console', query: { tab: 'packet-capture' } },
    to: { path: '/acquisition/console', query: { tab: 'packet', sub: 'packet-capture' } },
    layer: 'hub-alias',
    introducedBy: '报文三段合并',
    reason: '报文捕获从页签降为报文调试页的页内分段',
  },
  {
    from: { path: '/acquisition/console', query: { tab: 'packet-editor' } },
    to: { path: '/acquisition/console', query: { tab: 'packet', sub: 'packet-editor' } },
    layer: 'hub-alias',
    introducedBy: '报文三段合并',
    reason: '报文编辑从页签降为报文调试页的页内分段',
  },
  {
    from: { path: '/acquisition/console', query: { tab: 'step-debug' } },
    to: { path: '/acquisition/console', query: { tab: 'packet', sub: 'step-debug' } },
    layer: 'hub-alias',
    introducedBy: '报文三段合并',
    reason: '单步调试从页签降为报文调试页的页内分段',
  },
  {
    from: { path: '/ops', query: { tab: 'stats-report' } },
    to: { path: '/ops', query: { tab: 'bus-load', sub: 'stats-report' } },
    layer: 'hub-alias',
    introducedBy: '运维三 Hub 合并',
    reason: '采集统计从页签降为运行观测页的页内分段',
  },
  {
    from: { path: '/ops', query: { tab: 'metrics-dashboard' } },
    to: { path: '/ops', query: { tab: 'bus-load', sub: 'metrics-dashboard' } },
    layer: 'hub-alias',
    introducedBy: '运维三 Hub 合并',
    reason: '运行指标从页签降为运行观测页的页内分段',
  },
  {
    from: { path: '/ops', query: { tab: 'disk-health' } },
    to: { path: '/ops', query: { tab: 'bus-load', sub: 'disk-health' } },
    layer: 'hub-alias',
    introducedBy: '运维三 Hub 合并',
    reason: '磁盘健康从页签降为运行观测页的页内分段',
  },
  {
    from: { path: '/ops', query: { tab: 'health-report' } },
    to: { path: '/ops', query: { tab: 'gateway-diag', sub: 'health-report' } },
    layer: 'hub-alias',
    introducedBy: '运维三 Hub 合并',
    reason: '健康报告从页签降为健康诊断页的页内分段',
  },
  {
    from: { path: '/ops', query: { tab: 'config-health' } },
    to: { path: '/ops', query: { tab: 'gateway-diag', sub: 'config-health' } },
    layer: 'hub-alias',
    introducedBy: '运维三 Hub 合并',
    reason: '配置体检从页签降为健康诊断页的页内分段',
  },
  {
    from: { path: '/system', query: { tab: 'watchdog' } },
    to: { path: '/system', query: { tab: 'scheduled-tasks', sub: 'watchdog' } },
    layer: 'hub-alias',
    introducedBy: '系统两 Hub 合并',
    reason: '看门狗从页签降为自动化页的页内分段',
  },
  {
    from: { path: '/system', query: { tab: 'audit-log' } },
    to: { path: '/system', query: { tab: 'logs', sub: 'audit-log' } },
    layer: 'hub-alias',
    introducedBy: '系统两 Hub 合并',
    reason: '配置审计从页签降为日志与审计页的页内分段',
  },
  {
    from: { path: '/system', query: { tab: 'certificates' } },
    to: { path: '/system', query: { tab: 'api-keys', sub: 'certificates' } },
    layer: 'hub-alias',
    introducedBy: '安全凭据页签合并',
    reason: '证书签发从页签降为安全凭据页的页内分段',
  },
  {
    from: { path: '/system', query: { tab: 'cellular-status' } },
    to: { path: '/system', query: { tab: 'peripherals', sub: 'cellular-status' } },
    layer: 'hub-alias',
    introducedBy: '平台外设合并',
    reason: '蜂窝网络状态从页签降为平台外设页的页内分段',
  },
  {
    from: { path: '/system', query: { tab: 'gpio-control' } },
    to: { path: '/system', query: { tab: 'peripherals', sub: 'gpio-control' } },
    layer: 'hub-alias',
    introducedBy: '平台外设合并',
    reason: 'GPIO 控制从页签降为平台外设页的页内分段',
  },
  {
    from: { path: '/system/config', query: { tab: 'fragment-import' } },
    to: { path: '/system/config', query: { tab: 'config-io', sub: 'fragment-import' } },
    layer: 'hub-alias',
    introducedBy: '导入导出合并',
    reason: '片段导入从页签降为导入导出页的页内分段',
  },
  {
    from: { path: '/uplink', query: { tab: 'passthrough-sessions' } },
    to: { path: '/uplink', query: { tab: 'north-status', sub: 'passthrough-sessions' } },
    layer: 'hub-alias',
    introducedBy: 'R6',
    reason: '上行透传会话并入上行状态页',
  },
  {
    from: { path: '/uplink', query: { tab: 'uplink-tester' } },
    to: { path: '/uplink', query: { tab: 'forward-config', tool: 'uplink-tester' } },
    layer: 'hub-alias',
    introducedBy: 'Step 8',
    reason: '上行测试从页签降为上行配置页的工具抽屉',
  },

  // ── guard：跨 Hub 迁移，HubShell 的 aliases 处理不了；由 router/index.ts 按本表驱动 ──
  {
    from: { path: '/ops', query: { tab: 'queue-triage' } },
    to: { path: '/uplink', query: { tab: 'north-status', tool: 'queue-triage' } },
    layer: 'guard',
    introducedBy: 'T3',
    reason: '队列排障从运维 Hub 并入上行状态的积压区域（跨 Hub）',
  },
  {
    from: { path: '/ops', query: { tab: 'bus-load', sub: 'data-buffering' } },
    to: { path: '/uplink', query: { tab: 'north-status' } },
    layer: 'guard',
    introducedBy: 'T3',
    reason: '断连续传从运行观测分段移入上行状态（跨 Hub）',
    // data-buffering 已整体迁走，旧 sub 不能带到新页
    dropQuery: ['sub'],
  },
  {
    from: { path: '/acquisition/console', query: { tab: 'slave-scan' } },
    to: { path: '/ops', query: { tab: 'connection-test', sub: '@tab' } },
    layer: 'guard',
    introducedBy: 'R9',
    reason: '从站扫描从采集调试并入运维 › 连通与探测（跨 Hub）',
    // 旧链接可能已带 sub（如 ?tab=slave-scan&sub=auto-detect）：以它为准，不覆盖
    keepExisting: ['sub'],
  },
  {
    from: { path: '/acquisition/console', query: { tab: 'auto-detect' } },
    to: { path: '/ops', query: { tab: 'connection-test', sub: '@tab' } },
    layer: 'guard',
    introducedBy: 'R9',
    reason: '参数探测从采集调试并入运维 › 连通与探测（跨 Hub）',
    keepExisting: ['sub'],
  },
  {
    from: { path: '/system/config', query: { section: '*' } },
    to: { path: '/system/config', query: { sub: '@section' } },
    layer: 'guard',
    introducedBy: '页内定位参数收敛',
    reason: '旧 ?section=（运行参数分节）归一化为 ?sub=，全站只保留一种页内定位参数',
    // 必须丢弃 section：否则归一化后的地址仍带 section，守卫会再次命中本规则而自我重定向
    dropQuery: ['section'],
    // 已有 sub 时以 sub 为准：旧参数只做兼容，不覆盖用户显式带的页内定位
    keepExisting: ['sub'],
  },
]

/** guard 层规则：路由守卫按本表做跨 Hub 归一化。 */
export const GUARD_LEGACY_RULES: readonly LegacyUrlRule[] = LEGACY_URL_RULES.filter(
  (rule) => rule.layer === 'guard',
)

/**
 * 按台账把旧地址归一化成规范地址；不命中任何规则时返回 null。
 *
 * 语义（与原守卫里的 4 个 if 块等价）：
 * 1. from.query 的每个条件都必须命中（值 '*' 只要求该键存在）；
 * 2. 未被 to.query 提及的原参数一律保留，避免丢掉筛选条件与会话键；
 * 3. dropQuery 里的键先丢弃（被迁移走的旧 sub）；
 * 4. to.query 的 '@xxx' 取原 query 的 xxx 值；keepExisting 的键在原 query 已有值时不覆盖。
 */
export function normalizeLegacyUrl(target: {
  path: string
  query: LocationQuery
  hash?: string
}): RouteLocationRaw | null {
  for (const rule of GUARD_LEGACY_RULES) {
    if (target.path !== rule.from.path) continue
    const conditions = rule.from.query ?? {}
    const matched = Object.entries(conditions).every(([key, expected]) => {
      const raw = target.query[key]
      const value = Array.isArray(raw) ? raw[0] : raw
      return expected === '*' ? value !== undefined && value !== null : value === expected
    })
    if (!matched) continue

    const query: LocationQueryRaw = { ...target.query }
    for (const key of rule.dropQuery ?? []) delete query[key]
    for (const [key, raw] of Object.entries(rule.to.query)) {
      if (rule.keepExisting?.includes(key) && query[key] !== undefined) continue
      if (raw.startsWith('@')) {
        const source = target.query[raw.slice(1)]
        if (source !== undefined) query[key] = source
      } else {
        query[key] = raw
      }
    }
    return { path: rule.to.path, query, hash: target.hash, replace: true }
  }
  return null
}

/** 按层统计，便于评估兼容债规模。 */
export function legacyRuleCounts(): Record<LegacyLayer, number> {
  const counts: Record<LegacyLayer, number> = { 'route-redirect': 0, 'hub-alias': 0, guard: 0 }
  for (const rule of LEGACY_URL_RULES) counts[rule.layer] += 1
  return counts
}
