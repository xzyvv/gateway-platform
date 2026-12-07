import { describe, it, expect, vi, beforeEach } from 'vitest'

const created = vi.hoisted(() => [] as Array<{
  path: string
  connect: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}>)
const streams = vi.hoisted(() => ({ added: [] as string[], removed: [] as string[] }))

vi.mock('./connection', () => ({
  GatewayWebSocket: class {
    path: string
    connect = vi.fn(async () => {})
    close = vi.fn()
    constructor(path: string) {
      this.path = path
      created.push(this as unknown as (typeof created)[number])
    }
  },
}))

vi.mock('./publisher', () => ({
  addActiveStream: (p: string) => streams.added.push(p),
  removeActiveStream: (p: string) => streams.removed.push(p),
}))

import {
  acquireSharedWebSocket,
  forceReconnectAll,
  __resetSharedWebSocketPoolForTests,
  __sharedWebSocketCountForTests,
} from './pool'

beforeEach(() => {
  __resetSharedWebSocketPoolForTests()
  created.length = 0
  streams.added.length = 0
  streams.removed.length = 0
})

describe('acquireSharedWebSocket — 引用计数共享连接', () => {
  it('同一 path 复用同一条连接，只握手一次', () => {
    const a = acquireSharedWebSocket('/api/realtime')
    const b = acquireSharedWebSocket('/api/realtime')

    expect(created).toHaveLength(1)
    expect(a.ws).toBe(b.ws)
    expect(created[0]!.connect).toHaveBeenCalledTimes(1)
    expect(__sharedWebSocketCountForTests()).toBe(1)
  })

  it('不同 path 各自建连，互不影响', () => {
    acquireSharedWebSocket('/api/realtime')
    acquireSharedWebSocket('/api/diagnostics/logs')

    expect(created).toHaveLength(2)
    expect(__sharedWebSocketCountForTests()).toBe(2)
  })

  it('引用归零才关闭连接并移出池；仍有订阅者时保持连接', () => {
    const a = acquireSharedWebSocket('/api/realtime')
    const b = acquireSharedWebSocket('/api/realtime')

    a.release()
    expect(created[0]!.close).not.toHaveBeenCalled()
    expect(__sharedWebSocketCountForTests()).toBe(1)

    b.release()
    expect(created[0]!.close).toHaveBeenCalledTimes(1)
    expect(streams.removed).toEqual(['/api/realtime'])
    expect(__sharedWebSocketCountForTests()).toBe(0)
  })

  it('release 幂等：重复释放不会把引用多减一次而误关别人的连接', () => {
    const a = acquireSharedWebSocket('/api/realtime')
    const b = acquireSharedWebSocket('/api/realtime')

    a.release()
    a.release()
    a.release()

    expect(created[0]!.close).not.toHaveBeenCalled()
    expect(__sharedWebSocketCountForTests()).toBe(1)

    b.release()
    expect(created[0]!.close).toHaveBeenCalledTimes(1)
  })

  it('归零后再 acquire 会新建连接（不复用已关闭的实例）', () => {
    const a = acquireSharedWebSocket('/api/realtime')
    a.release()
    const b = acquireSharedWebSocket('/api/realtime')

    expect(created).toHaveLength(2)
    expect(b.ws).not.toBe(a.ws)
    expect(created[1]!.connect).toHaveBeenCalledTimes(1)
  })

  it('首个使用者登记活跃流，供顶栏徽章区分「无实时功能」与「假断开」', () => {
    const h = acquireSharedWebSocket('/api/realtime')
    expect(streams.added).toEqual(['/api/realtime'])
    h.release()
    expect(streams.removed).toEqual(['/api/realtime'])
  })
})

describe('forceReconnectAll', () => {
  it('对池中每条连接触发一次 connect 并返回条数', () => {
    acquireSharedWebSocket('/api/realtime')
    acquireSharedWebSocket('/api/diagnostics/logs')

    expect(forceReconnectAll()).toBe(2)
    expect(created[0]!.connect).toHaveBeenCalledTimes(2)
    expect(created[1]!.connect).toHaveBeenCalledTimes(2)
  })

  it('池为空时返回 0，不抛错', () => {
    expect(forceReconnectAll()).toBe(0)
  })
})
