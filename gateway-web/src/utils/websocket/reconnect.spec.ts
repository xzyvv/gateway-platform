import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ReconnectController } from './reconnect'

function harness() {
  const onConnect = vi.fn()
  const onReconnect = vi.fn()
  const ctrl = new ReconnectController({ onConnect, onReconnect })
  return { ctrl, onConnect, onReconnect }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('ReconnectController', () => {
  it('schedule 递增重连次数并通知 UI，退避到期后触发一次连接', () => {
    const { ctrl, onConnect, onReconnect } = harness()

    ctrl.schedule()
    expect(ctrl.attempts).toBe(1)
    expect(onReconnect).toHaveBeenCalledWith(1)
    expect(onConnect).not.toHaveBeenCalled()

    // 退避带 jitter，上界为 baseDelay*1.3 = 3900ms
    vi.advanceTimersByTime(4000)
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('已有挂起定时器时不重复排（避免退避链叠加成连接风暴）', () => {
    const { ctrl, onConnect, onReconnect } = harness()

    ctrl.schedule()
    ctrl.schedule()
    ctrl.schedule()
    expect(ctrl.attempts).toBe(1)
    expect(onReconnect).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(4000)
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('clearTimer 取消挂起重连（手动 close / 新连接握手前必须清）', () => {
    const { ctrl, onConnect } = harness()

    ctrl.schedule()
    ctrl.clearTimer()
    vi.advanceTimersByTime(60000)
    expect(onConnect).not.toHaveBeenCalled()
    // 取消后可以重新排定（第 2 次退避上界为 6000*1.3 = 7800ms）
    ctrl.schedule()
    vi.advanceTimersByTime(8000)
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('resetAttempts 归零计数：离线恢复后不带着长退避重连', () => {
    const { ctrl } = harness()
    ctrl.schedule()
    ctrl.schedule()
    expect(ctrl.attempts).toBeGreaterThanOrEqual(1)

    ctrl.clearTimer()
    ctrl.resetAttempts()
    expect(ctrl.attempts).toBe(0)
  })
})
