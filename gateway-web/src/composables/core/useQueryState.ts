import { ref, watch, type Ref } from 'vue'
import { useRoute, useRouter, type LocationQueryRaw, type Router } from 'vue-router'

/**
 * 筛选条件的 URL 持久化。
 *
 * 解决：Hub tab（lazy）切走即销毁，切回后筛选条件与结果全丢。
 * 筛选值读写 route.query（?tab=x&bus=y 不冲突），切回 tab 时从 URL 还原，
 * 且筛选后可刷新页面、可复制链接分享。
 *
 * 值统一为字符串；空串/默认值不写入 query，保持 URL 干净。
 * 内部用 router.replace（不产生历史记录）；同路由 query 变化不触发
 * router.beforeEach 的脏检查（path 不变），与 HubShell 的 ?tab= 同步互不干扰。
 */

/**
 * 同批写入的合并区。
 *
 * 修复（丢参）：原实现每个 key 一个 watch，回调里用「当次读到的 route.query」重建
 * 整个 query 再 router.replace。同一个 flush 内多个 key 同时写入时（如 History
 * 一次还原 point_id/start/end/downsample/granularity 五个条件），各 watch 读到的都是
 * **尚未更新**的 route.query，于是后写覆盖先写——只有最后一个 key 进了 URL，
 * 刷新/分享链接即丢条件。现改为把同批写入累积成 patch，flush 结束后一次性提交。
 */
interface PendingQueryPatch {
  patch: Record<string, string | null>
  flushScheduled: boolean
  /** 前一次 replace 的提交链；后续写入必须等它落定后再读取最新 query。 */
  commit: Promise<void>
}

/**
 * 每个 router、每个 path 独立合批。测试或微前端场景可能同时存在多个 router；
 * 跨 Hub 导航后，旧 path 的延迟写入也不能并入新页面的 patch。
 */
const pendingByRouter = new WeakMap<Router, Map<string, PendingQueryPatch>>()

function batchFor(router: Router, path: string): PendingQueryPatch {
  let batches = pendingByRouter.get(router)
  if (!batches) {
    batches = new Map()
    pendingByRouter.set(router, batches)
  }
  let pending = batches.get(path)
  if (!pending) {
    pending = { patch: {}, flushScheduled: false, commit: Promise.resolve() }
    batches.set(path, pending)
  }
  return pending
}

function flushPatch(router: Router, path: string, pending: PendingQueryPatch) {
  pending.flushScheduled = false
  const patch = pending.patch
  pending.patch = {}
  if (Object.keys(patch).length === 0) return

  // 串行提交：即使上一次 replace 因守卫/异步组件尚未完成，也不能基于旧 query 发起覆盖。
  pending.commit = pending.commit.then(async () => {
    const current = router.currentRoute.value
    // 跨页面导航后，旧页面的筛选 patch 直接作废，不能写到新 path。
    if (current.path !== path) return

    // 保留原始 query 值（包括 string[] 与 null），不能只复制字符串而丢掉多值参数。
    const q: LocationQueryRaw = { ...current.query }
    for (const [k, v] of Object.entries(patch)) {
      // null 表示「回到默认值」：从 URL 中移除该 key
      if (v === null) delete q[k]
      else q[k] = v
    }
    // 无 hash 时保持 { query } 的原有调用形态；有锚点时显式原样保留。
    await router.replace(current.hash ? { query: q, hash: current.hash } : { query: q })
  }).catch(() => {
    // 导航被取消/守卫拒绝不应产生 unhandled rejection；状态仍保留在控件中，
    // 下一次写入会排在当前提交链之后并重新读取 URL。
  })
}

/** 安排一次提交；同一 path、同一批内的后续写入只累积，不重复安排 */
function scheduleFlush(router: Router, path: string, pending: PendingQueryPatch) {
  if (pending.flushScheduled) return
  pending.flushScheduled = true
  // 用微任务：Vue 的 watch flush 在同一微任务内跑完所有 watcher，
  // 因此本批所有写入都会先累积进 pending.patch，再统一提交一次。
  queueMicrotask(() => flushPatch(router, path, pending))
}

export interface QueryStateOptions {
  /**
   * 是否跟随当前路由，而不是把写入绑定在 setup 时的 path。
   *
   * 默认 false：页面内的筛选条件属于该页面，旧页面 watcher 即使晚于导航执行，
   * 也只能进入旧 path 批次，不能把筛选 patch 写到新页面。
   *
   * 全局壳层（如 Layout 的对象会话条）传 true：组件本身跨路由常驻，目标变化
   * 应写入「此刻所在页面」的 query。提交前仍会重新读取 currentRoute，
   * 因此不会把旧页面的值误写到新 path。
   */
  followRoute?: boolean
}

export function useQueryState(
  key: string,
  defaultValue = '',
  options: QueryStateOptions = {},
): Ref<string> {
  const route = useRoute()
  const router = useRouter()
  // 所属 path 在 setup 时固定：旧页面 watcher 即使晚于导航执行，也只能进入旧 path 批次。
  const ownerPath = route.path
  const state = ref(typeof route.query[key] === 'string' ? (route.query[key] as string) : defaultValue)

  watch(state, (v) => {
    const path = options.followRoute ? router.currentRoute.value.path : ownerPath
    const pending = batchFor(router, path)
    pending.patch[key] = v && v !== defaultValue ? v : null
    scheduleFlush(router, path, pending)
  })

  // 修复（单向）：原实现只在 setup 读一次 route.query，URL 变化从不同步回 state
  // （浏览器前进/后退、其它入口改 query 都会让界面与 URL 长期不一致）。
  watch(
    () => route.query[key],
    (qv) => {
      const next = typeof qv === 'string' ? qv : defaultValue
      if (next !== state.value) state.value = next
    },
  )

  return state as Ref<string>
}
