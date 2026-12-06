/**
 * 响应拦截器
 *
 * - 解开 ApiResponse{code,message,data} 包装、统一错误处理、
 *   401 单飞登出、429 限速提示、写入请求日志
 *
 * 依赖 ./instance 提供的 axios 实例与 TimedConfig；本模块被 ./index 以副作用方式
 * 引入，保证任何经由 '@/api/http' 拿到的实例都已挂好响应拦截器。
 */
import axios from 'axios'
import { emitHttpNotify, emitRequestLog } from './uiEvents'
import { clearToken } from '../runtime/token'
import { ERR, describeErrorCode } from '../../utils/error/errorCodes'
import {
  markUserNotified,
  nextRequestKey,
  setErrorNotificationContext,
} from '../../utils/error/errorHandler'
import { withDiagHint } from '../../utils/error/diagHints'
import { logWarn } from '../../utils/logger'
import { instance, unregisterInflight, type TimedConfig } from './instance'
import { readTraceId } from './trace'
import { isPlainObject, loggableBody, loggableHeaders, sanitizeUrl } from './sanitize'
import { isBareResponse, type ApiEnvelope } from './envelope'
import { releaseLoggingOut, tryAcquireLoggingOut } from './loggingOut'
// 登出补丁走桥接而非直接引 stores/auth：直接引会与 '@/api' barrel 形成静态循环依赖，
// 详见 ./authBridge.ts 头部注释（DD-65）。
import { applyAuthLogoutPatch } from './authBridge'
import { buildLoginLocation, currentBrowserFullPath } from '../../router/redirects'

/**
 * 写操作方法判定（GET 之外都算写）。
 *
 * 成功分支（业务码 code!==0）与失败分支都按这个口径决定「全局弹窗 / 只留痕」，
 * 抽成一个函数避免两处漂移——历史上成功分支漏了这个判断，导致业务码校验失败
 * 无条件弹窗，与失败分支的口径相反。
 */
function isMutationRequest(cfg: TimedConfig): boolean {
  return (cfg.method ?? 'get').toLowerCase() !== 'get'
}

