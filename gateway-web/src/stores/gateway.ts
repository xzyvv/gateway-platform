import { defineStore } from 'pinia'
import { ref } from 'vue'
import { getStatus, healthReady } from '@/api/system/status'
import type { RunStatus, HealthReady } from '@/api/types'
import { extractErrorMessage } from '../utils/error/errorHandler'

/**
 * 网关共享状态 Store
 *
 * 集中管理跨页面共享的运行状态与健康快照。
 * - 每个资源独立记录 error 与最近成功更新时间
 * - 失败时保留上一次成功快照，调用方通过 errors 判断是否仍然可达
 */
export const useGatewayStore = defineStore('gateway', () => {
  const status = ref<RunStatus | null>(null)
  const health = ref<HealthReady | null>(null)

  const errors = ref<Record<string, string>>({})
  const lastUpdated = ref<Record<string, number>>({})

  function setError(key: string, msg: string) {
    errors.value[key] = msg
  }
  function clearError(key: string) {
    delete errors.value[key]
  }

  async function loadStatus(): Promise<RunStatus | null> {
    const key = 'status'
    clearError(key)
    try {
      status.value = await getStatus()
      lastUpdated.value[key] = Date.now()
    } catch (e) {
      const msg = extractErrorMessage(e)
      setError(key, msg)
    }
    return status.value
  }

  async function loadHealth(): Promise<HealthReady | null> {
    const key = 'health'
    clearError(key)
    try {
      health.value = await healthReady()
      lastUpdated.value[key] = Date.now()
    } catch (e) {
      const msg = extractErrorMessage(e)
      setError(key, msg)
    }
    return health.value
  }

  /** 使共享快照的缓存时间失效 */
  function invalidate(keys?: string[]) {
    const targets = keys ?? ['status', 'health']
    for (const k of targets) {
      lastUpdated.value[k] = 0
    }
  }

  return {
    status,
    health,
    errors,
    lastUpdated,
    loadStatus,
    loadHealth,
    invalidate,
  }
})
