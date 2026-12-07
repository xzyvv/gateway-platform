/**
 * 通知取证导出（FE-N26）。
 *
 * 诊断包/JSON/剪贴板都可能被转发到网关外部，因此这里是通知导出的唯一出口：
 * 不仅按对象字段脱敏，还处理后端错误文本里可能夹带的 Bearer、token=、私钥等。
 */
import { getActiveGatewayNameSafe } from '@/utils/storage/gatewayContext'
import { formatDateTime } from '@/utils/time/datetime'
import { NOTIFICATION_TTL_MS } from '@/stores/notificationPersistence'
import type { AppNotification } from '@/stores/notifications'
import { buildDiagnosticText } from './diagnosticReport'

export interface NotificationExportPayload {
  schema: 'gateway-notifications/v1'
  exportedAt: string
  gateway: string | null
  retention: { maxItems: number; ttlDays: number }
  items: Array<Record<string, unknown>>
}

/** 遮蔽自由文本中的常见凭据；宁可多遮蔽，也不把明文放进诊断包。 */
export function redactNotificationText(value: string | undefined): string | undefined {
  if (!value) return value
  return value
    .replace(
      /("(?:[^"\\]*(?:token|secret|password|passwd|pwd|authorization|api[_-]?key)[^"\\]*)"\s*:\s*)("(?:\\.|[^"\\])*"|[^,\s}]+)/gi,
      (_match, prefix: string, rawValue: string) =>
        `${prefix}${rawValue.startsWith('"') ? '"***"' : '***'}`,
    )
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '-----BEGIN PRIVATE KEY-----***-----END PRIVATE KEY-----')
    .replace(
      /\b((?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|secret|password|passwd|pwd|authorization)\s*[:=]\s*)(["']?)(?:Bearer\s+)?[^"'\s,;&}]+/gi,
      (_match, prefix: string, quote: string) =>
        `${prefix}${quote}${/authorization/i.test(prefix) ? 'Bearer ' : ''}***`,
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/([?&](?:token|access_token|api_key|apikey|secret|password|pwd|auth)=)[^&#\s]+/gi, '$1***')
}

const SENSITIVE_QUERY_KEY = /token|secret|password|passwd|pwd|auth|api[_-]?key/i

/**
 * 来源地址脱敏。
 * - 通知来源默认遮蔽全部 query 值，因为筛选词也可能包含现场敏感信息；
 * - 诊断现场可保留 tab/sub 等排查参数，只遮蔽常见凭据参数。
 */
export function safeNotificationRoute(
  from: string | undefined,
  maskAllQueryValues = true,
): string | undefined {
  if (!from) return undefined
  try {
    const url = new URL(from, 'http://gateway.local')
    const maskQuery = (query: string): string => {
      const params = new URLSearchParams(query)
      const seen = new Set<string>()
      const parts: string[] = []
      params.forEach((value, key) => {
        if (seen.has(key)) return
        seen.add(key)
        const masked = maskAllQueryValues || SENSITIVE_QUERY_KEY.test(key)
        parts.push(`${encodeURIComponent(key)}=${masked ? '***' : encodeURIComponent(value)}`)
      })
      return parts.join('&')
    }
    const query = maskQuery(url.search.replace(/^\?/, ''))
    const hash = url.hash.replace(/\?([^?]*)$/, (_match, value: string) => `?${maskQuery(value)}`)
    return `${url.pathname}${query ? `?${query}` : ''}${hash}`
  } catch {
    return redactNotificationText(from)?.slice(0, 2048)
  }
}

/** 请求关联键保留方法、接口路径和序号，遮蔽 URL query，避免令牌随导出泄露。 */
export function sanitizedRequestKey(value: string | undefined): string | undefined {
  if (!value) return value
  const generated = value.match(/^([A-Za-z]+):(.*):(\d+):(\d+)$/)
  if (generated) {
    const [, method, url, timestamp, sequence] = generated
    const route = safeNotificationRoute(url) ?? redactNotificationText(url) ?? 'unknown'
    return `${method}:${route}:${timestamp}:${sequence}`
  }
  return redactNotificationText(value)
}

export function sanitizedNotification(n: AppNotification): Record<string, unknown> {
  return {
    id: n.id,
    type: n.type,
    title: redactNotificationText(n.title),
    message: redactNotificationText(n.message),
    code: n.code ?? null,
    traceId: redactNotificationText(n.traceId) ?? null,
    requestKey: sanitizedRequestKey(n.requestKey) ?? null,
    timestamp: n.timestamp,
    time: formatDateTime(n.timestamp),
    read: n.read,
    from: safeNotificationRoute(n.from) ?? null,
  }
}

export function buildNotificationExport(
  items: readonly AppNotification[],
  now = Date.now(),
): NotificationExportPayload {
  return {
    schema: 'gateway-notifications/v1',
    exportedAt: new Date(now).toISOString(),
    gateway: redactNotificationText(getActiveGatewayNameSafe() ?? undefined) ?? null,
    retention: { maxItems: 50, ttlDays: NOTIFICATION_TTL_MS / (24 * 60 * 60 * 1000) },
    items: items.map(sanitizedNotification),
  }
}

export function buildNotificationJson(
  items: readonly AppNotification[],
  now = Date.now(),
): string {
  return JSON.stringify(buildNotificationExport(items, now), null, 2)
}

/** 全部通知的纯文本版本，适合直接贴到 IM/工单。 */
export function buildAllNotificationsText(items: readonly AppNotification[]): string {
  if (!items.length) return '暂无通知记录'
  return items.map((n) => buildDiagnosticText({
    time: n.timestamp,
    code: n.code,
    traceId: redactNotificationText(n.traceId),
    requestKey: sanitizedRequestKey(n.requestKey),
    error: redactNotificationText(`${n.title}: ${n.message}`),
    page: safeNotificationRoute(n.from),
  })).join('\n\n---\n\n')
}

export function notificationExportFilename(now = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  return `gateway-notifications-${stamp}.json`
}
