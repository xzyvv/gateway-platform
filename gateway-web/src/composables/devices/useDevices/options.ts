/**
 * 设备表单的关联选项加载（模板 / 总线）
 *
 * 设备表单里的「模板」和「总线」都不是自由文本，而是从网关已有配置里选的：
 * 模板来自 /api/templates，总线来自 /api/config 的 buses。
 * 写错名字后端也能建出记录，但永远采不到数据，所以这里强制走下拉。
 */
import { listTemplates } from '@/api/acquisition/templates'
import { getConfig, postConfig, validateConfigDraft } from '@/api/uplink/config'
import { extractErrorMessage } from '@/utils/error/errorHandler'
import { protocolDefaultTimeoutMs, protocolTransportOf } from '@/composables/devices/protocolMeta'
import type { BusConfig, DeviceConfig } from '@/api/types'
import type { DeviceState } from './types'

/** 就地新建总线的最小输入；其余串口参数按工业默认值补齐 */
export interface QuickBusInput {
  port_name: string
  baud_rate: number
  protocol: string
  /** 网络类协议的对端地址（host:port）；串行协议忽略该字段 */
  tcp_addr?: string
}

/** 该协议的总线是否必须给出对端地址（网络类协议没有端点建不出连接） */
export function quickBusNeedsEndpoint(protocol: string): boolean {
  return protocolTransportOf(protocol) === 'tcp'
}

/**
 * 与部署向导、设备发现共用同一份默认总线参数，避免三个入口各写一套。
 *
 * 按协议链路形态门控：网络类协议写 `tcp_addr`（后端据此建 TCP 连接），串行协议
 * 恒为 null——否则会建出一条「协议是网络类却没有端点」的总线，运行时静默连不上。
 */
export function buildQuickBus(input: QuickBusInput): BusConfig {
  return {
    port_name: input.port_name.trim(),
    baud_rate: input.baud_rate,
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    timeout_ms: protocolDefaultTimeoutMs(input.protocol),
    protocol: input.protocol,
    retry_count: 2,
    retry_delay_ms: 200,
    de_pin: null,
    modbus_mode: 'rtu',
    dlt645_version: '2007',
    variant: null,
    asdu_addr_len: null,
    opcua: null,
    tcp_addr: quickBusNeedsEndpoint(input.protocol) ? (input.tcp_addr?.trim() || null) : null,
    tcp_concurrent: null,
    channel_capacity: 128,
    reconnect_backoff: { seconds: [1, 2, 5, 10, 30], jitter_ratio: 0.2 },
  } as BusConfig
}

/**
 * 追加一条总线并保存/热重载。
 *
 * 调用方负责端口 trim、重复校验与错误提示；这里只保证「基于最新 GET 的 buses
 * 追加后整体 POST」，不把旧列表直接覆盖回去。
 *
 * 提交前先走 `POST /api/config/validate`（校验规则单一来源在后端）：存在 error 级
 * 问题就不落盘，避免把非法总线写进运行配置后才发现（例如端点格式错误、端口重复）。
 */
export async function appendQuickBus(input: QuickBusInput): Promise<BusConfig[]> {
  const cfg = await getConfig()
  const list: BusConfig[] = Array.isArray(cfg.buses) ? [...cfg.buses] : []
  list.push(buildQuickBus(input))
  const next = { ...cfg, buses: list }
  const report = await validateConfigDraft(next)
  const errors = (report?.issues ?? []).filter((issue) => issue.level === 'error')
  if (errors.length > 0) {
    throw new Error(errors.map((issue) => issue.message).join('；'))
  }
  await postConfig(next)
  return list
}

/**
 * 总线级通信参数（超时 / 重试次数 / 重试间隔）。
 *
 * 与「运行参数 › 通信参数」是同一组字段：就地改与跳页改最终写的是同一条总线，
 * 区别只在入口，不存在两套口径。
 */
export interface BusCommParams {
  timeout_ms: number
  retry_count: number
  retry_delay_ms: number
}

/**
 * 就地更新一条已有总线的通信参数。
 *
 * 与 appendQuickBus 同口径：基于最新 GET 的配置改一条总线后整体 POST，
 * 提交前先走 `POST /api/config/validate`，避免把非法参数写进运行配置后才发现。
 * 端口不存在时抛错（总线可能已被其他会话删除），由调用方提示后刷新列表。
 */
export async function updateBusCommParams(portName: string, patch: BusCommParams): Promise<BusConfig[]> {
  const cfg = await getConfig()
  const list: BusConfig[] = Array.isArray(cfg.buses) ? cfg.buses : []
  if (!list.some((bus) => bus.port_name === portName)) {
    throw new Error(`总线 ${portName} 已不存在，请刷新后重试`)
  }
  const buses = list.map((bus) => (bus.port_name === portName
    ? { ...bus, timeout_ms: patch.timeout_ms, retry_count: patch.retry_count, retry_delay_ms: patch.retry_delay_ms }
    : bus))
  const next = { ...cfg, buses }
  const report = await validateConfigDraft(next)
  const errors = (report?.issues ?? []).filter((issue) => issue.level === 'error')
  if (errors.length > 0) {
    throw new Error(errors.map((issue) => issue.message).join('；'))
  }
  await postConfig(next)
  return buses
}

/**
 * 设备表单的模板 / 总线选项
 *
 * @param state 共享状态（templates / buses / form）
 */
export function createDeviceOptions(state: DeviceState) {
  /**
   * S3: 可选设备模板。此前「模板」是自由文本输入，placeholder 写的是**文件名**
   * （`dlt645_3phase_generic`），而后端按模板 `name` 查找（实际是中文显示名
   * `DLT645_三相电表通用`）——用户照着 placeholder 填必然失败，且失败发生在保存后。
   * 现改为下拉选择，直接展示后端模板库里的合法名称。
   */
  async function loadTemplates() {
    state.templatesLoading.value = true
    state.templateLoadError.value = ''
    try {
      state.templates.value = await listTemplates()
      if (!state.templates.value.length) {
        state.templateLoadError.value = '网关未加载到任何设备模板，请检查模板目录后重启网关'
      }
    } catch (e) {
      state.templateLoadError.value = extractErrorMessage(e)
    } finally {
      state.templatesLoading.value = false
    }
  }

  /**
   * N1: 可选总线。此前「总线」是自由文本框，写错名字仍能保存成功，
   * 后端按 bus 建不出采集器（只留一行 warn 日志），设备永远采不到数据。
   * 现改为从网关现有总线里选，列表来自 /api/config 的 buses。
   */
  async function loadBuses() {
    state.busesLoading.value = true
    state.busLoadError.value = ''
    try {
      const cfg = await getConfig()
      // 空总线列表不是加载错误：表单内提供就地新建入口，
      // 只有真正的请求失败才显示红色原因。
      state.buses.value = cfg.buses || []
    } catch (e) {
      state.busLoadError.value = extractErrorMessage(e)
    } finally {
      state.busesLoading.value = false
    }
  }

  /**
   * N2: 设备协议由模板决定，选择模板后自动带出并置只读。
   * 模板展开点位时用的是设备自身的 protocol，若与模板协议不一致，
   * 会按错误协议读寄存器（DLT645 表当 Modbus 读），整台设备全点位失败。
   */
  function applyTemplateProtocol(name: string) {
    const tpl = state.templates.value.find((t) => t.name === name)
    if (tpl?.protocol) state.form.protocol = tpl.protocol as DeviceConfig['protocol']
  }

  return { loadTemplates, loadBuses, applyTemplateProtocol }
}
