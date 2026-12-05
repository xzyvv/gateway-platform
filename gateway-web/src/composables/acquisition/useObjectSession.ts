/**
 * 统一对象会话：把「总线 / 设备 / 点位 / 协议」这组当前调试目标同时写进地址栏。
 *
 * 背景：调试台各页共用 useDebugTargets 的模块级选择，但地址栏只有 ?tab=，
 * 刷新、分享链接或从告警/日志深链跳回来时，目标会退回到 localStorage 里的旧值。
 * 这里在共享选择之上做一层 URL 双向同步：
 * - URL → 共享选择：进入页面（含前进/后退）时，非空的 bus/device/point 覆盖当前选择；
 * - 共享选择 → URL：任一页改选后写回 ?bus=&device=&point=&proto=，其余页跟随。
 *
 * 协议不单独存状态：它由总线配置推导（同一总线只有一个协议），写进 URL 只为
 * 分享时可读；不会反过来按 proto 猜总线。
 *
 * 本模块不引入新状态机，也不复制 useQueryState 的合并写逻辑——URL 读写直接复用
 * useQueryState（它已处理 tab/sub 等其他 query 的保留与同批合并）。
 */
import { computed, onScopeDispose, ref, watch } from 'vue'
import { listPoints } from '@/api/acquisition/points'
import { useQueryState } from '@/composables/core/useQueryState'
import { useDebugTargets } from './useDebugTargets'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import type { BusConfig, PointConfig } from '@/api/types'

/**
 * 当前点位选择：模块级单例，与总线/设备一样跨页跟随。
 * 不持久化到 localStorage——点位属于设备，刷新后应优先相信 URL 与设备默认。
 */
// eslint-disable-next-line no-restricted-syntax
const selectedPointId = ref('')

/**
 * 只读的当前点位入口（诊断报告等非页面场景使用）。
 * 不调用 useObjectSession：那会注册 URL 同步 watcher，而报告导出可能发生在
 * 任意页面/非组件上下文，不应因此改写地址栏。
 */
export function useSharedPointTarget() {
  return selectedPointId
}

/**
 * 当前设备的点位选项：模块级共享，供全局会话条与点位读写页复用同一次加载。
 *
 * 不把全量点位塞进 useDebugTargets 的首屏请求（1000 点会拖慢所有调试页），
 * 只在选中设备后按需加载；切换设备时用请求序号丢弃过期响应（Bug 181）。
 */
// eslint-disable-next-line no-restricted-syntax
const points = ref<PointConfig[]>([])
// eslint-disable-next-line no-restricted-syntax
const pointsLoading = ref(false)
let pointsRequestSeq = 0
let pointsLoadedDevice = ''
/** 正在加载的设备：全局条与页面同时激活时复用同一次请求 */
let pointsLoadingDevice = ''
/**
 * 当前点位消费者数量（全局条 + 页面）。
 * 从 0→1 时强制刷新一次：用户可能刚在点位管理新增/修改过点位，
 * 不能拿上一个路由实例留下的旧列表；同页第二个消费者仍复用请求与结果。
 */
let pointConsumers = 0
/** 最近一次点位加载错误：供页面区分「该设备没有点位」与「点位没加载出来」 */
// eslint-disable-next-line no-restricted-syntax
const pointsError = ref('')

/**
 * 加载当前设备的点位。重复调用同一设备时复用已有列表；
 * 设备变化时由 watch(selectedDeviceId) 自动重新加载。
 */
async function loadDevicePoints(deviceId: string, force = false): Promise<void> {
  if (!deviceId) {
    pointsRequestSeq += 1 // 使仍在途的旧设备响应失效，避免回填到空设备
    points.value = []
    pointsLoadedDevice = ''
    pointsLoadingDevice = ''
    pointsLoading.value = false
    pointsError.value = ''
    return
  }
  // 去重必须在自增请求序号之前：否则第二个消费者即使直接 return，
  // 也会把第一个消费者正在等待的响应判为过期，导致列表永远不回填。
  if (!force && pointsLoadedDevice === deviceId) return
  if (!force && pointsLoading.value && pointsLoadingDevice === deviceId) return
  const seq = ++pointsRequestSeq
  pointsLoadingDevice = deviceId
  pointsLoading.value = true
  pointsError.value = ''
  try {
    const data = await listPoints(deviceId)
    if (seq !== pointsRequestSeq) return
    points.value = Array.isArray(data) ? data : []
    pointsLoadedDevice = deviceId
    // 当前点位不属于新设备：立即清空，避免按旧 ID 发起读写
    if (selectedPointId.value && !points.value.some((p) => p.id === selectedPointId.value)) {
      selectedPointId.value = ''
    }
  } catch (e) {
    if (seq === pointsRequestSeq) {
      points.value = []
      pointsLoadedDevice = ''
      // 保留动作语境：诊断页把空列表显示成「该设备下还没有点位」，
      // 若这里再静默，加载失败会被误读成「没点位」并引导用户去新建。
      pointsError.value = '加载设备点位失败'
      useErrorDisplay().showToast(e, '加载设备点位失败')
    }
  } finally {
    if (seq === pointsRequestSeq) {
      pointsLoading.value = false
      pointsLoadingDevice = ''
    }
  }
}



