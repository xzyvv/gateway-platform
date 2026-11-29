/**
 * LTTB 降采样契约。
 *
 * 这是所有趋势图（历史/实时/性能）共用的前置处理，一旦改坏不会报错，
 * 只会表现为「图变平 / 峰值消失 / 空白」。用例锁住四件事：
 * - 不到阈值不动数据（返回原引用，避免无谓拷贝）；
 * - 输出点数精确等于目标，首尾点必须保留；
 * - 尖峰与顺序不能丢（这正是 LTTB 区别于均匀抽样的地方）；
 * - 退化输入（<3 点、目标 <3、空数组）原样返回，不能越界或产生 undefined。
 */
import { describe, it, expect } from 'vitest'
import { downsampleIfNeeded } from './downsample'

interface Point {
  timestamp: number
  value: number
}

function series(count: number, fn: (i: number) => number = (i) => i): Point[] {
  return Array.from({ length: count }, (_, i) => ({ timestamp: i * 1000, value: fn(i) }))
}

describe('downsampleIfNeeded — 触发条件', () => {
  it('数据量不超过阈值时原样返回同一数组引用', () => {
    const data = series(3)
    expect(downsampleIfNeeded(data, 3, 2)).toBe(data)
    expect(downsampleIfNeeded(data, 10, 2)).toBe(data)
  })

  it('目标点数不小于数据量时原样返回（无需抽样）', () => {
    const data = series(10)
    expect(downsampleIfNeeded(data, 5, 10)).toBe(data)
    expect(downsampleIfNeeded(data, 5, 99)).toBe(data)
  })

  it('空数组原样返回', () => {
    const data: Point[] = []
    expect(downsampleIfNeeded(data, 0, 10)).toBe(data)
  })
})

describe('downsampleIfNeeded — 输出形态', () => {
  it('100 点降到 10 点：长度精确、首尾保留、时间戳单调递增', () => {
    const data = series(100)
    const out = downsampleIfNeeded(data, 50, 10)

    expect(out).toHaveLength(10)
    expect(out[0]).toBe(data[0])
    expect(out[out.length - 1]).toBe(data[99])
    for (let i = 1; i < out.length; i++) {
      expect(out[i]!.timestamp).toBeGreaterThan(out[i - 1]!.timestamp)
    }
    // 所有输出点必须来自原始数组（引用相等，不新造对象）
    const originals = new Set(data)
    for (const p of out) expect(originals.has(p)).toBe(true)
  })

  it('目标 3 点：保留首、末与一个内部代表点', () => {
    const data = series(100)
    const out = downsampleIfNeeded(data, 10, 3)

    expect(out).toHaveLength(3)
    expect(out[0]).toBe(data[0])
    expect(out[2]).toBe(data[99])
    expect(data).toContain(out[1])
  })

  it('保留额外业务字段（泛型不丢字段，仍返回原对象引用）', () => {
    const data = series(50).map((p, i) => ({ ...p, uid: `p${i}`, quality: i % 2 ? 'Good' : 'Bad' }))
    const out = downsampleIfNeeded(data, 10, 5)

    expect(out).toHaveLength(5)
    expect(out[0]!.uid).toBe('p0')
    expect(out.every((p) => typeof p.quality === 'string')).toBe(true)
  })

  it('1 万点降到 500 点仍保持首尾与单调', () => {
    const data = series(10_000)
    const out = downsampleIfNeeded(data, 1000, 500)

    expect(out).toHaveLength(500)
    expect(out[0]!.timestamp).toBe(0)
    expect(out[499]!.timestamp).toBe(9_999_000)
    for (let i = 1; i < out.length; i++) {
      expect(out[i]!.timestamp).toBeGreaterThan(out[i - 1]!.timestamp)
    }
  })
})

describe('downsampleIfNeeded — 视觉特征与退化输入', () => {
  it('尖峰不会被抹平（LTTB 与均匀抽样的核心区别）', () => {
    const data = series(200, (i) => (i === 100 ? 10_000 : 1))
    const out = downsampleIfNeeded(data, 50, 20)

    expect(Math.max(...out.map((p) => p.value))).toBe(10_000)
    expect(out.some((p) => p.timestamp === 100_000)).toBe(true)
  })

  it('谷值同样保留', () => {
    const data = series(200, (i) => (i === 120 ? -5000 : 1))
    const out = downsampleIfNeeded(data, 50, 20)

    expect(Math.min(...out.map((p) => p.value))).toBe(-5000)
  })

  it('少于 3 个点时直接返回，不产生 undefined（历史越界 bug 的回归）', () => {
    const one = series(1)
    const two = series(2)

    expect(downsampleIfNeeded(one, 0, 3)).toBe(one)
    expect(downsampleIfNeeded(two, 1, 3)).toBe(two)
  })

  it('目标点数 < 3 时不做 LTTB（算法要求至少首尾+1 内部点）', () => {
    const data = series(100)

    expect(downsampleIfNeeded(data, 10, 2)).toBe(data)
    expect(downsampleIfNeeded(data, 10, 1)).toBe(data)
    expect(downsampleIfNeeded(data, 10, 0)).toBe(data)
    expect(downsampleIfNeeded(data, 10, -1)).toBe(data)
  })

  it('数据量恰好等于阈值 + 1 时才开始抽样', () => {
    const data = series(51)
    const out = downsampleIfNeeded(data, 50, 10)

    expect(out).toHaveLength(10)
    expect(out).not.toBe(data)
  })
})
