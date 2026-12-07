import { defineStore } from 'pinia'
import { h, ref, computed } from 'vue'
import { ElMessage, ElNotification } from 'element-plus'
import {
  getErrorNotificationContext,
  setErrorNotificationContext,
} from '@/utils/error/errorHandler'
import {
  loadNotifications,
  removeStoredNotifications,
  saveNotifications,
} from './notificationPersistence'

export type NotificationType = 'success' | 'error' | 'warning' | 'info'

export interface AppNotification {
  id: number
  type: NotificationType
  title: string
  message: string
  code?: number
  /** 后端 trace ID（响应头 x-request-id）：通知中心可复制，研发凭此查网关日志 */
  traceId?: string
  /** 前端请求关联键：无 traceId 的网络错误也能与页面动作记录对齐 */
  requestKey?: string
  timestamp: number
  read: boolean
  /** 发生该通知时的页面路径（含 query），供通知中心一键跳回现场 */
  from?: string
}

/**
 * 集中通知 Store
 *
 * 统一管理全局通知，替代各页面直接调用 ElMessage。
 * - 通知队列（最近 50 条，供通知中心展示）
 * - 自动弹出（Toast / Notification）
 * - 错误去重（同文案滑动窗口 3s 抑制）+ 弹窗节流（错误/警告最多 3s 一次）
 * - 错误码透传（来自后端 ApiError.code）
 */
