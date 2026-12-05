import type {
  LocationQueryRaw,
  RouteLocation,
  RouteLocationRaw,
} from 'vue-router'

/**
 * 登录回跳与旧路径重定向的统一工具。
 *
 * 注意：完整目标地址作为外层 login query 的一个字符串交给 Vue Router 编码，
 * 不要手动 encode/decode 整条 URL，避免内层 `?`、`&`、`#` 被拆散或重复解码。
 */

const INTERNAL_ORIGIN = 'https://gateway.invalid'
const LOGIN_PATH = '/login'
const DEFAULT_AFTER_LOGIN = '/overview'
export const LOGIN_REDIRECT_PARAM = 'redirect'
export const MAX_FALLBACK_FROM_LENGTH = 2048

const FALLBACK_PATHS = new Set([
  LOGIN_PATH,
  '/forbidden',
  '/not-found',
  '/load-failed',
])

function pathOf(fullPath: string): string {
  return fullPath.split(/[?#]/, 1)[0] ?? ''
}

/** 只允许 Vue Router 内部路径，拒绝协议相对地址、反斜杠变体和控制字符。 */
export function safeInternalPath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!value.startsWith('/') || value.startsWith('//')) return false
  if (value.includes('\\')) return false
  if ([...value].some((char) => {
    const code = char.charCodeAt(0)
    return code <= 0x1f || code === 0x7f
  })) return false

  try {
    const parsed = new URL(value, INTERNAL_ORIGIN)
    return parsed.origin === INTERNAL_ORIGIN
  } catch {
    return false
  }
}

/**
 * 未登录 / 会话失效时的登录地址。
 *
 * 默认总览不额外携带 redirect，保持 `/login` 的既有 URL；真正的深链则保留
 * 完整 path、query 与 hash，登录成功后可原样返回。
 */
export function buildLoginLocation(fullPath: string): RouteLocationRaw {
  if (!safeInternalPath(fullPath)) return { name: 'Login' }
  if (fullPath === '/' || fullPath === DEFAULT_AFTER_LOGIN) return { name: 'Login' }
  if (pathOf(fullPath) === LOGIN_PATH) return { name: 'Login' }

  return {
    name: 'Login',
    query: { [LOGIN_REDIRECT_PARAM]: fullPath },
  }
}

/** 登录页消费回跳目标；非法值、重复参数或登录页自身一律回总览，避免循环与开放重定向。 */
export function resolvePostLoginTarget(value: unknown): string {
  if (!safeInternalPath(value) || pathOf(value) === LOGIN_PATH) return DEFAULT_AFTER_LOGIN
  return value
}

/**
 * 403/404/加载失败页的来源地址：仅保留有排障价值且长度可控的站内路径。
 * 超长时直接省略而不是截断，避免展示或后续跳转使用残缺 URL。
 */
export function normalizeFallbackFrom(value: unknown): string {
  if (typeof value !== 'string') return ''
  if (value.length > MAX_FALLBACK_FROM_LENGTH) return ''
  if (!safeInternalPath(value) || FALLBACK_PATHS.has(pathOf(value))) return ''
  return value
}

/** 会话过期发生在路由之外时，从浏览器地址栏读取完整目标。 */
export function currentBrowserFullPath(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`
}

export type LegacyRedirect = ((to: RouteLocation) => RouteLocationRaw) & {
  /** 原始规范化目标，供路由契约测试和排查读取。 */
  readonly target: string
}

/**
 * 旧 path 重定向：保留来源 query/hash，并以新页面要求的固定参数覆盖同名键。
 *
 * 例如 `/data/quality?device=dev1#row` 跳到 `/data?tab=data-quality&device=dev1#row`，
 * 而不是只留下 `/data?tab=data-quality`。
 */
export interface LegacyRedirectOptions {
  /**
   * 旧页签名 → 新页面的 ?sub= 分段名。
   * 仅靠 target 中的固定 tab 会覆盖来源 tab；需要保留“旧 tab 表达的分段”时在此映射。
   */
  tabAliasToSub?: Record<string, string>
}

export function legacyRedirect(target: string, options: LegacyRedirectOptions = {}): LegacyRedirect {
  if (!safeInternalPath(target)) {
    throw new Error(`旧链重定向目标必须是站内绝对路径: ${target}`)
  }

  const parsed = new URL(target, INTERNAL_ORIGIN)
  const path = parsed.pathname
  const fixedQuery: LocationQueryRaw = {}
  parsed.searchParams.forEach((value, key) => {
    fixedQuery[key] = value
  })
  const fixedHash = parsed.hash

  const redirect = (to: RouteLocation): RouteLocationRaw => {
    const query: LocationQueryRaw = { ...to.query }
    const sourceTab = typeof to.query.tab === 'string' ? to.query.tab : ''
    const mappedSub = options.tabAliasToSub?.[sourceTab]
    if (mappedSub) query.sub = mappedSub
    Object.assign(query, fixedQuery)
    return { path, query, hash: fixedHash || to.hash }
  }

  return Object.assign(redirect, { target })
}

/** 读取字符串或 legacyRedirect 函数的原始目标，供元数据与导航测试校验。 */
export function getRedirectTarget(redirect: unknown): string | null {
  if (typeof redirect === 'string') return redirect
  if (typeof redirect === 'function' && 'target' in redirect) {
    const target = (redirect as { target?: unknown }).target
    return typeof target === 'string' ? target : null
  }
  return null
}
