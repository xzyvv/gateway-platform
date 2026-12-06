import type { Router } from 'vue-router'
import { recordSystemNotification } from '@/utils/ui/feedbackMessage'
import { logError } from '../utils/logger'
import { currentBrowserFullPath, normalizeFallbackFrom } from './redirects'

/** 路由错误处理器只依赖最小导航目标，便于直接触发真实实现做回归测试。 */
export interface RouteErrorTarget {
  name?: unknown
  fullPath?: string
}

export type RouteErrorHandler = (err: unknown, to?: RouteErrorTarget) => void

export interface RouteErrorHandlerOptions {
  router: Pick<Router, 'replace'>
  /** 默认使用浏览器地址；测试可注入，避免依赖 jsdom 的完整 history 行为。 */
  currentPath?: () => string
  /** 硬降级只做地址跳转，测试注入 spy 防止 jsdom 真的导航。 */
  hardReload?: (path: string) => void
  /** LoadFailed 自身无法加载时显示静态恢复卡片。 */
  showRecovery?: (detail: string) => void
  /** 异步错误上报由调用方提供，避免本模块静态依赖错误报告器。 */
  report?: (err: unknown, to?: RouteErrorTarget) => void
}

const CHUNK_ERROR_RE = /Loading chunk \d+ failed|ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed/i

/** 已展示硬恢复卡片后，避免同一损坏 chunk 的后续错误反复覆盖/闪烁。 */
let recoveryVisible = false

export function isChunkOrImportError(err: unknown): boolean {
  const msg = err instanceof Error && err.message ? err.message : String(err)
  return CHUNK_ERROR_RE.test(msg)
}

/**
 * 在 Vue Router 的 onError 中注册。
 *
 * 普通 chunk 失败仍跳既有 /load-failed；若失败的正是 LoadFailed 自身，不能再
 * replace 同一路由，也不能直接 return：先留痕/上报，再显示不依赖懒加载组件的
 * 静态恢复入口。replace 失败时才退到整页硬跳转。
 */
export function createRouteErrorHandler(options: RouteErrorHandlerOptions): RouteErrorHandler {
  const currentPath = options.currentPath ?? currentBrowserFullPath
  const hardReload = options.hardReload ?? ((path: string) => window.location.assign(path))

  return (err, to) => {
    const msg = err instanceof Error && err.message ? err.message : String(err)
    if (!isChunkOrImportError(err)) {
      logError('router', err, '[router.onError]')
      recordSystemNotification('error', `路由异常：${msg}`, '路由导航失败')
      return
    }

    const targetPath = to?.fullPath ?? currentPath()
    recordSystemNotification(
      'error',
      `页面资源加载失败：${msg}`,
      `路由动态导入失败 · ${targetPath || 'unknown'}`,
    )
    options.report?.(err, to)

    if (to?.name === 'LoadFailed') {
      // 同一兜底页可能因多个路由 chunk 连续失败而触发多次；只显示一次。
      if (!recoveryVisible) {
        recoveryVisible = true
        options.showRecovery?.(msg)
      }
      return
    }

    const from = normalizeFallbackFrom(targetPath)
    void options.router
      .replace({
        name: 'LoadFailed',
        query: from ? { from } : {},
      })
      .catch(() => {
        // replace 本身也可能失败（如 query 太长），降级为硬跳转。
        hardReload('/load-failed')
      })
  }
}

/** 测试之间重置一次性恢复展示标记；应用正常生命周期无需调用。 */
export function resetRouteErrorRecoveryForTest(): void {
  recoveryVisible = false
}

/**
 * 最终静态恢复卡片：直接操作当前 document，不创建 Vue 组件、不请求新 chunk。
 * 只提供刷新、返回上一页和回总览三个安全动作；错误文本用 textContent 写入。
 */
export function showStaticLoadFailedRecovery(detail: string): void {
  if (typeof document === 'undefined') return
  if (document.getElementById('gateway-static-load-failed')) return

  const style = document.createElement('style')
  style.textContent = `
    #gateway-static-load-failed{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;padding:24px;background:var(--el-bg-color,#f5f7fa);color:var(--el-text-color-primary,#303133);font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
    #gateway-static-load-failed .panel{width:min(560px,100%);padding:28px;border:1px solid var(--el-border-color-light,#e4e7ed);border-radius:12px;background:var(--el-bg-color-overlay,#fff);box-shadow:0 12px 32px rgba(0,0,0,.08)}
    #gateway-static-load-failed h1{margin:0 0 12px;font-size:20px}
    #gateway-static-load-failed p{margin:8px 0;line-height:1.7;font-size:14px}
    #gateway-static-load-failed details{margin:16px 0;font-size:12px}
    #gateway-static-load-failed pre{max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-all}
    #gateway-static-load-failed .actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px}
    #gateway-static-load-failed button{padding:9px 16px;border:1px solid #409eff;border-radius:6px;background:#409eff;color:#fff;cursor:pointer;font-size:14px}
    #gateway-static-load-failed button.secondary{background:transparent;color:#409eff}
  `

  const root = document.createElement('div')
  root.id = 'gateway-static-load-failed'
  root.setAttribute('role', 'alert')
  root.setAttribute('aria-live', 'assertive')

  const panel = document.createElement('div')
  panel.className = 'panel'
  const title = document.createElement('h1')
  title.textContent = '页面资源加载失败'
  const description = document.createElement('p')
  description.textContent = '错误恢复页也未能加载。请先刷新整页；若仍失败，请返回上一页或打开总览。'
  const details = document.createElement('details')
  const summary = document.createElement('summary')
  summary.textContent = '查看技术详情'
  const pre = document.createElement('pre')
  pre.textContent = detail
  details.append(summary, pre)

  const actions = document.createElement('div')
  actions.className = 'actions'
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.textContent = '刷新整页'
  reload.addEventListener('click', () => window.location.reload())
  const back = document.createElement('button')
  back.type = 'button'
  back.className = 'secondary'
  back.textContent = '返回上一页'
  back.addEventListener('click', () => window.history.back())
  const overview = document.createElement('button')
  overview.type = 'button'
  overview.className = 'secondary'
  overview.textContent = '打开总览'
  overview.addEventListener('click', () => window.location.assign('/overview'))
  actions.append(reload, back, overview)

  panel.append(title, description, details, actions)
  root.append(panel)
  document.head.append(style)
  document.body.append(root)
}
