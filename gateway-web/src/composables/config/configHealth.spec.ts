/**
 * 配置体检的展示适配层。
 *
 * 规则判定在后端，这里只做三件事：code → 中文类别/建议、field 路径 → 可读对象、
 * 超时越界的一键修复。用例重点锁住「现场看到的对象名对不对」和
 * 「唯一可自动落盘的动作是否只改该改的字段」，避免出现「点了修复却改错总线」。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const m = vi.hoisted(() => ({ validateConfigDraft: vi.fn(), postConfig: vi.fn() }))

vi.mock('@/api/uplink/config', () => ({
  validateConfigDraft: (...a: unknown[]) => m.validateConfigDraft(...a),
  postConfig: (...a: unknown[]) => m.postConfig(...a),
}))

import { loadConfigHealthIssues } from './configHealth'
import type { GatewayConfig } from '@/api/types'

function makeConfig(extra: Record<string, unknown> = {}): GatewayConfig {
  return {
    buses: [{ port_name: 'COM1', timeout_ms: 3000 }, { port_name: 'COM2', timeout_ms: 3000 }],
    devices: [{ id: 'd1', name: '电表 A' }, { id: 'd2', name: '' }],
    points: [{ id: 'p1', name: '电压' }, { id: 'p2', name: '' }],
    ...extra,
  } as unknown as GatewayConfig
}

function report(issues: Array<Record<string, unknown>>) {
  return { valid: issues.length === 0, errors: 0, warnings: 0, issues }
}

describe('configHealth — code 与 field 映射', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.validateConfigDraft.mockResolvedValue(report([]))
  })

  it('超时越界：给出中文类别/建议、定位到端口名，并标记可一键修复', async () => {
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'warning', code: 'bus_timeout', field: 'buses[1].timeout_ms', message: '总线超时 3000ms 超过 1000ms' },
    ]))

    const [issue] = await loadConfigHealthIssues(makeConfig(), new Set(['tpl']))

    expect(issue).toMatchObject({
      id: 'bus_timeout|buses[1].timeout_ms|总线超时 3000ms 超过 1000ms',
      level: 'warning',
      category: '参数越界',
      target: 'COM2',
      suggestion: '将超时调整为 1000ms 以内',
      autoFixable: true,
    })
    expect(issue!.fix).toBeTypeOf('function')
  })

  it('设备/点位问题用名称定位，名称为空时回退 ID', async () => {
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'error', code: 'device_dup_name', field: 'devices[0].name', message: '设备重名' },
      { level: 'error', code: 'device_dup_id', field: 'devices[1].id', message: 'ID 重复' },
      { level: 'error', code: 'point_addr_dup', field: 'points[p1].address', message: '地址重复' },
      { level: 'error', code: 'point_data_id_dup', field: 'points[p1].data_id', message: 'DI 重复' },
      { level: 'error', code: 'point_bus_missing', field: 'points[p2].bus', message: '总线不存在' },
      { level: 'warning', code: 'point_device_missing', field: 'points[gone].device', message: '设备不存在' },
    ]))

    const issues = await loadConfigHealthIssues(makeConfig(), new Set())

    expect(issues.map((i) => i.target)).toEqual(['电表 A', 'd2', '电压', '电压', 'p2', 'gone'])
    expect(issues.map((i) => i.category)).toEqual([
      '设备重名', '设备 ID 重复', '重复地址', '重复数据标识', '引用缺失', '引用缺失',
    ])
    expect(issues[3]!.suggestion).toContain('数据标识 DI')
    expect(issues[3]!.suggestion).toContain('不要修改设备通信地址')
  })

  it('完整性类问题优先用固定对象名（空配置也能读懂）', async () => {
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'error', code: 'cfg_no_bus', field: '', message: '没有总线' },
      { level: 'error', code: 'cfg_no_device', field: '', message: '没有设备' },
      { level: 'error', code: 'cfg_no_point', field: '', message: '没有点位' },
    ]))

    const issues = await loadConfigHealthIssues(makeConfig({ buses: [], devices: [], points: [] }), new Set())

    expect(issues.map((i) => i.target)).toEqual(['总线', '设备', '点位'])
    expect(issues.map((i) => i.category)).toEqual(['完整性', '完整性', '完整性'])
  })

  it('未知 code / 未知字段：给出通用文案，字段路径原样作为对象', async () => {
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'info', code: 'brand_new_rule', field: 'mqtt.broker', message: 'broker 非法' },
      { level: 'warning', field: '', message: '全局问题' },
    ]))

    const [a, b] = await loadConfigHealthIssues(makeConfig(), new Set())

    expect(a).toMatchObject({
      category: '字段不合法',
      suggestion: '按问题描述修正该字段后重新校验',
      target: 'mqtt.broker',
      autoFixable: false,
    })
    expect(a!.fix).toBeUndefined()
    expect(b).toMatchObject({ target: '全局', id: 'issue||全局问题' })
  })

  it('索引越界时回退到字段路径本身，不显示 undefined', async () => {
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'error', code: 'bus_port_dup', field: 'buses[9].port_name', message: '端口重复' },
    ]))

    const [issue] = await loadConfigHealthIssues(makeConfig(), new Set())
    expect(issue!.target).toBe('buses[9].port_name')
  })

  it('后端没有 issues 时返回空列表', async () => {
    m.validateConfigDraft.mockResolvedValue({ valid: true, issues: undefined })
    expect(await loadConfigHealthIssues(makeConfig(), new Set())).toEqual([])
  })
})

describe('configHealth — 模板集透传与一键修复', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.validateConfigDraft.mockResolvedValue(report([]))
    m.postConfig.mockResolvedValue({ status: 'ok' })
  })

  it('模板名集合转成数组透传给后端；空集合也显式传空数组（后端跳过模板检查）', async () => {
    const cfg = makeConfig()

    await loadConfigHealthIssues(cfg, new Set(['三相电表', '温湿度']))
    expect(m.validateConfigDraft).toHaveBeenLastCalledWith(cfg, ['三相电表', '温湿度'])

    await loadConfigHealthIssues(cfg, new Set())
    expect(m.validateConfigDraft).toHaveBeenLastCalledWith(cfg, [])
  })

  it('执行超时修复：只把该总线改到 1000ms，并用同一份配置回写', async () => {
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'warning', code: 'bus_timeout', field: 'buses[1].timeout_ms', message: '超时越界' },
    ]))
    const cfg = makeConfig()

    const [issue] = await loadConfigHealthIssues(cfg, new Set())
    await issue!.fix!()

    expect((cfg.buses![1] as unknown as { timeout_ms: number }).timeout_ms).toBe(1000)
    expect((cfg.buses![0] as unknown as { timeout_ms: number }).timeout_ms).toBe(3000)
    expect(m.postConfig).toHaveBeenCalledWith(cfg)
  })

  it('只有 bus_timeout 提供修复入口；字段索引无法解析时不提供', async () => {
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'error', code: 'device_dup_name', field: 'devices[0].name', message: '重名' },
      { level: 'warning', code: 'bus_timeout', field: 'buses[x].timeout_ms', message: '越界' },
      { level: 'warning', code: 'bus_timeout', field: 'telemetry.timeout', message: '越界' },
    ]))

    const issues = await loadConfigHealthIssues(makeConfig(), new Set())

    expect(issues[0]!.autoFixable).toBe(false)
    expect(issues[0]!.fix).toBeUndefined()
    expect(issues[1]!.autoFixable).toBe(false)
    expect(issues[2]!.autoFixable).toBe(false)
  })

  it('修复回写失败时异常向上抛，由调用方决定提示（不静默吞掉）', async () => {
    m.postConfig.mockRejectedValue(new Error('磁盘只读'))
    m.validateConfigDraft.mockResolvedValue(report([
      { level: 'warning', code: 'bus_timeout', field: 'buses[0].timeout_ms', message: '越界' },
    ]))

    const [issue] = await loadConfigHealthIssues(makeConfig(), new Set())
    await expect(issue!.fix!()).rejects.toThrow('磁盘只读')
  })
})
