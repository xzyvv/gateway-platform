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

export function buildSessionLink(path: string, session: SessionLinkParams): string {
  const [beforeHash, hash] = path.split('#')
  const [pathname, search = ''] = (beforeHash ?? '').split('?')
  const params = new URLSearchParams(search)
  for (const key of SESSION_KEYS) {
    const value = session[key]?.trim()
    if (value && !params.has(key)) params.set(key, value)
  }
  const qs = params.toString()
  return `${pathname}${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`
}