export const useNotificationsStore = defineStore('notifications', () => {
  const items = ref<AppNotification[]>(loadNotifications())
  const MAX_ITEMS = 50
  const DEDUP_WINDOW_MS = 3000
  /** 同类弹窗的最小间隔：错误/警告最多 3s 弹一次 */
  const POPUP_MIN_INTERVAL_MS = 3000

  let seq = items.value.reduce((max, item) => Math.max(max, item.id), 0)
  /** 各类型最近一次真正弹窗的时刻，用于全局节流 */
  const lastPopupAt: Record<NotificationType, number> = {
    success: 0, error: 0, warning: 0, info: 0,
  }

  const unreadCount = computed(
    () => items.value.filter((n) => !n.read && (n.type === 'error' || n.type === 'warning')).length,
  )

  function isAlert(item: AppNotification): boolean {
    return item.type === 'error' || item.type === 'warning'
  }

  function evictForIncoming(type: NotificationType): boolean {
    if (items.value.length < MAX_ITEMS) return true
    // 成功/信息是即时操作回执，容量紧张时先淘汰最旧回执；错误/警告用于事后
    // 排障，不能被连续成功提示挤出。若 50 条全是异常，新回执不再入队。
    const incomingIsAlert = type === 'error' || type === 'warning'
    const candidates = incomingIsAlert
      ? items.value
      : items.value.filter((item) => !isAlert(item))
    const victim = candidates[candidates.length - 1]
    if (!victim) return false
    items.value = items.value.filter((item) => item.id !== victim.id)
    return true
  }

  function linkError(item: AppNotification, error: unknown): void {
    if (!error || (typeof error !== 'object' && typeof error !== 'function')) return
    setErrorNotificationContext(error, { notificationId: item.id })
  }

  function push(
    type: NotificationType,
    message: string,
    opts: {
      title?: string
      code?: number
      silent?: boolean
      traceId?: string
      error?: unknown
      requestKey?: string
    } = {},
  ): AppNotification {
    const now = Date.now()
    // 记录当前页面路径：通知中心可一键跳回"出错现场"（写操作失败排障最常用）。
    // 路由为 history 模式，pathname+search 即完整地址；不 import router，
    // 避免 store → router → views → store 的循环依赖。
    const from =
      typeof window !== 'undefined'
        ? window.location.pathname + window.location.search + window.location.hash
        : undefined
    const context = getErrorNotificationContext(opts.error)
    const linkedId = context?.notificationId
    const recent = (linkedId ? items.value.find((n) => n.id === linkedId) : undefined)
      ?? items.value.find(
        (n) => n.type === type && n.message === message && now - n.timestamp < DEDUP_WINDOW_MS,
      )
    if (recent) {
      // 滑动窗口去重：持续重复的同一条错误（典型场景是网关失联时每 3s 一次的
      // 轮询失败）只刷新这条记录的时间戳并置顶，不新建条目、也不再弹窗。
      //
      // 旧实现从「首次出现时刻」起算固定窗口，同一条错误每满 3 秒就会再弹一次，
      // 断网期间屏幕上会持续堆叠相同的提示。失联这种"持续状态"已经由
      // ConnectivityBanner + 顶栏健康徽章常驻展示，不需要靠重复弹窗提醒；
      // 去重改为滑动窗口后，错误停止 3 秒以上再出现才会重新提醒。
      recent.timestamp = now
      // 同文案的二次上报可能携带更具体的上下文（例如全局异常补充的组件信息、
      // HTTP 层补充的 traceId）。只在明确提供时合并，不用默认标题覆盖原标题。
      if (opts.title) recent.title = opts.title
      // 显式 opts 仍可更新旧调用方；从 Error 补元数据时只填空缺，避免同文案
      // 的另一次请求覆盖首条记录的业务码、traceId 或 requestKey。
      if (opts.code !== undefined) recent.code = opts.code
      else if (recent.code === undefined && context?.code !== undefined) recent.code = context.code
      if (opts.traceId) recent.traceId = opts.traceId
      else if (!recent.traceId && context?.traceId) recent.traceId = context.traceId
      if (!recent.requestKey) {
        const requestKey = opts.requestKey ?? context?.requestKey
        if (requestKey) recent.requestKey = requestKey
      }
      linkError(recent, opts.error)
      const idx = items.value.indexOf(recent)
      if (idx > 0) {
        items.value.splice(idx, 1)
        items.value.unshift(recent)
      }
      persist()
      return recent
    }

    const item: AppNotification = {
      id: ++seq,
      type,
      title: opts.title ?? defaultTitle(type),
      message,
      code: opts.code ?? context?.code,
      traceId: opts.traceId ?? context?.traceId,
      requestKey: opts.requestKey ?? context?.requestKey,
      timestamp: now,
      read: false,
      from,
    }
    if (!evictForIncoming(type)) {
      // 异常已占满 50 条：保留排障证据，不丢弃旧异常来容纳普通回执。
      return item
    }
    items.value.unshift(item)
    if (items.value.length > MAX_ITEMS) items.value.pop()
    linkError(item, opts.error)
    persist()

    if (!opts.silent) popup(item, now)
    return item
  }

  /**
   * 弹窗节流。
   *
   * 除「同文案去重」外还需要全局节流：网关失联时多个接口会在同一秒内以不同
   * 文案失败（`请求失败(502): /api/devices`、`请求失败(502): /api/points` …），
   * 文案不同就绕过了去重，照样能刷屏。这里限制错误/警告最多每 3 秒弹一次，
   * 被压掉的条目仍完整写入通知中心，不丢信息。
   */
  function popup(item: AppNotification, now: number) {
    const isAlert = item.type === 'error' || item.type === 'warning'
    if (isAlert && now - lastPopupAt[item.type] < POPUP_MIN_INTERVAL_MS) return
    lastPopupAt[item.type] = now

    if (isAlert) {
      // 带 traceId 时把 ID 直接显示在弹窗里：用户截图/复制即可报障，
      // 不必先打开通知中心（错误可定位闭环的关键一步）。
      const message = item.traceId
        ? h('div', [
            h('div', item.message),
            h(
              'div',
              {
                style:
                  'margin-top:4px;font-size:12px;opacity:.75;font-family:Consolas,monospace;word-break:break-all',
              },
              `traceId: ${item.traceId}`,
            ),
          ])
        : item.message
      ElNotification({
        type: item.type,
        title: item.title,
        message,
        duration: item.type === 'error' ? 5000 : 3000,
      })
    } else {
      toast(item.type, item.message)
    }
  }

  function toast(type: NotificationType, message: string) {
    ElMessage({ type, message, showClose: true })
  }

  function defaultTitle(type: NotificationType): string {
    switch (type) {
      case 'success': return '操作成功'
      case 'error': return '操作失败'
      case 'warning': return '注意'
      case 'info': return '提示'
    }
  }

  type PushOpts = {
    code?: number
    silent?: boolean
    traceId?: string
    title?: string
    error?: unknown
    requestKey?: string
  }

  function success(message: string, opts?: PushOpts) {
    return push('success', message, opts)
  }
  function error(message: string, opts?: PushOpts) {
    return push('error', message, opts)
  }
  function warning(message: string, opts?: PushOpts) {
    return push('warning', message, opts)
  }
  function info(message: string, opts?: PushOpts) {
    return push('info', message, opts)
  }

  function persist(): void {
    saveNotifications(items.value)
  }

  /**
   * 桌面端网关配置恢复后切换命名空间。
   * 启动早期（配置加载完成前）的内存记录属于当前这次启动，合并一次；
   * 只同步当前网关，不在运行中反复合并其他网关的数据。
   */
  function syncGateway(): void {
    const startupItems = items.value
    const restored = loadNotifications()
    const merged = [...restored]
    const seen = new Map(
      restored.map((n) => [`${n.id}:${n.timestamp}:${n.message}`, n]),
    )
    const usedIds = new Set(restored.map((n) => n.id))
    let nextSeq = restored.reduce((max, item) => Math.max(max, item.id), seq)

    for (const item of startupItems) {
      const key = `${item.id}:${item.timestamp}:${item.message}`
      const duplicate = seen.get(key)
      if (duplicate) {
        // 同一条启动记录可能已通过旧无前缀键迁移到当前网关；保留任一已读状态。
        duplicate.read = duplicate.read || item.read
        continue
      }
      let mergedItem = item
      if (usedIds.has(item.id)) {
        // 网关历史记录与本次启动记录可能都从 id=1 开始；重号会导致删除误删，
        // 因此给保留下来的启动记录重新分配当前命名空间内的唯一 ID。
        nextSeq += 1
        mergedItem = { ...item, id: nextSeq }
      } else {
        nextSeq = Math.max(nextSeq, item.id)
      }
      usedIds.add(mergedItem.id)
      seen.set(key, mergedItem)
      merged.push(mergedItem)
    }
    seq = nextSeq
    merged.sort((a, b) => b.timestamp - a.timestamp || b.id - a.id)
    items.value = merged.slice(0, MAX_ITEMS)
    persist()
  }

  function markAllRead() {
    let changed = false
    items.value.forEach((n) => {
      if (!n.read) {
        n.read = true
        changed = true
      }
    })
    if (changed) persist()
  }
  function clear() {
    items.value = []
    removeStoredNotifications()
  }
  function remove(id: number) {
    const next = items.value.filter((n) => n.id !== id)
    if (next.length === items.value.length) return
    items.value = next
    if (items.value.length) persist()
    else removeStoredNotifications()
  }

  return {
    items,
    unreadCount,
    push,
    success,
    error,
    warning,
    info,
    markAllRead,
    clear,
    remove,
    syncGateway,
  }
})
