/**
 * 通知中心本地持久化（FE-N26）。
 *
 * 只保存可序列化的取证字段，不保存 Error/VNode、请求体或认证信息。
 * 读写失败一律降级为“仅当前内存”，不能影响 Toast、HTTP 拦截器或业务操作。
 */
import { scopedGet, scopedRemove, scopedSet } from '@/utils/storage/gatewayStorage'
import type { AppNotification, NotificationType } from './notifications'

export const NOTIFICATION_STORAGE_BASE = 'notifications.v1'
export const NOTIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const NOTIFICATION_MAX_ITEMS = 50

interface StoredEnvelope {
  version: 1
  items: AppNotification[]
}

const TYPES: ReadonlySet<NotificationType> = new Set(['success', 'error', 'warning', 'info'])
const MAX_TEXT_LENGTH = 8000

function clippedText(value: unknown, max = MAX_TEXT_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.slice(0, max)
}

function finiteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** 严格恢复单条记录；字段不合法时丢弃该条，而不是让整个通知中心崩溃。 */
function revive(value: unknown, now: number): AppNotification | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (
    typeof raw.id !== 'number' || !Number.isSafeInteger(raw.id) || raw.id <= 0
    || typeof raw.type !== 'string' || !TYPES.has(raw.type as NotificationType)
    || typeof raw.title !== 'string' || typeof raw.message !== 'string'
    || !finiteTimestamp(raw.timestamp)
    || now - raw.timestamp > NOTIFICATION_TTL_MS
    || raw.timestamp > now + 24 * 60 * 60 * 1000
  ) {
    return null
  }

  const code = raw.code
  const notification: AppNotification = {
    id: raw.id,
    type: raw.type as NotificationType,
    title: clippedText(raw.title, 200) ?? '',
    message: clippedText(raw.message) ?? '',
    timestamp: raw.timestamp,
    read: raw.read === true,
  }
  if (typeof code === 'number' && Number.isFinite(code)) notification.code = code
  const traceId = clippedText(raw.traceId, 256)
  if (traceId) notification.traceId = traceId
  const requestKey = clippedText(raw.requestKey, 512)
  if (requestKey) notification.requestKey = requestKey
  const from = clippedText(raw.from, 2048)
  if (from) notification.from = from
  return notification
}

/** 读取当前网关的最近通知；任何损坏/不可用情况都返回空列表。 */
export function loadNotifications(now = Date.now()): AppNotification[] {
  try {
    const raw = scopedGet(NOTIFICATION_STORAGE_BASE)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Partial<StoredEnvelope>
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) return []
    return parsed.items
      .map((item) => revive(item, now))
      .filter((item): item is AppNotification => item !== null)
      .sort((a, b) => b.timestamp - a.timestamp || b.id - a.id)
      .slice(0, NOTIFICATION_MAX_ITEMS)
  } catch {
    return []
  }
}

/** 覆盖写入当前网关快照；配额不足/隐私模式等失败由调用方静默忽略。 */
export function saveNotifications(items: readonly AppNotification[]): void {
  try {
    const envelope: StoredEnvelope = {
      version: 1,
      items: items.slice(0, NOTIFICATION_MAX_ITEMS),
    }
    scopedSet(NOTIFICATION_STORAGE_BASE, JSON.stringify(envelope))
  } catch {
    // 本地存储不是通知主链路：失败时保留内存记录即可。
  }
}

export function removeStoredNotifications(): void {
  try {
    scopedRemove(NOTIFICATION_STORAGE_BASE)
  } catch {
    // 清除失败不能阻塞 UI；后续写入会再次覆盖同一键。
  }
}
