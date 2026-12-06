/**
 * 全局轻提示门面：Element Plus Toast + 通知中心留痕。
 *
 * 业务代码保持 `ElMessage.success/error(...)` 的调用形式，但 import 本模块的
 * `ElMessage`。错误/警告会写入统一通知中心，成功/提示也保留操作回执；
 * 通知 Store 负责去重和弹窗节流，底层仍调用 Element Plus，兼容既有返回句柄。
 *
 * 注意：
 * - 不要在 `stores/notifications.ts` 内改用本门面，否则会形成递归；
 * - 纯 API 单测或 Pinia 尚未安装时直接回退到底层 ElMessage，不影响原有测试；
 * - 需要持久化错误码/traceId 的 HTTP 事件继续走 `api/http/uiEvents`，不要从这里绕。
 */
import { getActivePinia } from 'pinia'
import { ElMessage as ElementMessage, type MessageHandler, type MessageParams } from 'element-plus'
import type { NotificationType } from '@/stores/notifications'

type MessageFn = (options?: MessageParams) => MessageHandler

function textOf(message: unknown): string {
  if (typeof message === 'string') return message
  if (message == null) return ''
  if (typeof message === 'number' || typeof message === 'boolean') return String(message)
  // VNode / 复杂对象不强行序列化：通知中心保留可识别的占位文本，底层 Toast
  // 仍按原始参数渲染，避免改变现有交互。
  if (typeof message === 'object' && 'message' in message) {
    return textOf((message as { message?: unknown }).message)
  }
  return '页面消息'
}

/**
 * 通知记录器由应用入口注入。
 *
 * 不直接静态 import `stores/notifications`：该 Store 会引入 ElNotification
 * 和通知中心组件依赖，而反馈门面被登录等首屏模块使用，静态引用会扩大首屏包。
 * 未注入时仍保留原 Toast；应用启动后所有业务提示都会留痕。
 */
let recordNotification: ((type: NotificationType, message: string, title?: string) => void) | null = null

export function installFeedbackNotificationRecorder(
  recorder: ((type: NotificationType, message: string, title?: string) => void) | null,
): void {
  recordNotification = recorder
}

/**
 * 供路由等不宜静态依赖通知 Store 的基础模块记录页面异常。
 * 未安装应用入口时为空操作，不改变原降级行为。
 */
export function recordSystemNotification(type: NotificationType, message: string, title?: string): void {
  try {
    recordNotification?.(type, message, title)
  } catch {
    // 留痕失败不影响导航/错误兜底。
  }
}

function record(type: NotificationType, params: MessageParams): void {
  if (!recordNotification || !getActivePinia()) return
  try {
    const options = typeof params === 'string' ? { message: params } : (params ?? {})
    const message = textOf(typeof options === 'object' && options && 'message' in options
      ? options.message
      : '')
    if (!message) return
    // 底层 ElMessage 仍负责原有 Toast；这里只静默写入通知中心，避免同一条
    // 页面动作错误同时出现 Notification 与 Toast。Store 的去重/上限/来源记录
    // 仍生效，且 HTTP 层已留痕的同文案会复用原记录而不是新增重复项。
    recordNotification(type, message, undefined)
  } catch {
    // 通知留痕失败不能阻断业务操作或底层提示；Store 自身不依赖本模块。
  }
}

function show(type: NotificationType, params: MessageParams, isStatic = true): MessageHandler {
  record(type, params)
  // 真实 ElMessage 既可调用也有静态方法；部分单测只 mock 了 error/success
  // 等静态成员，因此优先走对应静态方法，保持原有调用形式与返回句柄。
  const staticFn = ElementMessage[type]
  if (isStatic && typeof staticFn === 'function') {
    return staticFn(params)
  }
  return (ElementMessage as unknown as MessageFn)(params)
}

export const ElMessage = Object.assign(
  (params?: MessageParams) => {
    const options = typeof params === 'string' ? { message: params } : (params ?? {})
    const type = (typeof options === 'object' && 'type' in options ? options.type : 'info') as NotificationType
    return show(type, params, false)
  },
  {
    success: (params: MessageParams) => show('success', params),
    error: (params: MessageParams) => show('error', params),
    warning: (params: MessageParams) => show('warning', params),
    info: (params: MessageParams) => show('info', params),
    closeAll: () => ElementMessage.closeAll(),
  },
)

export default ElMessage
