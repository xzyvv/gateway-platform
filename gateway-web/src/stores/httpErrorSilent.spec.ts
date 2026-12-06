/**
 * 错误提示口径：写操作（非 GET）失败时全局静默，只写通知中心，由调用方给出
 * 带动作语境的提示；GET（轮询/加载）无人负责提示，仍由全局弹出。
 * 401 / 4021 / 429 属于跨页面全局状态，保持全局提示。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { ElMessage, ElNotification } from 'element-plus'

vi.mock('element-plus', () => {
  const message = Object.assign(vi.fn(), {
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  })
  return { ElMessage: message, ElNotification: vi.fn() }
})

import { instance, request } from '@/api/http'
import { useNotificationsStore } from './notifications'
import {
  getErrorNotificationContext,
  isUserNotified,
} from '@/utils/error/errorHandler'

const realAdapter = instance.defaults.adapter

function failWith(status: number, data: unknown, code = 'ERR_BAD_RESPONSE') {
  instance.defaults.adapter = async (config) => {
    const response = {
      status,
      statusText: 'ERR',
      headers: {},
      config,
      data,
    } as AxiosResponse
    throw new AxiosError('Request failed', code, config as InternalAxiosRequestConfig, undefined, response)
  }
}

function failNetwork(code = 'ERR_NETWORK') {
  instance.defaults.adapter = async (config) => {
    throw new AxiosError('Network Error', code, config as InternalAxiosRequestConfig)
  }
}

/** HTTP 200 + 信封里 code!==0：后端业务码拒绝的主路径 */
function bizFail(code: number, message: string) {
  instance.defaults.adapter = async (config) => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
    data: { code, message, data: null },
  })
}

/** 取 reject 出来的错误对象本身（要检查全局提示标记） */
async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('期望 reject，实际 resolve')
    },
    (e: unknown) => e,
  )
}

