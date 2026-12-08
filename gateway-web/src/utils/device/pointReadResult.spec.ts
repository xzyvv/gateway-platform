/**
 * 「读一次」统一呈现的契约。
 *
 * 锁住三件事：
 * 1. 成功必须同时给出数值 / 质量 / 读取时间，缺质量时不编造；
 * 2. 失败必须保留后端原因原文，并按后端真实失败变体给出**指向下一步**的建议；
 * 3. 判定不出失败类型时不臆造原因，只给「查看采集诊断」这一个既有入口。
 */
import { describe, it, expect } from 'vitest'
import {
  pointReadFailureText,
  pointReadSuccessText,
  readAdvice,
  toPointReadView,
} from './pointReadResult'

describe('toPointReadView — 成功', () => {
  it('给出数值、质量文案与读取时间', () => {
    const view = toPointReadView({ status: 'ok', value: 230.5, quality: 'Good' })
    expect(view.ok).toBe(true)
    expect(view.valueText).toBe('230.5')
    expect(view.qualityCode).toBe('Good')
    expect(view.qualityText).toBe('良好')
    expect(view.qualityTagType).toBe('success')
    expect(view.readAt).toMatch(/^\d{2}:\d{2}:\d{2}$/)
    expect(view.reason).toBe('')
    expect(view.advice).toBe('')
  })

  it('数值为 0 仍是成功（不能把 0 当成没读到）', () => {
    const view = toPointReadView({ status: 'ok', value: 0 })
    expect(view.ok).toBe(true)
    expect(view.valueText).toBe('0')
  })

  it('后端没给质量时不编造质量文案', () => {
    const view = toPointReadView({ status: 'ok', value: 1 })
    expect(view.qualityCode).toBe('')
    expect(view.qualityText).toBe('')
    expect(pointReadSuccessText('p1', view)).toBe(
      `点位 p1 当前值: 1（读取于 ${view.readAt}）`,
    )
  })

  it('outcome 已带权威 ok 时沿用，不再按 status 二次判定', () => {
    expect(toPointReadView({ ok: true, value: 25.5 }).ok).toBe(true)
    // status 缺失但 outcome 判定失败：仍是失败
    expect(toPointReadView({ ok: false, error: 'timeout' }).ok).toBe(false)
  })
})

describe('toPointReadView — 失败', () => {
  it('status=error 即使带值也判失败，并保留后端原因原文', () => {
    const view = toPointReadView({ status: 'error', value: 12, error: 'no reply from device', quality: 'Bad' })
    expect(view.ok).toBe(false)
    expect(view.valueText).toBe('—')
    expect(view.reason).toBe('no reply from device')
    expect(view.qualityText).toBe('坏值')
    expect(view.advice).toContain('从站无响应')
  })

  it('status=ok 但没有值：按失败处理并给出状态词', () => {
    const view = toPointReadView({ status: 'ok' })
    expect(view.ok).toBe(false)
    expect(view.reason).toContain('status=ok')
    expect(view.advice).toContain('采集诊断')
  })

  it('传输失败（无 status）只有原因文本时仍给建议', () => {
    const view = toPointReadView({ error: 'collector read timeout after 3s' })
    expect(view.ok).toBe(false)
    expect(view.reason).toBe('collector read timeout after 3s')
    expect(view.advice).toContain('超时')
  })
})

describe('readAdvice — 建议映射', () => {
  const cases: Array<[string, string]> = [
    ['no reply from device', '从站无响应'],
    ['collector read timeout after 1s', '超时'],
    ['bus busy: enqueue timeout after 2s', '总线排队超时'],
    ['bus closed', '总线已关闭'],
    ['checksum error', '校验失败'],
    ['invalid frame: bad length', '解码异常'],
    ['invalid BCD: 0x1f', '解码异常'],
    ['modbus exception 0x01: 非法功能码', '功能码'],
    ['modbus exception 0x02: 非法数据地址', '寄存器地址'],
    ['modbus exception 0x03: 非法数据值', '数据值'],
    ['modbus exception 0x06: 从站忙', '异常码'],
    ['device rejected the request: S7 error class 0x81', '设备明确拒绝'],
    ['invalid config: address out of range', '点位配置非法'],
    ['unsupported: read coil', '不支持'],
    ['io error: permission denied', 'IO 错误'],
    ['point p1 not found', '点位不存在'],
    ['collector for bus bus1 not found', '采集器'],
  ]

  it.each(cases)('%s → 指向下一步的建议', (reason, expected) => {
    expect(readAdvice(reason).advice).toContain(expected)
  })

  it('总线排队超时必须先于通用超时命中（顺序敏感）', () => {
    // 两个子串都含 timeout：若顺序写反，排队超时会误导成「调超时参数」
    expect(readAdvice('bus busy: enqueue timeout after 2s').advice).toContain('总线排队超时')
  })

  it('总线无采集器必须先于通用 not found 命中（否则会被误判成点位被删）', () => {
    expect(readAdvice('collector for bus bus1 not found').advice).toContain('采集器')
  })

  it('建议只指向既有入口，不手写路径', () => {
    expect(readAdvice('no reply from device').adviceLink?.to).toEqual({
      name: 'DeviceHub',
      query: { tab: 'quick-setup' },
    })
    expect(readAdvice('point p1 not found').adviceLink?.to).toEqual({
      name: 'PointHub',
      query: { tab: 'points' },
    })
  })

  it('未知失败类型：不臆造原因，只给「查看采集诊断」兜底', () => {
    const unknown = readAdvice('something nobody has seen before')
    expect(unknown.advice).toContain('无法判定失败类型')
    expect(unknown.adviceLink?.to).toEqual({ name: 'OpsHub', query: { tab: 'task-diagnosis' } })
  })

  it('原因为空时同样走兜底，不返回空建议', () => {
    expect(readAdvice('').advice).toContain('无法判定失败类型')
  })
})

describe('文案拼装', () => {
  it('成功文案含点位、数值、质量与读取时间', () => {
    const view = toPointReadView({ status: 'ok', value: 230.5, quality: 'good' })
    const text = pointReadSuccessText('电表_A_40001', view)
    expect(text).toContain('点位 电表_A_40001 当前值: 230.5')
    expect(text).toContain('质量：良好')
    expect(text).toContain(`读取于 ${view.readAt}`)
  })

  it('失败文案含后端原因原文与处置建议', () => {
    const view = toPointReadView({ status: 'error', error: 'no reply from device' })
    const text = pointReadFailureText('p1', view)
    expect(text).toContain('点位 p1 读取失败')
    expect(text).toContain('no reply from device')
    expect(text).toContain('从站无响应')
  })

  it('无点位标签时只给「读取失败：原因。建议」', () => {
    const view = toPointReadView({ error: 'bus closed' })
    expect(pointReadFailureText('', view)).toBe('读取失败：bus closed。' + view.advice)
  })
})
