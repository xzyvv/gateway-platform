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
import { computed, ref, watch } from 'vue'
import { useQueryState } from '@/composables/core/useQueryState'
import { useDebugTargets } from './useDebugTargets'
import type { BusConfig } from '@/api/types'

/**
 * 当前点位选择：模块级单例，与总线/设备一样跨页跟随。
 * 不持久化到 localStorage——点位属于设备，刷新后应优先相信 URL 与设备默认。
 */
// eslint-disable-next-line no-restricted-syntax
const selectedPointId = ref('')

export interface ObjectSessionOptions {
  /**
   * 是否把点位也纳入会话（默认 true）。
   * 只关心总线/设备的页签（如协议调试台）传 false：避免把别的页面选过的点位
   * 带进自己的地址栏。
   */
  point?: boolean
}

export function useObjectSession(options: ObjectSessionOptions = {}) {
  const withPoint = options.point !== false
  const { devices, buses, busOptions, deviceOptions, loading, selectedBus, selectedDeviceId } =
    useDebugTargets()

  const busParam = useQueryState('bus')
  const deviceParam = useQueryState('device')
  const protoParam = useQueryState('proto')

  // URL → 会话：空值不覆盖已有选择（localStorage 恢复的目标仍然有效）
  watch(busParam, (v) => {
    if (v && v !== selectedBus.value) selectedBus.value = v
  }, { immediate: true })
  watch(deviceParam, (v) => {
    if (v && v !== selectedDeviceId.value) selectedDeviceId.value = v
  }, { immediate: true })
  // 点位是设备内的二级对象：只用总线/设备的页签不参与它的 URL 同步
  const pointParam = withPoint ? useQueryState('point') : null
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
  }
}
