/**
 * Hub 左侧分组导航的折叠状态：按 Hub 路由持久化（gw-hub-collapsed:<path>）。
 *
 * 9 页签 Hub 一次铺开 9 行导航会挤占内容区，收起低频分组后只需 2~3 行。
 * 默认收起的分组由调用方传入（`defaultCollapsedGroups`），用户显式展开/收起的选择
 * 覆盖默认值并写回 storage。
 */
import { ref } from 'vue'
import { globalGet, globalSet } from '@/utils/storage/gatewayStorage'

export function useHubGroupCollapse(routePath: () => string, defaultCollapsedGroups: () => string[]) {
  // 默认收起的分组打底，再叠加用户已持久化的选择（用户的显式展开要能覆盖默认值）
  const collapsedGroups = ref<Record<string, boolean>>({
    ...defaults(),
    ...load(),
  })

  function storageKey(): string {
    return `gw-hub-collapsed:${routePath()}`
  }

  function defaults(): Record<string, boolean> {
    const out: Record<string, boolean> = {}
    for (const g of defaultCollapsedGroups()) out[g] = true
    return out
  }

  function load(): Record<string, boolean> {
    try {
      const raw = globalGet(storageKey())
      const parsed = raw ? JSON.parse(raw) : null
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {}
    } catch {
      return {}
    }
  }

  function save(): void {
    try {
      globalSet(storageKey(), JSON.stringify(collapsedGroups.value))
    } catch {
      // 隐私模式 / 配额满：折叠仍可用，只是不记住，无需打扰用户
    }
  }

  function isGroupCollapsed(name: string): boolean {
    return collapsedGroups.value[name] === true
  }

  function toggleGroup(name: string): void {
    collapsedGroups.value = { ...collapsedGroups.value, [name]: !isGroupCollapsed(name) }
    save()
  }

  /** 稳定 id：给分组内容区提供 aria-controls 目标 */
  function groupBodyId(name: string): string {
    return `hub-group-${name}`
  }

  return { collapsedGroups, isGroupCollapsed, toggleGroup, groupBodyId }
}