export interface ObjectSessionOptions {
  /**
   * 是否把点位也纳入会话（默认 true）。
   * 只关心总线/设备的页签（如协议调试台）传 false：避免把别的页面选过的点位
   * 带进自己的地址栏。
   */
  point?: boolean
  /**
   * 写入 URL 时是否跟随当前路由。
   * 全局会话条常驻 Layout，必须传 true；页面内实例保持默认 false，
   * 防止卸载/切页时的延迟写入污染新页面 query。
   */
  followRoute?: boolean
}

export function useObjectSession(options: ObjectSessionOptions = {}) {
  const withPoint = options.point !== false
  const isFirstPointConsumer = withPoint && pointConsumers === 0
  if (withPoint) {
    pointConsumers += 1
    onScopeDispose(() => {
      pointConsumers = Math.max(0, pointConsumers - 1)
    })
  }
  const queryOptions = { followRoute: options.followRoute === true }
  const { devices, buses, busOptions, deviceOptions, loading, selectedBus, selectedDeviceId } =
    useDebugTargets()

  const busParam = useQueryState('bus', '', queryOptions)
  const deviceParam = useQueryState('device', '', queryOptions)
  const protoParam = useQueryState('proto', '', queryOptions)

  // URL → 会话：空值不覆盖已有选择（localStorage 恢复的目标仍然有效）
  watch(busParam, (v) => {
    if (v && v !== selectedBus.value) selectedBus.value = v
  }, { immediate: true })
  watch(deviceParam, (v) => {
    if (v && v !== selectedDeviceId.value) selectedDeviceId.value = v
  }, { immediate: true })
  // 点位是设备内的二级对象：只用总线/设备的页签不参与它的 URL 同步
  const pointParam = withPoint ? useQueryState('point', '', queryOptions) : null
  if (withPoint) {
    // 每个点位消费者各自跟随设备变化（组件卸载即停止）；同设备并发由
    // loadDevicePoints 去重，因此全局条与页面同时存在也只发一次请求。
    watch(selectedDeviceId, (id, prev) => {
      // 真实切设备时立即清空旧点位，而不是等新列表返回：加载窗口内用户仍可能
      // 点「读取/诊断」，带旧设备点位 ID 发请求会操作错对象。
      // flush:'sync' 下，URL 还原设备会先清空，随后 pointParam 的 immediate
      // 回调再写回深链点位；仅当设备不是已加载的那台时才清，避免同设备重挂载
      // （全局条与页面同时存在）把已选点位清掉。
      //
      // 例外：URL 已同时给出 device 与 point（深链直达）。此时 deviceParam 初值
      // 就是新设备，不能把深链点位当旧设备残留清掉；点位列表返回后仍会校验它
      // 是否真的属于该设备。用户在全局条改设备时 deviceParam 尚未更新，不满足
      // 此条件，旧点位会立即清空。
      const isDeepLinkRestore = Boolean(pointParam?.value && deviceParam.value === id)
      if (!isDeepLinkRestore &&
          ((prev !== undefined && id !== prev) || (prev === undefined && id !== pointsLoadedDevice))) {
        selectedPointId.value = ''
      }
      // 首个消费者强制刷新（覆盖从点位管理返回的场景）；同页第二个消费者
      // 走缓存/在途请求去重，不会重复拉取。
      void loadDevicePoints(id, isFirstPointConsumer)
    }, { immediate: true, flush: 'sync' })
  }
  if (pointParam) {
    watch(pointParam, (v) => {
      if (v && v !== selectedPointId.value) selectedPointId.value = v
    }, { immediate: true })
  }

  // 会话 → URL：用户改选或选项就绪后的默认回退都同步进地址栏
  watch(selectedBus, (v) => {
    if (v !== busParam.value) busParam.value = v
  })
  watch(selectedDeviceId, (v) => {
    if (v !== deviceParam.value) deviceParam.value = v
  })
  if (pointParam) {
    watch(selectedPointId, (v) => {
      if (v !== pointParam.value) pointParam.value = v
    })
  }

  /** 协议由总线推导：同一总线在配置里只有一个协议 */
  const protocol = computed(() => {
    const hit = buses.value.find((b: BusConfig) => b.port_name === selectedBus.value)
    return hit?.protocol ?? ''
  })
  watch(protocol, (v) => {
    if (v !== protoParam.value) protoParam.value = v
  }, { immediate: true })

  /** 点位下拉选项：仅当前选中设备的点位（由模块级 watch 按需加载） */
  const pointOptions = computed(() =>
    points.value.map((p) => ({
      label: `${p.name || p.id} (${p.data_type || p.protocol || ''})`,
      value: p.id,
    })),
  )

  return {
    bus: selectedBus,
    device: selectedDeviceId,
    point: selectedPointId,
    protocol,
    buses,
    busOptions,
    deviceOptions,
    loading,
    devices,
    points,
    pointOptions,
    pointsLoading,
    pointsError,
    /** 强制重载当前设备点位（配置变更后使用） */
    reloadPoints: () => loadDevicePoints(selectedDeviceId.value, true),
  }
}
