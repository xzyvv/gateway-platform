import { beforeEach, describe, expect, it, vi } from 'vitest'

const { recordNotification, logError } = vi.hoisted(() => ({
  recordNotification: vi.fn(),
  logError: vi.fn(),
}))

vi.mock('@/utils/ui/feedbackMessage', () => ({
  recordSystemNotification: (...args: unknown[]) => recordNotification(...args),
}))

vi.mock('../utils/logger', () => ({
  logError: (...args: unknown[]) => logError(...args),
}))

import {
  createRouteErrorHandler,
  isChunkOrImportError,
  resetRouteErrorRecoveryForTest,
  showStaticLoadFailedRecovery,
} from './routeErrorHandler'

function setup() {
  const replace = vi.fn().mockResolvedValue(undefined)
  const hardReload = vi.fn()
  const showRecovery = vi.fn()
  const report = vi.fn()
  const handler = createRouteErrorHandler({
    router: { replace },
    currentPath: () => '/devices?device=d1',
    hardReload,
    showRecovery,
    report,
  })
  return { handler, replace, hardReload, showRecovery, report }
}

describe('router.onError 真实处理器', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRouteErrorRecoveryForTest()
    document.getElementById('gateway-static-load-failed')?.remove()
  })

  it('普通 chunk 错误跳转 /load-failed，保留 from 并留痕/上报', () => {
    const { handler, replace, showRecovery, report } = setup()
    const err = new Error('Loading chunk 5 failed. (error: /assets/Page-xyz.js)')

    handler(err, { name: 'Devices', fullPath: '/devices?device=d1' })

    expect(replace).toHaveBeenCalledWith({
      name: 'LoadFailed',
      query: { from: '/devices?device=d1' },
    })
    expect(showRecovery).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith(err, { name: 'Devices', fullPath: '/devices?device=d1' })
    expect(recordNotification).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('页面资源加载失败'),
      expect.stringContaining('/devices?device=d1'),
    )
  })

  it('LoadFailed 自身 chunk 失败不再重复跳转，但必须留痕/上报并显示最终恢复入口', () => {
    const { handler, replace, showRecovery, report } = setup()
    const err = new Error('Failed to fetch dynamically imported module: /assets/LoadFailed.js')

    handler(err, { name: 'LoadFailed', fullPath: '/load-failed?from=/devices' })

    expect(replace).not.toHaveBeenCalled()
    expect(showRecovery).toHaveBeenCalledTimes(1)
    expect(showRecovery).toHaveBeenCalledWith(err.message)
    expect(report).toHaveBeenCalledOnce()
    expect(recordNotification).toHaveBeenCalledOnce()
  })

  it('同一 LoadFailed 连续失败只显示一次静态卡片，仍保留每次通知', () => {
    const { handler, showRecovery } = setup()
    const target = { name: 'LoadFailed', fullPath: '/load-failed' }

    handler(new Error('ChunkLoadError'), target)
    handler(new Error('ChunkLoadError'), target)

    expect(showRecovery).toHaveBeenCalledOnce()
    expect(recordNotification).toHaveBeenCalledTimes(2)
  })

  it('replace 失败时退到 /load-failed 硬跳转', async () => {
    const replace = vi.fn().mockRejectedValue(new Error('navigation cancelled'))
    const hardReload = vi.fn()
    const handler = createRouteErrorHandler({
      router: { replace },
      currentPath: () => '/devices',
      hardReload,
      showRecovery: vi.fn(),
    })

    handler(new Error('Importing a module script failed'), { name: 'Devices', fullPath: '/devices' })
    await Promise.resolve()
    await Promise.resolve()

    expect(hardReload).toHaveBeenCalledWith('/load-failed')
  })

  it('非 chunk 错误只记录路由异常，不误跳降级页', () => {
    const { handler, replace, showRecovery, report } = setup()
    const err = new Error('Navigation aborted')

    handler(err, { name: 'Devices', fullPath: '/devices' })

    expect(replace).not.toHaveBeenCalled()
    expect(showRecovery).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
    expect(logError).toHaveBeenCalledWith('router', err, '[router.onError]')
    expect(recordNotification).toHaveBeenCalledWith('error', '路由异常：Navigation aborted', '路由导航失败')
  })

  it('chunk 错误识别覆盖已知变体', () => {
    expect(isChunkOrImportError(new Error('Loading chunk 0 failed'))).toBe(true)
    expect(isChunkOrImportError(new Error('ChunkLoadError: x'))).toBe(true)
    expect(isChunkOrImportError(new Error('Failed to fetch dynamically imported module: /a.js'))).toBe(true)
    expect(isChunkOrImportError(new Error('Importing a module script failed'))).toBe(true)
    expect(isChunkOrImportError(new Error('Navigation aborted'))).toBe(false)
  })
})

describe('showStaticLoadFailedRecovery', () => {
  it('直接写入可访问的静态恢复卡片，错误详情不按 HTML 解析', () => {
    showStaticLoadFailedRecovery('<img src=x onerror=alert(1)> chunk failed')

    const root = document.getElementById('gateway-static-load-failed')
    expect(root).not.toBeNull()
    expect(root?.getAttribute('role')).toBe('alert')
    expect(root?.querySelector('pre')?.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(root?.querySelector('img')).toBeNull()
    expect(root?.querySelectorAll('button')).toHaveLength(3)
    expect(root?.textContent).toContain('刷新整页')
    expect(root?.textContent).toContain('返回上一页')
    expect(root?.textContent).toContain('打开总览')
  })
})
