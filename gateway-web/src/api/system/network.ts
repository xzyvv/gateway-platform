import { request } from '../index'

/** NTP 状态（/api/ntp/status 响应） */
export interface NtpStatus {
  /** idle（尚未校时）/ synced / error: <原因> */
  status: string
  /** 最近一次成功校时的 Unix 毫秒级时间戳；从未成功时为 null */
  last_sync?: number | null
  /** 时间源：NTP 或 RTC（校时失败时回退 RTC） */
  source?: string
  /** NTP 时间与本地时间差（毫秒，NTP - 本地）；正值表示本地落后 */
  offset_ms?: number
  /** 系统时钟是否可信；false 时计划任务已暂停。旧版本网关无此字段（视为未知） */
  clock_trusted?: boolean
  /** 时钟不可信原因（可信时为 null） */
  clock_untrust_reason?: string | null
  /** 计划任务是否因时钟不可信而暂停 */
  scheduled_tasks_paused?: boolean
}

/** NTP 状态 */
export function getNtpStatus(): Promise<NtpStatus> {
  return request({ url: '/api/ntp/status', method: 'GET' })
}

/** NTP 同步 */
export function ntpSync(): Promise<{ status: string }> {
  return request({ url: '/api/ntp/sync', method: 'POST' })
}

