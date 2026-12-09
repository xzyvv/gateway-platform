/**
 * 路由装配与守卫测试（src/router/index.ts）
 *
 * 覆盖 beforeEach 守卫的关键分支：公开路由放行、未登录跳登录、已登录但
 * whoami（validate）失败时登出、requireAdmin 拦截、未保存更改拦截。
 *
 * 说明：index.ts 在模块加载时会 createWebHistory() 并注册全局守卫（单例副作用），
 * 这里 mock 掉 Layout / 顶层视图组件与 ./routes，避免加载真实业务页面（重依赖）。
 * onError 兜底逻辑由同目录的 routerError.spec.ts 覆盖。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../views/Layout.vue', () => ({
  default: { name: 'Layout', template: '<div><router-view /></div>' },
}))
vi.mock('../views/auth/Login.vue', () => ({
  default: { name: 'Login', template: '<div>login</div>' },
}))
vi.mock('../views/auth/ChangePassword.vue', () => ({
  default: { name: 'ChangePassword', template: '<div>cp</div>' },
}))
vi.mock('../views/LoadFailedRoute.vue', () => ({
  default: { name: 'LoadFailedRoute', template: '<div>load-failed</div>' },
}))

// 用轻量路由替代真实页面路由表（真实表另有 redirects.spec.ts 做一致性校验）
vi.mock('./routes', () => ({
  routes: [
    { path: '/dashboard', name: 'Dashboard', component: { template: '<div>dash</div>' }, meta: { title: '仪表盘' } },
    { path: '/plain', name: 'Plain', component: { template: '<div>plain</div>' }, meta: { title: '普通页' } },
    { path: '/ops', name: 'Ops', component: { template: '<div>ops</div>' }, meta: { title: '运维监控' } },
    { path: '/acquisition/console', name: 'Console', component: { template: '<div>console</div>' }, meta: { title: '采集调试' } },
    { path: '/uplink', name: 'Uplink', component: { template: '<div>uplink</div>' }, meta: { title: '上行转发' } },
    { path: '/system', name: 'System', component: { template: '<div>system</div>' }, meta: { title: '系统设置' } },
    { path: '/system/config', name: 'Config', component: { template: '<div>config</div>' }, meta: { title: '运行参数' } },
    {
      path: '/admin-only',
      name: 'AdminOnly',
      component: { template: '<div>admin</div>' },
      meta: { title: '管理页', requireAdmin: true },
    },
  ],
}))

vi.mock('../utils/storage/dirtyGuard', () => ({
  isAnyDirty: vi.fn(() => false),
  isScopeDirty: vi.fn(() => false),
  confirmDiscardDirty: vi.fn(async () => true),
}))

vi.mock('../composables/core/useErrorReporter', () => ({ reportPageError: vi.fn() }))

import router from './index'
import { useAuthStore } from '../stores/auth'
import { isScopeDirty, confirmDiscardDirty } from '../utils/storage/dirtyGuard'

describe('router 守卫', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    localStorage.clear()
    vi.mocked(isScopeDirty).mockReturnValue(false)
    vi.mocked(confirmDiscardDirty).mockResolvedValue(true)
    await router.replace('/login')
  })

  it('公开路由直接放行', async () => {
    await router.push('/load-failed')
    expect(router.currentRoute.value.path).toBe('/load-failed')
  })

  it('未登录访问受保护页面时跳转登录页', async () => {
    const auth = useAuthStore()
    auth.loggedIn = false
    await router.push('/plain')
    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe('/plain')
  })

  it('未登录访问带完整 query/hash 的深链时，登录地址保留原目标', async () => {
    const auth = useAuthStore()
    auth.loggedIn = false
    const target = '/ops?tab=queue-triage&device=dev-1&point=p%261#backlog'

    await router.push(target)

    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe(target)
    expect(router.currentRoute.value.query.device).toBeUndefined()
    expect(router.currentRoute.value.fullPath).toContain('%23backlog')
  })

  it('已登录但本地无身份（validate 失败）时登出并跳登录页', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = ''
    vi.spyOn(auth, 'validate').mockResolvedValue(false)
    const logoutSpy = vi.spyOn(auth, 'logout')

    await router.push('/plain')

    expect(logoutSpy).toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/login')
  })

  it('已登录且身份有效时放行普通页面', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'admin'
    await router.push('/plain')
    expect(router.currentRoute.value.path).toBe('/plain')
  })

  it('非管理员访问 requireAdmin 页面时落到 403 页并带上原路径', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'op'
    auth.roleId = 'operator'

    await router.push('/admin-only')

    // 不再静默跳仪表盘：落到可停留的说明页，query.from 供排查时定位原路径
    expect(router.currentRoute.value.path).toBe('/forbidden')
    expect(router.currentRoute.value.query.from).toBe('/admin-only')
  })

  it('404 保留合法原始路径；超长无效地址不再写入 from', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'admin'

    await router.push('/missing/page?device=dev-1#row')
    expect(router.currentRoute.value.name).toBe('NotFound')
    expect(router.currentRoute.value.query.from).toBe('/missing/page?device=dev-1#row')

    const longPath = `/missing/${'x'.repeat(2100)}`
    await router.push(longPath)
    expect(router.currentRoute.value.name).toBe('NotFound')
    expect(router.currentRoute.value.query.from).toBeUndefined()
  })

  it('非管理员可访问上行状态，配置页签仍由 HubShell 拦截', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'op'
    auth.roleId = 'operator'

    await router.push('/uplink?tab=north-status')

    expect(router.currentRoute.value.path).toBe('/uplink')
    expect(router.currentRoute.value.query.tab).toBe('north-status')
  })

  it.each([
    ['/system?tab=api-keys'],
    ['/system?tab=logs&sub=audit-log'],
    ['/system?tab=audit-log'],
    ['/uplink?tab=forward-config'],
    ['/uplink?tab=forward-config&tool=uplink-tester'],
    ['/uplink?tab=uplink-tester'],
  ])('非管理员直达受限页签 %s 时落到 403，并保留原地址', async (target) => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'op'
    auth.roleId = 'operator'

    await router.push(target)

    expect(router.currentRoute.value.path).toBe('/forbidden')
    expect(router.currentRoute.value.query.from).toBe(target)
  })

  it('非管理员可访问实时日志与上行状态，不被其他页签规则误伤', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'op'
    auth.roleId = 'operator'

    await router.push('/system?tab=logs')
    expect(router.currentRoute.value.path).toBe('/system')
    await router.push('/uplink?tab=north-status&tool=queue-triage')
    expect(router.currentRoute.value.path).toBe('/uplink')
  })

  it('旧队列排障深链迁移到上行状态抽屉，并保留其他查询参数与 hash', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'op'
    auth.roleId = 'operator'

    await router.push('/ops?tab=queue-triage&device=dev1#backlog')

    expect(router.currentRoute.value.fullPath).toBe(
      '/uplink?tab=north-status&device=dev1&tool=queue-triage#backlog',
    )
  })

  it('旧断连续传深链迁移到上行状态，并保留其他查询参数与 hash', async () => {
    // 断连续传（采集队列观测）已从运维 Hub 的运行观测分段移入上行状态，与队列处置同页
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'op'
    auth.roleId = 'operator'

    await router.push('/ops?tab=bus-load&sub=data-buffering&device=dev1#backlog')

    expect(router.currentRoute.value.fullPath).toBe(
      '/uplink?tab=north-status&device=dev1#backlog',
    )
    expect(router.currentRoute.value.query.sub).toBeUndefined()
  })

  it('旧 ?section= 深链归一化为 ?sub=，并保留其他参数与 hash', async () => {
    // 页内定位参数全站只有 sub：旧书签 / 外部深链不能因为改参数名直接失效
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'admin'
    auth.roleId = 'admin'

    await router.push('/system/config?tab=runtime-config&section=comm-params#scroll')

    expect(router.currentRoute.value.fullPath).toBe(
      '/system/config?tab=runtime-config&sub=comm-params#scroll',
    )
    expect(router.currentRoute.value.query.section).toBeUndefined()
  })

  it('已有 ?sub= 时不再被旧 ?section= 覆盖', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'admin'
    auth.roleId = 'admin'

    await router.push('/system/config?tab=runtime-config&sub=mqtt&section=comm-params')

    expect(router.currentRoute.value.query.sub).toBe('mqtt')
    expect(router.currentRoute.value.query.section).toBeUndefined()
  })

  it('旧从站探测深链迁移到运维 › 连通与探测分段，并保留其他参数与 hash', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'op'
    auth.roleId = 'operator'

    await router.push('/acquisition/console?tab=slave-scan&bus=bus1#grid')
    expect(router.currentRoute.value.fullPath).toBe(
      '/ops?tab=connection-test&bus=bus1&sub=slave-scan#grid',
    )

    // 旧链接已带 sub 时以 sub 为准，不被旧页签名覆盖
    await router.push('/acquisition/console?tab=slave-scan&sub=auto-detect')
    expect(router.currentRoute.value.fullPath).toBe(
      '/ops?tab=connection-test&sub=auto-detect',
    )

    // 旧 ?tab=auto-detect 同样落到参数探测分段
    await router.push('/acquisition/console?tab=auto-detect')
    expect(router.currentRoute.value.fullPath).toBe(
      '/ops?tab=connection-test&sub=auto-detect',
    )
  })

  it('存在未保存更改且用户取消时阻断跳转', async () => {
    const auth = useAuthStore()
    auth.loggedIn = true
    auth.username = 'admin'
    vi.mocked(isScopeDirty).mockReturnValue(true)
    vi.mocked(confirmDiscardDirty).mockResolvedValue(false)

    await router.push('/plain').catch(() => {})

    expect(router.currentRoute.value.path).not.toBe('/plain')
  })
})