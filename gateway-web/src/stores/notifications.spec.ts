import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { ElMessage, ElNotification } from 'element-plus'
import { useNotificationsStore } from './notifications'
import { registerGatewayContext } from '@/utils/storage/gatewayContext'
import {
  getErrorNotificationContext,
  setErrorNotificationContext,
} from '@/utils/error/errorHandler'

vi.mock('element-plus', () => ({
  ElMessage: vi.fn(),
  ElNotification: vi.fn(),
}))

describe('notifications store — 3 秒去重', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('首次 error 入队并弹 Notification', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const store = useNotificationsStore()

    store.error('设备离线')

    expect(store.items).toHaveLength(1)
    expect(ElNotification).toHaveBeenCalledTimes(1)
  })

  it('3 秒内相同 message 不重复弹，且队列不新增条目', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const store = useNotificationsStore()
    store.error('设备离线')
    expect(ElNotification).toHaveBeenCalledTimes(1)

    // 2 秒后同一条错误（典型场景：3s 轮询再次失败）
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + 2000)
    store.error('设备离线')

    expect(ElNotification).toHaveBeenCalledTimes(1) // 关键：不再弹第二次
    expect(store.items).toHaveLength(1)
  })

  it('持续重复的同一条错误（跨过 3 秒）也只保留一条、只弹一次', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const store = useNotificationsStore()
    store.error('网络错误: timeout')

    // 失联期间每 2 秒一次的轮询失败：滑动窗口让同一条记录不断续期
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + 2000)
    store.error('网络错误: timeout')
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + 4000)
    store.error('网络错误: timeout')
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + 6000)
    store.error('网络错误: timeout')

    expect(ElNotification).toHaveBeenCalledTimes(1) // 关键：断网期间不刷屏
    expect(store.items).toHaveLength(1)
    expect(store.items[0]!.timestamp).toBe(1_000_000 + 6000) // 时间戳跟随最近一次
  })

  it('错误停止 3 秒后再出现：新建条目并重新提醒', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const store = useNotificationsStore()
    store.error('设备离线')

    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + 3500)
    store.error('设备离线')

    expect(ElNotification).toHaveBeenCalledTimes(2)
    expect(store.items).toHaveLength(2)
  })

  it('同一时刻不同文案的错误：全部入队、弹窗被节流为一次', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const store = useNotificationsStore()
    store.error('请求失败(502): /api/devices')
    store.error('请求失败(502): /api/points')

    expect(store.items).toHaveLength(2) // 信息不丢：通知中心仍能看到两条
    expect(ElNotification).toHaveBeenCalledTimes(1) // 但只弹一次

    // 3 秒后另一条不同错误恢复弹窗
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000 + 3001)
    store.error('请求失败(502): /api/config')
    expect(ElNotification).toHaveBeenCalledTimes(2)
  })

  it('非 error/warning 走 toast 且同样去重', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const store = useNotificationsStore()
    store.success('保存成功')
    store.success('保存成功')

    expect(ElMessage).toHaveBeenCalledTimes(1)
    expect(store.items).toHaveLength(1)
  })

  it('silent: true 只入队、不弹窗（写操作失败由调用方提示）', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const store = useNotificationsStore()
    store.error('保存失败', { silent: true })

    expect(ElNotification).not.toHaveBeenCalled()
    expect(ElMessage).not.toHaveBeenCalled()
    // 通知中心仍可见，便于事后排查
    expect(store.items).toHaveLength(1)
    expect(store.items[0]!.message).toBe('保存失败')
  })

  it('成功/信息回执不计入异常未读，错误和警告仍计入', () => {
    const store = useNotificationsStore()
    store.success('保存成功', { silent: true })
    store.info('已复制', { silent: true })
    expect(store.unreadCount).toBe(0)

    store.warning('部分失败', { silent: true })
    store.error('请求失败', { silent: true })
    expect(store.unreadCount).toBe(2)

    store.markAllRead()
    expect(store.unreadCount).toBe(0)
  })

  it('容量满时优先淘汰最旧成功回执，不淘汰错误/警告', () => {
    const store = useNotificationsStore()
    store.error('需要保留的错误', { silent: true })
    for (let i = 0; i < 49; i++) store.success(`success-${i}`, { silent: true })
    expect(store.items).toHaveLength(50)

    store.success('new-success', { silent: true })
    expect(store.items).toHaveLength(50)
    expect(store.items.some((n) => n.message === '需要保留的错误')).toBe(true)
    // 错误虽更早，但容量策略先淘汰最旧回执 success-0，保留错误与其余回执。
    expect(store.items.some((n) => n.message === 'success-0')).toBe(false)
    expect(store.items.some((n) => n.message === 'success-48')).toBe(true)
    expect(store.items[0]!.message).toBe('new-success')
  })

  it('50 条全是异常时不为新的普通回执淘汰异常', () => {
    const store = useNotificationsStore()
    for (let i = 0; i < 50; i++) store.error(`error-${i}`, { silent: true })

    const rejected = store.success('不应挤掉异常', { silent: true })

    expect(store.items).toHaveLength(50)
    expect(store.items.some((n) => n.message === '不应挤掉异常')).toBe(false)
    expect(store.items.some((n) => n.message === 'error-49')).toBe(true)
    expect(rejected.message).toBe('不应挤掉异常')
  })

  it('同一 Error 的动作补记合并到原通知，保留 code/traceId/requestKey', () => {
    const store = useNotificationsStore()
    const error = new Error('设备忙')
    setErrorNotificationContext(error, {
      requestKey: 'POST:/api/points:1',
      code: 500,
      traceId: 'trace-1',
      message: '设备忙',
    })

    const http = store.error('设备忙', { silent: true, error })
    expect(getErrorNotificationContext(error)?.notificationId).toBe(http.id)

    store.error('设备忙', {
      silent: true,
      title: '删除点位失败：设备忙',
      error,
    })

    expect(store.items).toHaveLength(1)
    expect(store.items[0]).toMatchObject({
      id: http.id,
      title: '删除点位失败：设备忙',
      code: 500,
      traceId: 'trace-1',
      requestKey: 'POST:/api/points:1',
    })
  })

  it('同文案去重的普通补记不会用另一请求的元数据覆盖已有 code/traceId', () => {
    const store = useNotificationsStore()
    const first = store.error('设备忙', {
      silent: true,
      code: 5101,
      traceId: 'trace-first',
      requestKey: 'POST:/api/points:first',
    })
    const otherError = new Error('设备忙')
    setErrorNotificationContext(otherError, {
      code: 500,
      traceId: 'trace-other',
      requestKey: 'POST:/api/points:other',
    })

    store.error('设备忙', { silent: true, error: otherError })

    expect(store.items).toHaveLength(1)
    expect(store.items[0]).toMatchObject({
      id: first.id,
      code: 5101,
      traceId: 'trace-first',
      requestKey: 'POST:/api/points:first',
    })
  })

  it('记录完整来源地址（pathname + search + hash），供通知中心恢复现场', () => {
    window.history.pushState({}, '', '/points?tab=points&device=d1&highlight=p1#detail')
    const store = useNotificationsStore()

    store.error('读取失败', { silent: true })

    expect(store.items[0]!.from).toBe('/points?tab=points&device=d1&highlight=p1#detail')
  })

  it('刷新后恢复最近通知和未读状态，不弹 Toast，且 ID 序号继续增长', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    window.history.replaceState({}, '', '/points?device=d1')
    const first = useNotificationsStore()
    const original = first.error('刷新前错误', {
      silent: true,
      code: 502,
      traceId: 'trace-persisted',
      requestKey: 'GET:/api/devices:1',
    })
    first.markAllRead()
    expect(JSON.parse(localStorage.getItem('notifications.v1')!).items[0]).toMatchObject({
      id: original.id,
      traceId: 'trace-persisted',
      read: true,
    })

    setActivePinia(createPinia())
    const restored = useNotificationsStore()
    expect(restored.items[0]).toMatchObject({
      id: original.id,
      message: '刷新前错误',
      code: 502,
      traceId: 'trace-persisted',
      requestKey: 'GET:/api/devices:1',
      from: '/points?device=d1',
      read: true,
    })
    expect(ElNotification).not.toHaveBeenCalled()

    const next = restored.error('刷新后错误', { silent: true })
    expect(next.id).toBe(original.id + 1)
  })

  it('清空和删除最后一条会移除持久化记录，刷新后不再出现', () => {
    const store = useNotificationsStore()
    const one = store.error('待删除', { silent: true })
    store.remove(one.id)
    expect(localStorage.getItem('notifications.v1')).toBeNull()

    store.error('待清空', { silent: true })
    store.clear()
    expect(localStorage.getItem('notifications.v1')).toBeNull()
    setActivePinia(createPinia())
    expect(useNotificationsStore().items).toHaveLength(0)
  })

  it('localStorage 读写失败不影响通知入队和已读操作', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError')
    })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    const store = useNotificationsStore()
    expect(() => store.error('存储不可用也要留痕', { silent: true })).not.toThrow()
    expect(store.items).toHaveLength(1)
    expect(() => store.markAllRead()).not.toThrow()
    expect(() => store.clear()).not.toThrow()
    expect(store.items).toHaveLength(0)
  })

  it('恢复时按时间排序并截取最近 50 条，单条删除会回写剩余记录', () => {
    const now = Date.now()
    const items = Array.from({ length: 55 }, (_, index) => ({
      id: index + 1,
      type: 'warning',
      title: `t-${index}`,
      message: `m-${index}`,
      timestamp: now - (54 - index) * 1000,
      read: false,
    }))
    localStorage.setItem('notifications.v1', JSON.stringify({ version: 1, items }))
    setActivePinia(createPinia())
    const store = useNotificationsStore()
    expect(store.items).toHaveLength(50)
    expect(store.items[0]!.id).toBe(55)

    store.remove(55)
    const saved = JSON.parse(localStorage.getItem('notifications.v1')!).items
    expect(saved).toHaveLength(49)
    expect(saved.some((n: { id: number }) => n.id === 55)).toBe(false)
    const added = store.warning('新通知', { silent: true })
    expect(added.id).toBe(56)
  })

  it('不同网关命名空间隔离，syncGateway 合并启动早期记录且不串台', () => {
    let gatewayName: string | null = 'gateway-a'
    registerGatewayContext({ baseUrl: () => '', activeName: () => gatewayName })
    const a = useNotificationsStore()
    a.error('A 网关错误', { silent: true })

    gatewayName = 'gateway-b'
    setActivePinia(createPinia())
    const b = useNotificationsStore()
    expect(b.items).toHaveLength(0)
    b.error('B 网关启动早期错误', { silent: true })
    b.syncGateway()
    expect(b.items.map((n) => n.message)).toEqual(['B 网关启动早期错误'])
    expect(JSON.parse(localStorage.getItem('gw:gateway-b::notifications.v1')!).items)
      .toHaveLength(1)
    expect(JSON.parse(localStorage.getItem('gw:gateway-a::notifications.v1')!).items[0].message)
      .toBe('A 网关错误')

    gatewayName = null
    registerGatewayContext({ baseUrl: () => '', activeName: () => null })
  })

  it('syncGateway 遇到同 ID 的不同记录时重新编号，单条删除不会误删另一条', () => {
    const store = useNotificationsStore()
    const startup = store.error('启动早期错误', { silent: true })
    expect(startup.id).toBe(1)
    localStorage.setItem('notifications.v1', JSON.stringify({
      version: 1,
      items: [{
        id: 1,
        type: 'error',
        title: '历史错误',
        message: '网关历史错误',
        timestamp: Date.now() - 1000,
        read: true,
      }],
    }))

    store.syncGateway()
    expect(store.items).toHaveLength(2)
    expect(new Set(store.items.map((n) => n.id)).size).toBe(2)
    const renamed = store.items.find((n) => n.message === '启动早期错误')!
    expect(renamed.id).toBe(2)

    store.remove(1)
    expect(store.items.map((n) => n.message)).toEqual(['启动早期错误'])
    expect(JSON.parse(localStorage.getItem('notifications.v1')!).items).toHaveLength(1)

    expect(() => store.syncGateway()).not.toThrow()
    expect(store.items).toHaveLength(1)
  })

  it('损坏 JSON、非法条目和超过 7 天的记录被丢弃', async () => {
    const now = Date.now()
    localStorage.setItem('notifications.v1', '{broken')
    setActivePinia(createPinia())
    expect(useNotificationsStore().items).toHaveLength(0)

    const { NOTIFICATION_TTL_MS } = await import('./notificationPersistence')
    localStorage.setItem('notifications.v1', JSON.stringify({
      version: 1,
      items: [
        { id: 1, type: 'error', title: '过期', message: 'old', timestamp: now - NOTIFICATION_TTL_MS - 1, read: false },
        { id: 2, type: 'error', title: '非法', message: 42, timestamp: now, read: false },
        { id: 3, type: 'warning', title: '有效', message: 'keep', timestamp: now - 1000, read: false },
      ],
    }))
    setActivePinia(createPinia())
    const restored = useNotificationsStore()
    expect(restored.items.map((n) => n.id)).toEqual([3])
  })
})
