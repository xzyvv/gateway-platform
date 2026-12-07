/**
 * 调试目标选择器（共享）：把「当前选中的总线 / 设备」收敛成「协议名 + 协议能力」。
 *
 * 背景：调试工具各页都要回答同一组问题——选中的这条总线/这台设备是什么协议、
 * 该协议声明了哪些能力位。原先每页各写一遍
 * `buses.find(b => b.port_name === bus)?.protocol` 再 `capsOf(protocol)`，
 * 于是「目标 → 协议 → 能力」这条推导链散落在从站扫描、寄存器扫描、参数探测、
 * 报文编辑与点位能力门控五处；其中任一处把 `?? ''` 写成 `?? 'modbus'`，
 * 就会给用户一个「点了必然失败」的按钮。
 *
 * 这里只做推导，不做加载：选项列表（buses / devices）与当前选择由调用方持有
 * （调试页走 useDebugTargets 的会话级选择，bus/device 属于会话而不是动作参数），
 * 能力元数据统一走 useProtocolCaps 单例。总站地址、从站地址、寄存器区间这类
 * 「动作参数」仍留在各页，不进这里。
 *
 * 口径：能力元数据未知（未加载 / 加载失败 / 未知协议）时 `caps` 为 null，
 * 调用方按「不支持」处理——能力未知不等于能力具备。
 *
 * 用法：
 * ```ts
 * const { protocol, caps, capsLoaded, capsFailed } = useBusProtocolTarget(buses, bus)
 * const scanSupported = computed(() => caps.value?.supports_scan_slaves ?? false)
 * ```
 */
import { computed, type Ref } from 'vue'
import { useProtocolCaps } from './useProtocolCaps'
import type { BusConfig, DeviceConfig } from '@/api/types'

/** 总线目标：按 port_name 找到总线配置，再取协议与能力 */
export function useBusProtocolTarget(buses: Ref<BusConfig[]>, bus: Ref<string>) {
  const { capsOf, loaded, failed } = useProtocolCaps()

  /** 当前选中的总线配置；未选 / 已被删除时为 null */
  const selectedBus = computed(() => buses.value.find((b) => b.port_name === bus.value) ?? null)
  /** 所选总线的协议名；未选总线时为空串 */
  const protocol = computed(() => selectedBus.value?.protocol ?? '')
  /**
   * 是否走 TCP：Modbus 配置里 TCP/RTU 的 protocol 都是 modbus，只能靠 tcp_addr 区分。
   * 帧解析内核据此决定要不要展开回帧（带 MBAP 头的帧不能交给 RTU 内核）。
   */
  const isTcp = computed(() => !!selectedBus.value?.tcp_addr)
  /** 所选协议的能力声明；元数据缺失（未加载 / 未知协议 / 加载失败）时为 null */
  const caps = computed(() => capsOf(protocol.value))

  return { selectedBus, protocol, isTcp, caps, capsLoaded: loaded, capsFailed: failed }
}

/** 设备目标：按设备 ID 找到设备配置，再取协议与能力 */
export function useDeviceProtocolTarget(devices: Ref<DeviceConfig[]>, deviceId: Ref<string>) {
  const { capsOf, loaded, failed } = useProtocolCaps()

  /** 当前选中的设备配置；未选 / 已被删除时为 null */
  const selectedDevice = computed(() => devices.value.find((d) => d.id === deviceId.value) ?? null)
  /** 所选设备的协议名；未选设备时为空串 */
  const protocol = computed(() => selectedDevice.value?.protocol ?? '')
  /** 所选协议的能力声明；元数据缺失（未加载 / 未知协议 / 加载失败）时为 null */
  const caps = computed(() => capsOf(protocol.value))

  return { selectedDevice, protocol, caps, capsLoaded: loaded, capsFailed: failed }
}
