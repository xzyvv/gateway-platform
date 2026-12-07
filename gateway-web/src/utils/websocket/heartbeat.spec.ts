import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { HeartbeatController } from './heartbeat'

/** 最小 socket 桩：只关心 readyState / send / close */
function makeSocket(readyState: number) {
  return {
    readyState,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }
}

function harness(socket: WebSocket | null = null) {
  const onPing = vi.fn()
  const onTimeout = vi.fn()
  const ctrl = new HeartbeatController({
    getSocket: () => socket,
    getPath: () => '/api/realtime',
    onPing,
    onTimeout,
  })
  return { ctrl, onPing, onTimeout }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('HeartbeatController', () => {
  it('连接 OPEN 后按 30s 周期发 ping', () => {
    const { ctrl, onPing } = harness()
    ctrl.start()

    vi.advanceTimersByTime(30000)
    expect(onPing).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60000)
    expect(onPing).toHaveBeenCalledTimes(3)
  })

  it('stop 后不再发 ping，也不触发僵死判定', () => {
    const { ctrl, onPing, onTimeout } = harness()
    ctrl.start()
    ctrl.stop()

    vi.advanceTimersByTime(300000)
    expect(onPing).not.toHaveBeenCalled()
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it('sendPing：连接未就绪时跳过，OPEN 时发出 ping 帧', () => {
    const closed = makeSocket(WebSocket.CLOSED)
    const h1 = harness(closed)
    h1.ctrl.sendPing()
    expect(closed.send).not.toHaveBeenCalled()

    const open = makeSocket(WebSocket.OPEN)
    const h2 = harness(open)
    h2.ctrl.sendPing()
    expect(open.send).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(open.send.mock.calls[0]![0] as string) as { type: string }
    expect(payload.type).toBe('ping')
  })

  it('连续 2 次未收到 pong 才判定僵死并关闭连接（单次抖动不误断）', () => {
    const socket = makeSocket(WebSocket.OPEN)
    const { ctrl, onTimeout } = harness(socket)
    ctrl.start()

    // 第一次 90s 窗口到期：只记 1 次 miss，不触发
    vi.advanceTimersByTime(90000)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(socket.close).not.toHaveBeenCalled()

    // 第二次窗口到期：达到 missLimit=2，判定僵死并主动关闭
    vi.advanceTimersByTime(90000)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(socket.close).toHaveBeenCalledTimes(1)
  })

  it('notePong 清零 miss 计数：期间收到 pong 不会累计成僵死', () => {
    const socket = makeSocket(WebSocket.OPEN)
    const { ctrl, onTimeout } = harness(socket)
    ctrl.start()

    vi.advanceTimersByTime(90000) // miss=1
    ctrl.notePong()
    vi.advanceTimersByTime(90000) // 距上次 pong 仅 90s，miss 重新从 1 开始
    expect(onTimeout).not.toHaveBeenCalled()

    vi.advanceTimersByTime(90000) // 连续第二次
    expect(onTimeout).toHaveBeenCalledTimes(1)
  })
})
