/**
 * 错误文案的拼装与「是否已提示过」的标记
 *
 * 本模块只做纯函数/纯标记，不依赖 UI，便于单独测试。
 *
 * # 为什么要有 composeFailure
 *
 * 现场看到的失败提示必须同时回答两个问题：**哪个动作失败了**、**为什么失败**。
 * 只给原因（"总线不存在"）时用户不知道是自己刚点的「保存」还是后台轮询出了问题；
 * 只给动作（"保存失败"）时用户无从下手。历史上有两套写法并存：
 *
 *   - `failureMessage('保存点位', e)` → 「保存点位失败：<原因>」（动作不含「失败」）
 *   - `showToast(e, '保存点位失败')`   → 旧实现只回 `<原因>`，动作被丢掉
 *     （`extractErrorMessage` 的 fallback 只在抛出非 Error 时生效）
 *
 * 后者占多数（68 处），于是绝大多数失败提示都丢了动作语境。现在两种写法都收敛到
 * `composeFailure`：调用方照旧把完整动作短语（"保存点位失败"）传进来即可。
 */

/**
 * 从 catch 的 unknown 类型中提取错误消息。
 *
 * 统一替代各 composable / store / view 中重复出现的
 * `e instanceof Error ? e.message : String(e)` 及其变体模式。
 *
 * @param e        catch 块中的 unknown 值
 * @param fallback 当 e 不是 Error / string 时的兜底消息（如 null / undefined / number）
 */
export function extractErrorMessage(e: unknown, fallback?: string): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  if (fallback !== undefined) return fallback
  return String(e)
}

/**
 * 从 catch 的 unknown 值里提取错误原因，带「空值兜底」语义。
 *
 * 与 [`extractErrorMessage`] 的区别：后者对**字符串**入参原样返回（含空串），
 * 而本函数把「没有可展示的原因」的所有形态都回落到 `fallback`：
 * 空串 / null / undefined / 0 / false / NaN，以及 message 为空的 Error。
 *
 * 对应现场那批 `e instanceof Error && e.message ? e.message : '新增总线失败'`
 * 与 `String(e || '未知错误')` 的写法——那些地方真正想要的是「无论如何都给
 * 用户一句话」，而不是把 `undefined` 字面量、空串或「0」糊到界面上。
 *
 * @param e        catch 块中的 unknown 值
 * @param fallback 没有可用原因时的兜底文案（如 '未知错误'）
 */
export function extractErrorReason(e: unknown, fallback: string): string {
  if (e instanceof Error) return e.message || fallback
  if (typeof e === 'string') return e || fallback
  // null / undefined / 0 / false / NaN 都算「没有原因」
  if (!e) return fallback
  return String(e)
}

/**
 * 拼「动作 + 原因」：`<action>：<reason>`。
 *
 * 边界（都有用例钉住）：
 * - 原因为空 → 只回动作，避免出现「保存失败：」这种半截文案；
 * - 动作与原因相同 → 只回一份，避免「保存失败：保存失败」；
 * - 原因已以动作开头 → 只回原因，避免重复前缀；
 * - 动作为空 → 只回原因（调用方没给语境时不该凭空造一个「操作失败」）。
 */
export function composeFailure(action: string | null | undefined, reason: string): string {
  const a = (action ?? '').trim()
  const r = (reason ?? '').trim()
  if (!a) return r
  if (!r) return a
  if (r === a || r.startsWith(a)) return r
  return `${a}：${r}`
}

/**
 * 写操作失败提示：「<动作>失败：<原因>」。
 *
 * 写操作的全局弹窗被拦截器静音（避免和页面提示叠两条），所以页面 catch 是用户看到
 * 失败原因的唯一出口。原因取自 `error.message`——拦截器已把 ApiError / ApiResponse
 * 的中文 message 回写到该字段，能区分配额超限、无写权限、id 冲突等可纠正错误；
 * 只写一句「请稍后重试」会让用户无从下手。
 *
 * 原因缺失时退回「<动作>失败，请稍后重试」，避免出现「失败：」这种半截文案。
 *
 * @param action 动作短语，**不含**「失败」二字（如 "保存点位" / "删除设备"）
 */
export function failureMessage(action: string, e: unknown): string {
  const reason = extractErrorMessage(e, '').trim()
  if (!reason) return `${action}失败，请稍后重试`
  return composeFailure(`${action}失败`, reason)
}

