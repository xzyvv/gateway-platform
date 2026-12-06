import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { elementMessage } = vi.hoisted(() => {
  const fn = vi.fn() as unknown as Record<string, unknown>
  fn.success = vi.fn()
  fn.error = vi.fn()
  fn.warning = vi.fn()
  fn.info = vi.fn()
  fn.closeAll = vi.fn()
  return { elementMessage: fn }
})

vi.mock('element-plus', () => ({
  ElMessage: elementMessage,
  ElNotification: vi.fn(),
}))

import { ElMessage, installFeedbackNotificationRecorder } from './feedbackMessage'
import { useNotificationsStore } from '@/stores/notifications'
import {
  markUserNotified,
  setErrorNotificationContext,
} from '@/utils/error/errorHandler'

describe('feedbackMessage 统一反馈门面', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    installFeedbackNotificationRecorder((type, message, title, error) => {
      useNotificationsStore().push(type, message, { silent: true, title, error })
    })
    vi.clearAllMocks()
  })

  it('error 保留底层 Toast 调用，并静默写入通知中心', () => {
    ElMessage.error('保存失败')
    expect(elementMessage.error).toHaveBeenCalledWith('保存失败')
    const store = useNotificationsStore()
    expect(store.items).toHaveLength(1)
    expect(store.items[0]).toMatchObject({
      type: 'error', title: '操作失败', message: '保存失败', read: false,
    })
    // silent=true：不能再由 Store 弹第二条 Notification。
    expect(store.items[0]?.id).toBeTruthy()
  })

  it('success/warning/info 与可调用形式都留痕，参数对象不被改写', () => {
    ElMessage.success('已保存')
    ElMessage.warning({ message: '请注意', duration: 0 })
    ElMessage.info('提示')
    ElMessage('默认消息')
    expect(useNotificationsStore().items.map((item) => item.type)).toEqual([
      'info', 'info', 'warning', 'success',
    ])
    expect(elementMessage.warning).toHaveBeenCalledWith({ message: '请注意', duration: 0 })
  })

  it('未注入记录器时仍显示 Toast，不影响未安装应用入口的纯 API 测试', () => {
    installFeedbackNotificationRecorder(null)
    ElMessage.error('仅 Toast')
    expect(elementMessage.error).toHaveBeenCalledWith('仅 Toast')
    expect(useNotificationsStore().items).toHaveLength(0)
  })

  it('与 HTTP 层相同错误文案去重，不新增重复通知', () => {
    const store = useNotificationsStore()
    store.error('请求失败(500): 内部错误', { code: 500 })
    ElMessage.error('请求失败(500): 内部错误')
    expect(store.items).toHaveLength(1)
  })

  it('GET 已全局提示时 errorAction 不重复 Toast，但合并动作标题与请求元数据', () => {
    const store = useNotificationsStore()
    const error = new Error('请求失败(500): 内部错误')
    setErrorNotificationContext(error, { code: 500, traceId: 'trace-get', requestKey: 'GET:/history:1' })
    const http = store.error('请求失败(500): 内部错误', { silent: false, error })
    markUserNotified(error)

    ElMessage.errorAction(error, '对照区间查询失败')

    expect(elementMessage.error).not.toHaveBeenCalled()
    expect(store.items).toHaveLength(1)
    expect(store.items[0]).toMatchObject({
      id: http.id,
      title: '对照区间查询失败：请求失败(500): 内部错误',
      code: 500,
      traceId: 'trace-get',
      requestKey: 'GET:/history:1',
    })
  })

  it('写操作未全局提示时 errorAction 保留唯一动作 Toast，并更新原通知', () => {
    const store = useNotificationsStore()
    const error = new Error('设备忙')
    setErrorNotificationContext(error, { code: 409, traceId: 'trace-write', requestKey: 'POST:/points:1' })
    store.error('设备忙', { silent: true, error })

    ElMessage.errorAction(error, '删除点位失败', '编辑内容已保留')

    expect(elementMessage.error).toHaveBeenCalledWith(
      '删除点位失败：设备忙；编辑内容已保留',
    )
    expect(store.items).toHaveLength(1)
    expect(store.items[0]!.title).toContain('删除点位失败')
    expect(store.items[0]!.message).toBe('设备忙')
    expect(store.items[0]!.code).toBe(409)
  })

  it('本地非 HTTP 错误仍显示动作 Toast，不受全局抑制影响', () => {
    ElMessage.errorAction(new Error('JSON 格式错误'), '导入失败')
    expect(elementMessage.error).toHaveBeenCalledWith('导入失败：JSON 格式错误')
    expect(useNotificationsStore().items).toHaveLength(1)
  })

  it('VNode/函数等无法提取文本的消息不伪造“页面消息”，原 Toast 不变', () => {
    const vnode = { type: 'div', children: '复杂内容' }
    ElMessage.error({ message: vnode as never })
    ElMessage.success({ message: (() => 'render') as never })

    expect(elementMessage.error).toHaveBeenCalledOnce()
    expect(elementMessage.success).toHaveBeenCalledOnce()
    expect(useNotificationsStore().items).toHaveLength(0)
  })
})
