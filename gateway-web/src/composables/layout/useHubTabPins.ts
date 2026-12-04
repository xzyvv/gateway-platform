/**
 * Hub 页签的用户置顶：按 Hub 路由持久化（gw-hub-pins:<path>）。
 * 与 HubTab 声明式 `pin` 的关系由调用方叠加——本 composable 只管用户自己的置顶集合。
 */
import { ref } from 'vue'
import { globalGet, globalSet } from '@/utils/storage/gatewayStorage'

export function useHubTabPins(routePath: () => string) {
  const pinnedTabs = ref<string[]>(load())

  function storageKey(): string {
    return `gw-hub-pins:${routePath()}`
  }

  function load(): string[] {
    try {
      const raw = globalGet(storageKey())
      const parsed = raw ? JSON.parse(raw) : null
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
    } catch {
      return []
    }
  }

  function isPinned(name: string): boolean {
    return pinnedTabs.value.includes(name)
  }

  function togglePin(name: string): void {
    pinnedTabs.value = isPinned(name)
      ? pinnedTabs.value.filter((n) => n !== name)
      : [...pinnedTabs.value, name]
    try {
      globalSet(storageKey(), JSON.stringify(pinnedTabs.value))
    } catch {
      // 隐私模式 / 配额满：置顶仍生效，只是不记住
    }
  }

  return { pinnedTabs, isPinned, togglePin }
}
