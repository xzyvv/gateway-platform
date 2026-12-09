/**
 * 「需要关注」信号派生的判定契约。
 *
 * B1 之后健康类判定全部来自后端 `/api/health/report` 的 problems / status，
 * 前端这里只负责严重度映射（critical→error，warning/info→warning）、
 * 处理入口路由与配置体检条目。阈值本身不在这里，避免前端再算一套。
 */
import { describe, it, expect } from 'vitest'
import { ref, computed } from 'vue'
import { buildHealthSignals, useHealthSignals } from './useHealthSignals'
import type { HealthProblem, HealthReport } from '@/api/system/status'

function report(patch: Partial<HealthReport> = {}): HealthReport {
  return {
    generated_at_ms: 1,
    status: 'ok',
    components: { process: 'ok', mqtt: 'ok', queue: 'ok', storage: 'ok' },
    summary: {
      total_devices: 10,
      collecting_devices: 10,
      online_devices: 10,
      bus_count: 2,
      queue_len: 0,
      total_reads: 100,
      success_rate: 100,
      disk_level: 'ok',
      disk_free_pct: 72.5,
      disk_thresholds: { warn: 25, critical: 15, blocking: 10 },
    },
    buses: [],
    problems: [],
    ...patch,
  }
}

function problem(level: HealthProblem['level'], code: string, bus?: string): HealthProblem {
  return { level, code, message: `${code} 描述`, hint: `${code} 处置提示`, ...(bus ? { bus } : {}) }
}

function build(patch: Partial<Parameters<typeof buildHealthSignals>[0]> = {}) {
  return buildHealthSignals({ report: report(), ...patch })
}

function ids(list: ReturnType<typeof build>): string[] {
  return list.map((s) => s.id)
}

