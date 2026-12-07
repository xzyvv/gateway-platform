import { describe, expect, it } from 'vitest'
import { planVerification, WIZARD_VERIFY_BATCH_SIZE, WIZARD_VERIFY_SAMPLE_LIMIT } from './verifyPlan'

describe('planVerification', () => {
  it('未超过上限时保留全部点位，并按默认每批 5 个拆分', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `p${i + 1}`)
    const plan = planVerification(ids)

    expect(plan.totalCount).toBe(12)
    expect(plan.selectedIds).toEqual(ids)
    expect(plan.omittedCount).toBe(0)
    expect(plan.sampled).toBe(false)
    expect(plan.batches).toEqual([
      ['p1', 'p2', 'p3', 'p4', 'p5'],
      ['p6', 'p7', 'p8', 'p9', 'p10'],
      ['p11', 'p12'],
    ])
  })

  it('超过 20 个时等距抽样到 20 个，固定包含首尾且不重复', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `p${i}`)
    const plan = planVerification(ids)

    expect(WIZARD_VERIFY_SAMPLE_LIMIT).toBe(20)
    expect(plan.sampled).toBe(true)
    expect(plan.selectedIds).toHaveLength(20)
    expect(new Set(plan.selectedIds).size).toBe(20)
    expect(plan.selectedIds[0]).toBe('p0')
    expect(plan.selectedIds.at(-1)).toBe('p99')
    expect(plan.omittedCount).toBe(80)
    expect(plan.batches).toHaveLength(4)
    expect(plan.batches.every((batch) => batch.length <= WIZARD_VERIFY_BATCH_SIZE)).toBe(true)
  })

  it('抽样结果稳定：相同输入重复生成完全一致的计划', () => {
    const ids = Array.from({ length: 41 }, (_, i) => `p${i}`)
    expect(planVerification(ids)).toEqual(planVerification(ids))
  })

  it('支持小上限/小批次以便测试与特殊设备，并过滤空 id', () => {
    const plan = planVerification(['a', '', 'b', 'c', 'd'], 3, 2)
    expect(plan.selectedIds).toHaveLength(3)
    expect(plan.selectedIds).not.toContain('')
    expect(plan.batches).toHaveLength(2)
    expect(plan.batches[0]).toHaveLength(2)
  })
})
