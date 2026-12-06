import { computed } from 'vue'
import { useRoute, useRouter, type Router } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { normalizeFallbackFrom } from '@/router/redirects'
import { canAccessQueryTarget, type TabAccessRole } from './tabPermissions'

/**
 * 组件内的当前 URL 权限兜底。
 *
 * 全局 beforeEach 已覆盖正常导航；这里处理会话内角色变化，以及 Hub 旧别名
 * 转换前后的当前目标。返回的 denied 必须在选择 fallback 页签之前判断。
 */
/** 同一 router、同一原始地址的并发拒绝只发起一次导航；不同实例/地址互不影响。 */
const pendingForbidden = new WeakMap<Router, Map<string, Promise<unknown>>>()

export function useCurrentRouteAccess() {
  const route = useRoute()
  const router = useRouter()
  const auth = useAuthStore()

  const role = computed<TabAccessRole>(() => auth.roleId)
  const denied = computed(() => !canAccessQueryTarget(
    { path: route.path, query: route.query },
    {
      roleId: auth.roleId,
      credential: auth.credential,
      scopes: auth.scopes,
    },
  ))

  function forbidCurrentTarget(): void {
    const fullPath = route.fullPath
    let pending = pendingForbidden.get(router)
    if (!pending) {
      pending = new Map()
      pendingForbidden.set(router, pending)
    }
    if (pending.has(fullPath)) return
    const from = normalizeFallbackFrom(fullPath)
    const navigation = Promise.resolve(router.replace({
      name: 'Forbidden',
      query: from ? { from } : {},
    })).catch(() => undefined)
    pending.set(fullPath, navigation)
    void navigation.finally(() => pending?.delete(fullPath))
  }

  return { role, denied, forbidCurrentTarget }
}
