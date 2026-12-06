import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { ElMessage, ElNotification } from 'element-plus'
import { useNotificationsStore } from './notifications'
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
})
