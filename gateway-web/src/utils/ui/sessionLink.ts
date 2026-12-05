/**
 * 在站内深链上附加当前对象会话（bus / device / point）。
 *
 * 背景：调试向导、连接测试等页面的「下一步」按钮原本只跳页签，目标总线/设备/点位
 * 不会跟过去，用户到了目标页还得重选一遍，深链也就无法分享「带着目标」的现场。
 *
 * 约定：
 * - 只补缺，不覆盖目标页已有的同名参数（如报文编辑自带的 hex、页面自带的 bus 筛选）；
 * - 空值不写入，保持 URL 干净；
 * - 保留原有 query 与 hash。
 */
export interface SessionLinkParams {
  bus?: string
  device?: string
  point?: string
}

const SESSION_KEYS = ['bus', 'device', 'point'] as const

/** 构造带对象会话的站内链接；只补缺，不覆盖路径里已有的同名参数。
 *  extraQuery 用于 action/highlight 等页面行为参数，同样只补缺。 */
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
    if (value && !params.has(key)) params.set(key, value)
  }
  for (const [key, value] of Object.entries(extraQuery)) {
    if (value && !params.has(key)) params.set(key, value)
  }
  const qs = params.toString()
  return `${pathname}${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`
}

/** 历史数据：历史查询自身使用 point_id，这里显式生成该参数并保留统一会话 point。 */
export function historyLink(session: SessionLinkParams & { point: string }): string {
  const link = buildSessionLink('/data?tab=history', session)
  const [pathname, query = ''] = link.split('?')
  const params = new URLSearchParams(query)
  if (!params.has('point_id')) params.set('point_id', session.point)
  return `${pathname}?${params.toString()}`
}

/** 采集诊断：设备 → 点位两级目标 */
export function diagnosisLink(session: SessionLinkParams): string {
  return buildSessionLink('/ops?tab=task-diagnosis', session)
}

/** 报文捕获：按总线/设备过滤现场帧 */
export function packetCaptureLink(session: SessionLinkParams): string {
  return buildSessionLink('/acquisition/console?tab=packet-capture', session)
}

/**
 * 日志与审计：用设备/点位 ID 作为关键词过滤，级别默认 error。
 * 日志正文未必包含结构化字段，因此关键词是现有能力下最稳妥的定位方式。
 */
export function logsLink(options: { device?: string; point?: string; level?: string } = {}): string {
  const params = new URLSearchParams({ tab: 'logs' })
  const keyword = (options.point || options.device || '').trim()
  if (keyword) params.set('filter', keyword)
  if (options.level) params.set('level', options.level)
  return `/system?${params.toString()}`
}
