import { describe, it, expect } from 'vitest'
import { computeReconnectDelay } from './backoff'

describe('computeReconnectDelay', () => {
  it('指数退避：attempt 递增时延迟翻倍（固定 rng 抵消 jitter）', () => {
    const mid = () => 0.5 // jitter = 0.7 + 0.5*0.6 = 1.0
    expect(computeReconnectDelay(1, 3000, 30000, mid)).toBe(3000)
    expect(computeReconnectDelay(2, 3000, 30000, mid)).toBe(6000)
    expect(computeReconnectDelay(3, 3000, 30000, mid)).toBe(12000)
  })

  it('jitter 落在 ±30%：多实例同时断线不会同步重连打爆服务端', () => {
    expect(computeReconnectDelay(1, 3000, 30000, () => 0)).toBe(2100)
    expect(computeReconnectDelay(1, 3000, 30000, () => 0.999)).toBe(3898)
  })

  it('不超过 maxDelay（退避不会无限增长）', () => {
    expect(computeReconnectDelay(20, 3000, 30000, () => 1)).toBe(30000)
  })

  it('attempt<=0 / 小数按 1 与向下取整处理（防御性）', () => {
    const mid = () => 0.5
    expect(computeReconnectDelay(0, 3000, 30000, mid)).toBe(3000)
    expect(computeReconnectDelay(-5, 3000, 30000, mid)).toBe(3000)
    expect(computeReconnectDelay(2.9, 3000, 30000, mid)).toBe(6000)
  })
})
