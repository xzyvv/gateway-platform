import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { ElMessage } from 'element-plus'
import { useConfigVersions } from './useConfigVersions'

/**
 * 页面级 ConfigVersions.spec 已覆盖回滚确认链与 diff 翻译；
 * 本 spec 只补页面层很难造出来的部分：**连续对比的竞态守卫**。
 */
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }
})
vi.mock('@/api/uplink/config', () => ({
  listConfigVersions: (...a: unknown[]) => listMock(...a),
  getConfigVersion: (...a: unknown[]) => getMock(...a),
  rollbackConfigVersion: (...a: unknown[]) => rollbackMock(...a),
  backupConfig: vi.fn(),
  compareConfigVersions: (...a: unknown[]) => compareMock(...a),
}))
vi.mock('@/utils/ui/confirm', () => ({ confirmAction: (...a: unknown[]) => confirmMock(...a) }))
vi.mock('@/utils/logger', () => ({ logError: vi.fn() }))

const listMock = vi.hoisted(() => vi.fn())
const getMock = vi.hoisted(() => vi.fn())
const rollbackMock = vi.hoisted(() => vi.fn())
const compareMock = vi.hoisted(() => vi.fn())
const confirmMock = vi.hoisted(() => vi.fn())

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function probe() {
  let api!: ReturnType<typeof useConfigVersions>
  mount(
    defineComponent({
      setup() {
        api = useConfigVersions()
        return () => h('div')
      },
    }),
  )
  return api
}

beforeEach(() => {
  vi.clearAllMocks()
  listMock.mockResolvedValue([])
  getMock.mockImplementation((id: number) => Promise.resolve({ id }))
})

describe('useConfigVersions — runCompare 竞态守卫', () => {
  it('先发的对比后返回时结果被丢弃，页面只展示最新一次', async () => {
    const slow = deferred<unknown>()
    compareMock
      .mockImplementationOnce(() => slow.promise) // 第一次（旧）挂起
      .mockResolvedValueOnce({ added: ['mqtt'] }) // 第二次（新）立即返回

    const api = probe()
    await flushPromises()

    api.compareFrom.value = 1
    api.compareTo.value = 2
    const first = api.runCompare()
    // 用户立刻改选另一对版本再对比
    api.compareFrom.value = 3
    api.compareTo.value = 4
    await api.runCompare()
    expect(api.compareResult.value).toEqual({ added: ['mqtt'] })

    // 旧请求此刻才返回：不得覆盖最新结果，也不得把 loading 提前复位
    slow.resolve({ added: ['STALE'] })
    await first
    await flushPromises()
    expect(api.compareResult.value).toEqual({ added: ['mqtt'] })
    expect(api.compareLoading.value).toBe(false)
  })

  it('过时请求失败时静默，不弹「对比版本失败」', async () => {
    const slow = deferred<unknown>()
    compareMock
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValueOnce({ added: [] })

    const api = probe()
    await flushPromises()
    api.compareFrom.value = 1
    api.compareTo.value = 2
    const first = api.runCompare()
    api.compareFrom.value = 3
    api.compareTo.value = 4
    await api.runCompare()

    slow.reject(new Error('stale failure'))
    await expect(first).resolves.toBeUndefined()
    await flushPromises()
    expect(ElMessage.error).not.toHaveBeenCalled()
  })

  it('同版本对比直接拦截，不发请求', async () => {
    const api = probe()
    await flushPromises()
    api.compareFrom.value = 5
    api.compareTo.value = 5
    await api.runCompare()
    expect(compareMock).not.toHaveBeenCalled()
    expect(ElMessage.warning).toHaveBeenCalled()
  })
})

describe('useConfigVersions — rollback', () => {
  it('用户取消确认时一个请求都不发', async () => {
    confirmMock.mockResolvedValue(false)
    const api = probe()
    await flushPromises()
    await api.rollback({ id: 2 } as never)
    expect(rollbackMock).not.toHaveBeenCalled()
    expect(listMock).toHaveBeenCalledTimes(1) // 只有 onMounted 的那次 load
  })
})