/**
 * 「用户已经看到过这条错误的提示」的标记键。
 *
 * GET 请求失败时拦截器会弹全局通知（写操作是静音的，见 responseInterceptor 注释），
 * 而页面自己的 catch 往往还会再弹一条 Toast → 同一个错误两条提示。拦截器在弹过
 * 通知后给 Error 打上本标记，`useErrorDisplay.showToast` 据此跳过重复的那条。
 *
 * 用 Symbol 而非字符串属性：错误对象会被日志/遥测序列化，Symbol 键不会被枚举进去。
 */
const USER_NOTIFIED: unique symbol = Symbol('gateway.userNotified')

/** HTTP 错误与通知中心记录的关联信息；WeakMap 允许错误对象被冻结。 */
export interface ErrorNotificationContext {
  /** 同一次 HTTP 请求的稳定关联键，供拦截器与页面 catch 对齐。 */
  requestKey?: string
  /** 通知中心展示用的 HTTP 状态码或业务码。 */
  code?: number
  /** ApiResponse 业务码；与 HTTP 状态码分开保存。 */
  bizCode?: number
  traceId?: string
  /** 拦截器归一化后的原始失败原因，供动作合并时保留。 */
  message?: string
  /** 后端可选结构化错误上下文（如 DI 冲突原因码与冲突点位）。 */
  details?: unknown
  /** 已写入通知中心的记录 ID；动作提示可更新同一条，而不是再建一条。 */
  notificationId?: number
  /** 写操作的 HTTP 事件默认只留痕，页面动作 Toast 仍是主要即时反馈。 */
  globalPopup?: boolean
}

const notificationContexts = new WeakMap<object, ErrorNotificationContext>()

function asObject(err: unknown): object | null {
  return typeof err === 'object' && err !== null ? err : null
}

/** 标记「这条错误的提示已经由全局层发出」 */
export function markUserNotified(err: unknown): void {
  const target = asObject(err)
  if (!target) return
  try {
    Object.defineProperty(target, USER_NOTIFIED, { value: true, enumerable: false, configurable: true })
  } catch {
    // 冻结对象无法写 Symbol；WeakMap 仍可保存关联上下文，重复提示由调用方
    // 结合 context.globalPopup 判断，不做二次异常。
    const context = notificationContexts.get(target)
    if (context) context.globalPopup = true
  }
}

/** 该错误是否已经由全局层提示过用户 */
export function isUserNotified(err: unknown): boolean {
  const target = asObject(err)
  if (!target) return false
  if ((target as Record<symbol, unknown>)[USER_NOTIFIED] === true) return true
  return notificationContexts.get(target)?.globalPopup === true
}

/** 合并 HTTP/通知上下文，保留已经写入的字段。 */
export function setErrorNotificationContext(
  err: unknown,
  patch: ErrorNotificationContext,
): ErrorNotificationContext | undefined {
  const target = asObject(err)
  if (!target) return undefined
  const next = { ...notificationContexts.get(target), ...patch }
  notificationContexts.set(target, next)
  // traceId/bizCode 仍以非枚举属性暴露给既有调用方和诊断复制逻辑。
  if (patch.traceId) {
    try {
      Object.defineProperty(target, 'traceId', { value: patch.traceId, enumerable: false, configurable: true })
    } catch { /* 冻结对象只保留 WeakMap */ }
  }
  const bizCode = patch.bizCode ?? (patch.code !== undefined && patch.code > 599 ? patch.code : undefined)
  if (bizCode !== undefined) {
    try {
      Object.defineProperty(target, 'bizCode', { value: bizCode, enumerable: false, configurable: true })
    } catch { /* 冻结对象只保留 WeakMap */ }
  }
  return next
}

export function getErrorNotificationContext(err: unknown): ErrorNotificationContext | undefined {
  const target = asObject(err)
  return target ? notificationContexts.get(target) : undefined
}

/** 生成不依赖后端 traceId 的请求关联键（网络错误也可关联）。 */
let requestSequence = 0
export function nextRequestKey(method?: string, url?: string): string {
  requestSequence += 1
  return `${(method ?? 'GET').toUpperCase()}:${url ?? 'unknown'}:${Date.now()}:${requestSequence}`
}