instance.interceptors.response.use(
  (response) => {
    const cfg = response.config as TimedConfig
    unregisterInflight(cfg)
    const startAt = cfg._startAt ?? Date.now()
    const duration = Date.now() - startAt

    const traceId = readTraceId(response.headers)
    const body = response.data
    let responseData = body
    // P1-1：后端 router 层已把 /api/* 的 2xx JSON 统一包成 ApiResponse 信封
    // （gateway-api/src/web/middleware.rs::envelope），此处**只按信封解包**，
    // 不再靠「猜 body 里有没有 code/data/message」来决定是否解包——
    // 那种猜法会让某个 handler 漏改造后静默返回整个信封对象。
    // 非 JSON 对象（text/plain、CSV/blob、空响应）与豁免路径（见 isBareResponse）直通。
    if (isPlainObject(body) && !isBareResponse(cfg.url)) {
      const wrapped = body as unknown as ApiEnvelope
      if (typeof wrapped.code !== 'number') {
        // 理论上不存在（后端中间件已兜底），真出现说明契约被绕过，原样透出便于定位
        if (import.meta.env.DEV) {
          logWarn('api:envelope', '响应缺少 ApiResponse 信封:', sanitizeUrl(cfg.url), body)
        }
      } else if (wrapped.code !== 0) {
        // 后端 message 有值时原样透出；为空则用错误码字典兜底，
        // 避免用户只看到 `biz:8000` 这类裸码。
        const message = describeErrorCode(wrapped.code, wrapped.message)
        emitRequestLog({
          method: cfg.method?.toUpperCase() || 'GET',
          url: sanitizeUrl(cfg.url),
          status: `biz:${wrapped.code}`,
          duration, startTime: startAt, endTime: startAt + duration,
          requestData: loggableBody(cfg.method, cfg.url, cfg.data),
          error: message,
          traceId,
          requestHeaders: loggableHeaders(cfg.headers),
          responseHeaders: loggableHeaders(response.headers),
        })
        const isMutation = isMutationRequest(cfg)
        // 与下方 HTTP 状态码分支保持同一口径：写操作的提示归页面 catch（带动作语境），
        // 全局只留痕不弹窗。本分支此前无视 isMutation 无条件弹窗，于是「保存点位」
        // 这类 4xxx 业务码校验失败会出现「后端原因」+「保存点位失败：原因」两条。
        // 授权类业务码是跨页面全局状态，不受静音约束（同上）。
        const isGlobalAlert =
          wrapped.code === ERR.QUOTA_EXCEEDED ||
          wrapped.code === ERR.LICENSE_REQUIRED ||
          wrapped.code === ERR.LICENSE_INVALID
        const bizError = new Error(message)
        const requestKey = nextRequestKey(cfg.method, cfg.url)
        setErrorNotificationContext(bizError, {
          requestKey,
          code: wrapped.code,
          bizCode: wrapped.code,
          traceId,
          message,
          details: wrapped.details,
          globalPopup: !isMutation || isGlobalAlert,
        })
        emitHttpNotify({
          level: 'error',
          message,
          opts: {
            code: wrapped.code,
            traceId,
            silent: isMutation && !isGlobalAlert,
            error: bizError,
            requestKey,
          },
        })
        // 全局已弹过才标记，页面 catch 里就不会再叠一条
        if (!isMutation || isGlobalAlert) markUserNotified(bizError)
        return Promise.reject(bizError)
      } else {
        responseData = wrapped.data
        response.data = wrapped.data
      }
    }

    emitRequestLog({
      method: cfg.method?.toUpperCase() || 'GET',
      url: sanitizeUrl(cfg.url),
      status: response.status,
      duration, startTime: startAt, endTime: startAt + duration,
      requestData: loggableBody(cfg.method, cfg.url, cfg.data),
      responseData,
      traceId,
      requestHeaders: loggableHeaders(cfg.headers),
      responseHeaders: loggableHeaders(response.headers),
    })
    return response
  },
  (error) => {
    const cfg = (error.config || {}) as TimedConfig
    unregisterInflight(cfg)
    const startAt = cfg._startAt ?? Date.now()
    const duration = Date.now() - startAt

    // 用户主动发起的写操作（POST/PUT/DELETE/PATCH）失败时，调用方页面/组合式函数会给出
    // 带动作语境的提示（如「保存自愈配置失败」）；全局再弹一条就是两条 Toast 叠在一起。
    // 故写操作只在通知中心留痕、不弹窗，保证用户只看到一条有上下文的提示。
    // GET 多为轮询/加载，用户没有主动发起，也没有人负责提示，仍由全局弹。
    // 例外（401 鉴权 / 4021 配额 / 429 限流）保持全局提示：它们是跨页面的全局状态，需要立刻可见。
    const isMutation = isMutationRequest(cfg)
    const requestKey = nextRequestKey(cfg.method, cfg.url)

    // 主动取消：切网关 abortAllInflight / 组件卸载 AbortController.abort()
    // 不弹通知、不写错误日志
    if (axios.isCancel(error) || error.code === 'ERR_CANCELED') {
      return Promise.reject(error)
    }

    if (error.response) {
      const status = error.response.status
      const body = error.response.data
      const traceId = readTraceId(error.response.headers)
      const msg = withDiagHint(body?.error || body?.message || error.message)
      const bizCode = typeof body?.code === 'number' ? body.code : undefined
      setErrorNotificationContext(error, {
        requestKey,
        code: status,
        bizCode,
        traceId,
        message: msg,
        details: body?.details,
        globalPopup: !isMutation,
      })
      // 后端用 ApiResponse{code,message} 返回 4xx/5xx（如配置/用户/点位校验失败）时，
      // 页面级 catch 常直接展示 `e.message`；axios 原始 message 是英文
      // 「Request failed with status code 400」，会把后端的中文原因吃掉。
      // 这里把已归一化的文案回写到 error.message，让错误分支与业务分支（code!==0）一致。
      if (msg && error instanceof Error && error.message !== msg) {
        try {
          error.message = msg
        } catch {
          /* 少数被冻结的 Error 对象忽略即可 */
        }
      }
      const isLoginApi = (cfg.url || '').includes('/api/auth/login')
      // #11: 改密接口的 401 表示"当前密码错误"，须透传给业务层提示，
      // 不能触发全局登出流程（否则用户看到的是"鉴权失败，请重新登录"，指向错误方向）。
      const isPasswordApi = (cfg.url || '').includes('/api/auth/password')
      const isLoginPage = window.location.pathname === '/login'
      if (status === 401) {
        if (isLoginApi || isPasswordApi) {
          // 透传给业务层
        } else {
          // Bug 2.10: 用 tryAcquireLoggingOut 替代 boolean set，
          // 多个并发 401 中**仅第一个**走"弹通知+跳登录"路径，
          // 其余静默丢弃，杜绝多次弹窗 / 多次跳登录。
          const shouldFire = tryAcquireLoggingOut()
          if (shouldFire) {
            clearToken()
            applyAuthLogoutPatch()
            if (!isLoginPage) {
              emitHttpNotify({
                level: 'error',
                message: '鉴权失败，请重新登录',
                opts: { code: ERR.UNAUTHORIZED, traceId, error, requestKey },
              })
              // 已由全局层告知用户（并即将跳登录页），页面 catch 不必再弹一条
              markUserNotified(error)
              // Bug 179: 延迟到跳登录流程结束后再释放登出门。原实现紧接着同步 release，
              // 使 ref-count 在同一同步批次内立刻回到 0，导致并发 401 每一个都判定为
              // “第一个”而重复弹窗/跳登录。改为动态导入 + replace 完成后再释放，保证
              // 流程进行期间并发 401 走静默分支；无论成功/失败都释放，严格配对。
              void import('../../router')
                .then(({ default: router }) => {
                  router.replace(buildLoginLocation(currentBrowserFullPath())).catch(() => {
                    window.location.href = '/login'
                  })
                })
                .finally(() => releaseLoggingOut())
            } else {
              // 已在登录页：无需跳转，立即释放
              releaseLoggingOut()
            }
          } else {
            // Bug 179: 静默丢弃分支——tryAcquire 已自增计数，必须立即 release 严格配对，
            // 否则计数永不归零，token 再次过期时也不会再跳登录（直到下次登录
            // resetLoggingOut 才复位）。
            releaseLoggingOut()
          }
        }
      } else if (
        body?.code === ERR.QUOTA_EXCEEDED ||
        body?.code === ERR.LICENSE_REQUIRED ||
        body?.code === ERR.LICENSE_INVALID
      ) {
        // v2.0 授权类拒绝（HTTP 400/403）：
        //  - 4021 授权有效但档位配额不够 → 引导升级档位
        //  - 7001 从未导入授权 → 引导导入 .lic
        //  - 7003 授权已失效（过期/设备码不符/被篡改）→ 引导重新导入或续期
        // 三者都是**跨页面的全局状态**，必须立刻可见，故不受 isMutation 静音约束。
        // 后端返回面向客户的中文 message（如"当前档位支持最多 1500 点位数，当前已 2000"），
        // 原样透出 + 授权编号增强定位。
        const detail = describeErrorCode(body.code, body?.message)
        // 授权类拒绝必定全局可见（不受 isMutation 静音约束），页面无需再弹
        markUserNotified(error)
        void import('../../stores/tier')
          .then(({ useTierStore }) => {
            const licId = useTierStore().licenseState?.license_id
            emitHttpNotify({
              level: 'error',
              message: licId ? `${detail}（授权编号: ${licId}）` : detail,
              opts: { code: body.code, traceId, error, requestKey },
            })
          })
          .catch(() => {
            emitHttpNotify({
              level: 'error',
              message: detail,
              opts: { code: body.code, traceId, error, requestKey },
            })
          })
      } else if (status === 429) {
        const retryAfter = Number(error.response.headers?.['retry-after'])
        const retryHint = Number.isFinite(retryAfter) && retryAfter > 0 ? `，请 ${Math.ceil(retryAfter)} 秒后重试` : '，请稍后重试'
        // 429 也必须进入通知中心；保留全局即时提示，并记录 HTTP 状态码/traceId。
        emitHttpNotify({
          level: 'warning',
          message: `请求过于频繁${retryHint}`,
          opts: { code: status, traceId, error, requestKey },
        })
        markUserNotified(error)
      } else {
        // code 传 HTTP 状态码：通知中心按 100–599 区间识别并给出人话解释 + 排查建议
        // （业务码 4021/8000 都在区间外，不会与 ApiResponse.code 混淆）
        emitHttpNotify({
          level: 'error',
          message: `请求失败(${status}): ${msg}`,
          opts: { code: status, silent: isMutation, traceId, error, requestKey },
        })
        // 仅当真的弹了（GET；写操作是静音的，提示归页面 catch 负责）才标记
        if (!isMutation) markUserNotified(error)
      }
      emitRequestLog({
        method: cfg.method?.toUpperCase() || 'GET',
        url: sanitizeUrl(cfg.url),
        status,
        duration, startTime: startAt, endTime: startAt + duration,
        requestData: loggableBody(cfg.method, cfg.url, cfg.data),
        error: msg,
        traceId,
        requestHeaders: loggableHeaders(cfg.headers),
        responseHeaders: loggableHeaders(error.response.headers),
      })
    } else {
      const rawErr = typeof error === 'string' ? error : error.message || String(error)
      const errMsg = withDiagHint(rawErr)
      setErrorNotificationContext(error, {
        requestKey,
        message: errMsg,
        globalPopup: !isMutation,
      })
      // 网络层失败拿不到后端响应，自然没有 traceId——给出现场可执行的自检项，
      // 避免用户只看到一句"网络错误"无从下手
      const selfCheck = '自检：确认网关服务已启动、访问地址与端口正确、本机与网关网络连通'
      emitHttpNotify({
        level: 'error',
        message: `网络错误: ${errMsg}；${selfCheck}`,
        opts: { silent: isMutation, error, requestKey },
      })
      // 同上：只有 GET 会真弹，写操作的提示归页面 catch
      if (!isMutation) markUserNotified(error)
      emitRequestLog({
        method: cfg.method?.toUpperCase() || 'GET',
        url: sanitizeUrl(cfg.url),
        status: 'NETWORK',
        duration, startTime: startAt, endTime: startAt + duration,
        requestData: loggableBody(cfg.method, cfg.url, cfg.data),
        error: errMsg,
        // 网络层失败没有响应头，但请求头仍在（重放时同样需要）
        requestHeaders: loggableHeaders(cfg.headers),
      })
    }
    return Promise.reject(error)
  },
)
