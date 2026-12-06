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

describe('feedbackMessage 统一反馈门面', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    installFeedbackNotificationRecorder((type, message) => {
      useNotificationsStore().push(type, message, { silent: true })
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
})
