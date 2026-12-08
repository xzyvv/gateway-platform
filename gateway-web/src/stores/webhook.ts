/**
 * Webhook 配置与本机通知重试队列（跨页面共享）。
 *
 * 为什么是 store 而不是 composable：
 * - 配置与重试队列要被「系统设置页」和各个通知触发点（保存配置 / 日志告警 / OTA）共享；
 * - 需要持久化到 localStorage，且重试队列是可变列表。
 *
 * 此前用模块级 `ref` + `eslint-disable no-restricted-syntax` 绕过「禁止模块级可变单例」
 * 规则；迁入 Pinia 后单例与响应式由框架保证，同时可在 devtools 里观察队列变化。
 *
 * 注意：队列是**本机浏览器缓存**，只记录这台电脑发出的通知；设备端未送达数据走
 * `@/api/deadLetter`（GET /api/north/dead-letters），两者不要混用。
 */
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { scopedGet, scopedSet } from '@/utils/storage/gatewayStorage'

const STORAGE_KEY = 'gw_webhook_url'
const NOTIFY_QUEUE_KEY = 'gw_webhook_notify_queue'

/** 队列上限：超出时丢弃最旧的，避免把 localStorage 撑爆 */
export const MAX_NOTIFY_QUEUE = 50

export interface WebhookEvent {
  event: string
  message: string
  timestamp: number
  data?: Record<string, unknown>
}

export interface QueuedWebhookEvent {
  id: string
  payload: WebhookEvent
  retryCount: number
  lastError?: string
}

function readUrl(): string {
  try { return scopedGet(STORAGE_KEY) || '' } catch { return '' }
}

function readNotifyQueue(): QueuedWebhookEvent[] {
  try {
    const raw = scopedGet(NOTIFY_QUEUE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    // 过滤脏数据：缺 id 或 payload 一律丢弃，避免 retryNotify 找不到/出错
    return parsed.filter((q: unknown): q is QueuedWebhookEvent =>
      !!q && typeof q === 'object' && typeof (q as QueuedWebhookEvent).id === 'string' &&
      !!(q as QueuedWebhookEvent).payload && typeof (q as QueuedWebhookEvent).payload === 'object'
    ).slice(-MAX_NOTIFY_QUEUE)
  } catch { return [] }
}

export const useWebhookStore = defineStore('webhook', () => {
  const url = ref(readUrl())
  const notifyRetryQueue = ref<QueuedWebhookEvent[]>(readNotifyQueue())

  // 持久化：写失败（隐私模式 / 配额满）不影响本次使用
  watch(url, (v) => {
    try { scopedSet(STORAGE_KEY, v) } catch { /* ignore */ }
  })
  watch(notifyRetryQueue, (v) => {
    try { scopedSet(NOTIFY_QUEUE_KEY, JSON.stringify(v)) } catch { /* ignore */ }
  }, { deep: true })

  return { url, notifyRetryQueue }
})