describe('写操作失败全局静默（isMutation）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  afterEach(() => {
    instance.defaults.adapter = realAdapter
  })

  it('GET 失败仍弹全局通知，并写入通知中心', async () => {
    failWith(500, { error: 'boom' })

    await expect(request({ url: '/api/probe', method: 'GET' })).rejects.toThrow()

    const store = useNotificationsStore()
    expect(store.items).toHaveLength(1)
    expect(store.items[0]!.message).toBe('请求失败(500): boom')
    expect(ElNotification).toHaveBeenCalledTimes(1)
  })

  it('POST 失败只留痕通知中心，不弹窗（由调用方给出动作语境提示）', async () => {
    failWith(500, { error: 'save failed' })

    await expect(request({ url: '/api/save', method: 'POST' })).rejects.toThrow()

    const store = useNotificationsStore()
    expect(store.items).toHaveLength(1)
    expect(store.items[0]!.message).toBe('请求失败(500): save failed')
    expect(ElNotification).not.toHaveBeenCalled()
  })

  it('DELETE 网络错误同样静默', async () => {
    failNetwork()

    await expect(request({ url: '/api/items/1', method: 'DELETE' })).rejects.toThrow()

    const store = useNotificationsStore()
    expect(store.items[0]!.message).toContain('网络错误')
    expect(ElNotification).not.toHaveBeenCalled()
  })

  it('GET 网络错误仍弹窗', async () => {
    failNetwork()

    await expect(request({ url: '/api/poll', method: 'GET' })).rejects.toThrow()

    expect(ElNotification).toHaveBeenCalledTimes(1)
  })

  it('429 限流对写操作仍全局提示并写入通知中心', async () => {
    failWith(429, { error: 'slow down' }, 'ERR_BAD_REQUEST')

    const err = await rejection(request({ url: '/api/save', method: 'POST' }))

    const store = useNotificationsStore()
    expect(store.items[0]).toMatchObject({
      type: 'warning', message: '请求过于频繁，请稍后重试', code: 429,
    })
    // 429 走 Store 的全局 Notification（不是绕过留痕的直接 Toast），并标记已提示。
    expect(ElNotification).toHaveBeenCalledTimes(1)
    expect(ElMessage.warning).not.toHaveBeenCalled()
    expect(isUserNotified(err)).toBe(true)
  })

  it('HTTP 错误把状态码、业务码、traceId、请求键和通知 ID 关联到同一 Error', async () => {
    instance.defaults.adapter = async (config) => {
      const response = {
        status: 409,
        statusText: 'Conflict',
        headers: { 'x-request-id': 'trace-http-1' },
        config,
        data: { code: 5101, message: '点位冲突' },
      } as AxiosResponse
      throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config as InternalAxiosRequestConfig, undefined, response)
    }

    const err = await rejection(request({ url: '/api/points', method: 'POST' }))
    const context = getErrorNotificationContext(err)
    const store = useNotificationsStore()

    expect(context).toMatchObject({
      code: 409,
      bizCode: 5101,
      traceId: 'trace-http-1',
      message: '点位冲突',
      globalPopup: false,
    })
    expect(context?.requestKey).toContain('POST:/api/points:')
    expect(context?.notificationId).toBe(store.items[0]!.id)
    expect(store.items[0]).toMatchObject({
      code: 409,
      traceId: 'trace-http-1',
      requestKey: context?.requestKey,
    })
  })

  it('保留 DI 冲突的结构化 details，但不复制整个响应或请求体', async () => {
    const details = {
      reason_code: 'point_data_id_dup',
      conflicts: [{ point_id: 'p3', data_id: '00010000', conflict_with: 'p1' }],
    }
    failWith(400, { code: 4002, message: 'DI 重复', details })

    const err = await rejection(request({
      url: '/api/devices/dev1/points',
      method: 'POST',
      data: { id: 'p3', data_id: '00010000', secret: '不应进入上下文' },
    }))

    expect(getErrorNotificationContext(err)?.details).toEqual(details)
    expect(JSON.stringify(getErrorNotificationContext(err))).not.toContain('不应进入上下文')
  })

  it('冻结的网络 Error 仍可通过 WeakMap 关联请求与通知，不抛二次异常', async () => {
    const frozen = new AxiosError('Network Error', 'ERR_NETWORK')
    instance.defaults.adapter = async (config) => {
      frozen.config = config as InternalAxiosRequestConfig
      Object.freeze(frozen)
      throw frozen
    }

    const err = await rejection(request({ url: '/api/devices', method: 'GET' }))
    const context = getErrorNotificationContext(err)

    expect(err).toBe(frozen)
    expect(context?.requestKey).toContain('GET:/api/devices:')
    expect(context?.globalPopup).toBe(true)
    expect(context?.notificationId).toBe(useNotificationsStore().items[0]!.id)
    expect(isUserNotified(err)).toBe(true)
  })

  // 业务码（HTTP 200 + code!==0）此前无视 isMutation 无条件弹窗，
  // 导致「保存点位」这类校验失败出现「后端原因」+「保存点位失败：原因」两条
  it('业务码拒绝对写操作同样只留痕不弹窗', async () => {
    bizFail(4001, '点位名称不能为空')

    const err = await rejection(request({ url: '/api/points', method: 'POST' }))

    const store = useNotificationsStore()
    expect(store.items[0]!.message).toBe('点位名称不能为空')
    expect(ElNotification).not.toHaveBeenCalled()
    // 未弹过 → 不标记，页面 catch 仍须给出带动作语境的提示
    expect(isUserNotified(err)).toBe(false)
  })

  it('业务码拒绝对 GET 仍弹窗，并标记错误避免页面重复弹', async () => {
    bizFail(4001, '点位名称不能为空')

    const err = await rejection(request({ url: '/api/points', method: 'GET' }))

    expect(ElNotification).toHaveBeenCalledTimes(1)
    expect(isUserNotified(err)).toBe(true)
  })

  // 授权类业务码是跨页面全局状态，不受写操作静音约束
  it('配额不足业务码对写操作仍全局提示', async () => {
    bizFail(4021, '当前档位支持最多 1500 点位数，当前已 2000')

    const err = await rejection(request({ url: '/api/points', method: 'POST' }))

    expect(ElNotification).toHaveBeenCalledTimes(1)
    expect(isUserNotified(err)).toBe(true)
  })
})
