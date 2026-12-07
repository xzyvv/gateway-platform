/**
 * 在站内深链上附加当前对象会话（bus / device / point）。
 *
 * 背景：调试向导、连接测试等页面的「下一步」按钮原本只跳页签，目标总线/设备/点位
 * 不会跟过去，用户到了目标页还得重选一遍，深链也就无法分享「带着目标」的现场。
 *
 * 约定：
 * - 只补缺，不覆盖目标页已有的同名参数（如报文编辑自带的 hex、页面自带的 fbus 筛选）；
 * - 空值不写入，保持 URL 干净；
 * - 保留原有 query 与 hash。
 *
 * 固定业务入口优先使用 router/links 中的命名路由构造器；本文件保留字符串形式，
 * 服务于来自调试探针配置等动态目标。
 */
import type { RouteLocationRaw } from 'vue-router'
import {
  QUERY_KEYS,
  debugWizardLink,
  diagnosisLink as coreDiagnosisLink,
  historyLink as coreHistoryLink,
  logsLink as coreLogsLink,
  packetCaptureLink as corePacketCaptureLink,
  pointsLink,
  type LinkExtraQuery,
  type ObjectSessionQuery,
} from '@/router/links'

export type SessionLinkParams = ObjectSessionQuery

const SESSION_KEYS = [QUERY_KEYS.bus, QUERY_KEYS.device, QUERY_KEYS.point] as const

/** 会话键 → 页面筛选键：目标页的筛选条件与调试目标分键存放，互不覆盖。 */
const FILTER_KEY_BY_SESSION: Record<(typeof SESSION_KEYS)[number], string> = {
  [QUERY_KEYS.bus]: QUERY_KEYS.fbus,
  [QUERY_KEYS.device]: QUERY_KEYS.fdevice,
  [QUERY_KEYS.point]: QUERY_KEYS.fpoint,
}

/** 构造带对象会话的站内链接；只补缺，不覆盖路径里已有的同名参数。
 *  extraQuery 用于 action/highlight 等页面行为参数，同样只补缺。
 *  同时补上页面筛选键：抓包页按总线/设备过滤、点位页按设备定位，都读筛选键。 */
export function buildSessionLink(
  path: string,
  session: SessionLinkParams,
  extraQuery: Record<string, string> = {},
): string {
  const [beforeHash, hash] = path.split('#')
  const [pathname, search = ''] = (beforeHash ?? '').split('?')
  const params = new URLSearchParams(search)
  for (const key of SESSION_KEYS) {
    const value = session[key]?.trim()
    if (!value) continue
    // 路径已显式带会话键：以路径为准，筛选键也不再补，避免两套值打架
    if (params.has(key)) continue
    params.set(key, value)
    const filterKey = FILTER_KEY_BY_SESSION[key]
    if (!params.has(filterKey)) params.set(filterKey, value)
  }
  for (const [key, value] of Object.entries(extraQuery)) {
    if (value && !params.has(key)) params.set(key, value)
  }
  const qs = params.toString()
  return `${pathname}${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`
}

export function pointsSessionLink(
  session: SessionLinkParams = {},
  extra: LinkExtraQuery = {},
): RouteLocationRaw {
  return pointsLink(session, extra)
}

/** 历史数据：历史查询自身使用 point_id，这里显式生成该参数并保留统一会话 point。 */
export function historyLink(session: SessionLinkParams & { point: string }): RouteLocationRaw {
  return coreHistoryLink(session)
}

/** 采集诊断：设备 → 点位两级目标 */
export function diagnosisLink(session: SessionLinkParams = {}): RouteLocationRaw {
  return coreDiagnosisLink(session)
}

/** 报文捕获：按总线/设备过滤现场帧 */
export function packetCaptureLink(session: SessionLinkParams = {}): RouteLocationRaw {
  return corePacketCaptureLink(session)
}

/** 调试向导：连接测试失败后带着总线/设备进入排查流程。 */
export function wizardSessionLink(session: SessionLinkParams = {}): RouteLocationRaw {
  return debugWizardLink(session)
}

/**
 * 日志与审计：用设备/点位 ID 作为关键词过滤，级别默认 error。
 * 日志正文未必包含结构化字段，因此关键词是现有能力下最稳妥的定位方式。
 */
export function logsLink(options: { device?: string; point?: string; level?: string } = {}): RouteLocationRaw {
  return coreLogsLink(options)
}