describe('buildHealthSignals（基于健康聚合报告）', () => {
  it('全绿时不产出任何异常', () => {
    expect(build()).toEqual([])
  })

  it('网关健康检查未通过时产出 error 条目并指向权威的健康报告', () => {
    const list = build({ gatewayOnline: false })
    const s = list.find((x) => x.id === 'gateway-offline')!
    expect(s.severity).toBe('error')
    // 组件状态明细只在健康报告分段绘制：入口必须直接落到那里
    expect(s.to).toEqual({ path: '/ops', query: { tab: 'gateway-diag', sub: 'health-report' } })
  })

  it('报告里的 critical problem 映射为 error，并按问题码给出处理入口', () => {
    const list = build({
      report: report({ status: 'critical', problems: [problem('critical', 'MQTT_DISCONNECTED')] }),
    })
    const s = list[0]!
    expect(s.severity).toBe('error')
    expect(s.title).toContain('MQTT_DISCONNECTED 描述')
    expect(s.detail).toContain('MQTT_DISCONNECTED 处置提示')
    expect(s.to).toEqual({ path: '/uplink', query: { tab: 'north-status' } })
  })

  it('队列 / 总线问题指向各自的处置页', () => {
    const list = build({
      report: report({ status: 'critical', problems: [problem('critical', 'QUEUE_BACKPRESSURE')] }),
    })
    // 队列问题的处置动作在上行侧；problems 不带对象标识，不能落到需要会话的采集诊断
    expect(list[0]!.to).toEqual({ path: '/uplink', query: { tab: 'north-status' } })

    const bus = build({
      report: report({ status: 'degraded', problems: [problem('warning', 'BUS_ALL_OFFLINE')] }),
    })
    expect(bus[0]!.to).toEqual({ path: '/devices', query: { tab: 'devices' } })
  })

  it('总线问题带 bus 时直接落到该总线的设备清单，省掉现场再挑一次总线', () => {
    const list = build({
      report: report({
        status: 'critical',
        problems: [problem('critical', 'BUS_ALL_OFFLINE', 'modbus_tcp_1')],
      }),
    })
    // fbus 是页面筛选键；不得占用会话键 bus（见 frontend-url-params.md）
    expect(list[0]!.to).toEqual({ path: '/devices', query: { tab: 'devices', fbus: 'modbus_tcp_1' } })
  })

  it('bus 为空串或空白时退回全部设备，不把设备清单筛成空列表', () => {
    for (const bus of ['', '   ']) {
      const list = build({
        report: report({ status: 'critical', problems: [problem('critical', 'BUS_PARTIAL_OFFLINE', bus)] }),
      })
      expect(list[0]!.to).toEqual({ path: '/devices', query: { tab: 'devices' } })
    }
  })

  it('非总线问题即使带上 bus 也不追加筛选键', () => {
    const list = build({
      report: report({ status: 'critical', problems: [problem('critical', 'MQTT_DISCONNECTED', 'modbus_tcp_1')] }),
    })
    expect(list[0]!.to).toEqual({ path: '/uplink', query: { tab: 'north-status' } })
  })

  it('死信与数据淘汰有明确处置入口，不再退化为健康报告', () => {
    const dead = build({
      report: report({ status: 'degraded', problems: [problem('warning', 'DEAD_LETTER_PENDING')] }),
    })
    expect(dead[0]!.to).toEqual({ path: '/system', query: { tab: 'overview' } })

    const evicted = build({
      report: report({ status: 'critical', problems: [problem('critical', 'QUEUE_DATA_EVICTED')] }),
    })
    expect(evicted[0]!.to).toEqual({ path: '/uplink', query: { tab: 'north-status' } })
  })

  it('信号携带后端三档分级与问题码，供「当前异常」与「健康报告」同口径渲染', () => {
    const list = build({
      report: report({ status: 'degraded', problems: [problem('info', 'INFO_HINT')] }),
    })
    expect(list[0]!.level).toBe('info')
    expect(list[0]!.code).toBe('INFO_HINT')
    // 两档严重度只用于计数与排序：info 归 warning
    expect(list[0]!.severity).toBe('warning')
  })

  it('未登记的问题码退化为「查看健康报告」，不吞掉后端新增问题', () => {
    const list = build({
      report: report({ status: 'degraded', problems: [problem('warning', 'NEW_CODE')] }),
    })
    expect(list[0]!.to).toEqual({ path: '/ops', query: { tab: 'gateway-diag', sub: 'health-report' } })
  })

  it('info 级问题按提醒展示，不静默丢弃', () => {
    const list = build({
      report: report({ status: 'ok', problems: [problem('info', 'INFO_HINT')] }),
    })
    expect(list).toHaveLength(1)
    expect(list[0]!.severity).toBe('warning')
    // 未登记处置入口的问题码统一落到健康报告
    expect(list[0]!.to).toEqual({ path: '/ops', query: { tab: 'gateway-diag', sub: 'health-report' } })
  })

  it('同一问题码重复出现时 id 唯一（多条总线不互相覆盖）', () => {
    const list = build({
      report: report({
        status: 'critical',
        problems: [problem('critical', 'BUS_ALL_OFFLINE'), problem('critical', 'BUS_ALL_OFFLINE')],
      }),
    })
    expect(new Set(ids(list)).size).toBe(list.length)
  })

  it('状态非 ok 但没有可处置问题时，补一条状态条目，避免总览显示「一切正常」', () => {
    const degraded = build({ report: report({ status: 'degraded' }) })
    const s = degraded.find((x) => x.id === 'health-status')!
    expect(s.severity).toBe('warning')
    expect(s.title).toContain('降级')

    const critical = build({ report: report({ status: 'critical' }) })
    expect(critical.find((x) => x.id === 'health-status')!.severity).toBe('error')

    // ok 时不补状态条目
    expect(build({ report: report({ status: 'ok' }) }).some((x) => x.id === 'health-status')).toBe(false)
  })

  it('已有 problems 时不再叠加状态条目（问题清单本身已解释状态）', () => {
    const list = build({
      report: report({ status: 'degraded', problems: [problem('warning', 'BUS_PARTIAL_OFFLINE')] }),
    })
    expect(list.some((x) => x.id === 'health-status')).toBe(false)
  })

  it('报告尚未加载时不产出健康条目', () => {
    expect(build({ report: null })).toEqual([])
  })

  it('配置体检的 error / warning 并入异常面板，info 不占位', () => {
    const issue = (id: string, level: 'error' | 'warning' | 'info') => ({
      id, level, category: '模板不存在', target: '设备A',
      description: '模板「x」不存在', suggestion: '改成已有模板', autoFixable: false,
    })
    const list = build({ configIssues: [issue('tpl_missing_a', 'error'), issue('tip', 'info')] })
    const s = list.find((x) => x.id === 'cfg-tpl_missing_a')!
    expect(s.severity).toBe('error')
    expect(s.title).toContain('模板不存在')
    expect(s.detail).toContain('改成已有模板')
    // info 属于改进建议，不该出现在「需要关注」里
    expect(list.some((x) => x.id.startsWith('cfg-') && x.id !== 'cfg-tpl_missing_a')).toBe(false)
    expect(s.to).toEqual({ path: '/ops', query: { tab: 'gateway-diag', sub: 'config-health' } })
  })

  it('配置问题超过 3 条时只列前 3 条并给汇总入口', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      id: `i${i}`, level: 'warning' as const, category: '重复地址', target: `d${i}`,
      description: '地址重复', suggestion: '改地址', autoFixable: false,
    }))
    const list = build({ configIssues: many })
    const cfgIds = ids(list).filter((id) => id.startsWith('cfg-'))
    expect(cfgIds).toEqual(['cfg-i0', 'cfg-i1', 'cfg-i2', 'cfg-more'])
    expect(list.find((x) => x.id === 'cfg-more')!.title).toContain('另有 2 项')
  })

  it('error 排在 warning 之前，同级保持后端 problems 顺序', () => {
    const list = build({
      report: report({
        status: 'critical',
        problems: [problem('warning', 'BUS_PARTIAL_OFFLINE'), problem('critical', 'MQTT_DISCONNECTED')],
      }),
    })
    expect(list.map((s) => s.severity)).toEqual(['error', 'warning'])
  })
})

describe('useHealthSignals', () => {
  it('源数据变化后派生结果随之更新', async () => {
    const r = ref<HealthReport | null>(report())
    const online = ref(true)
    const signals = useHealthSignals(r, online)

    expect(signals.value).toEqual([])

    r.value = report({ status: 'degraded', problems: [problem('warning', 'BUS_PARTIAL_OFFLINE')] })
    await Promise.resolve()
    expect(signals.value).toHaveLength(1)

    r.value = null
    online.value = false
    await Promise.resolve()
    expect(signals.value.map((s) => s.id)).toEqual(['gateway-offline'])
  })

  it('也接受 getter 作为数据源', () => {
    const r = ref<HealthReport | null>(
      report({ status: 'critical', problems: [problem('critical', 'QUEUE_BACKPRESSURE')] }),
    )
    const signals = useHealthSignals(() => r.value, () => true, () => [])
    expect(signals.value.find((s) => s.id.startsWith('problem-QUEUE'))).toBeTruthy()
  })

  it('接受 computed 作为数据源', () => {
    const r = ref<HealthReport | null>(report({ status: 'degraded' }))
    const signals = useHealthSignals(computed(() => r.value), computed(() => true))
    expect(signals.value.find((s) => s.id === 'health-status')).toBeTruthy()
  })
})
