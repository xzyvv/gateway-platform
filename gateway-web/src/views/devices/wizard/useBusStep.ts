/**
 * 部署向导 · 第 1 步（通信总线）的状态与真实接口调用。
 *
 * 拆出本 composable 的原因：总线列表的读取、新建总线的写入都是真实网关操作，
 * 与「渲染一个下拉框」耦合很重，留在页面里会让页面变成巨型文件。
 * 这里持有总线相关的全部响应式状态，并把状态与调用方（主组件）共享，
 * 主组件只负责把状态通过 v-model 传给子组件渲染。
 *
 * 「新建总线」的表单状态、校验与写入全部委托给 useQuickBusCreate（FE-06 单一实现），
 * 本文件只负责向导自己的两件事：读取总线列表、把新建成功的端口选为当前总线。
 *
 * 典型应用场景：部署向导的第 1 步（配置通信总线）。
 */
import { ref, computed } from 'vue'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import { getConfig } from '@/api/uplink/config'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { useQuickBusCreate } from '@/composables/devices/useDevices/quickBus'
import { updateBusParams, type BusParamsPatch } from '@/composables/devices/useDevices/options'
import type { BusConfig } from '@/api/types'

export function useBusStep() {
  const { showToast } = useErrorDisplay()
  /** 网关现有总线列表 */
  const buses = ref<BusConfig[]>([])
  /** 当前选中的总线端口名 */
  const busPick = ref('')

  const {
    showQuickBus: showNewBus,
    addingBus,
    quickBus: newBus,
    submitQuickBus,
  } = useQuickBusCreate(() => buses.value.map((b) => b.port_name))

  /** 当前选中的总线对象 */
  const selectedBus = computed(() => buses.value.find((b) => b.port_name === busPick.value))

  /** 读取网关总线配置；失败只提示不阻断 */
  async function loadBuses() {
    try {
      const cfg = await getConfig()
      buses.value = Array.isArray(cfg.buses) ? cfg.buses : []
      if (!busPick.value && buses.value[0]) busPick.value = buses.value[0].port_name
    } catch (e) {
      showToast(e, '加载总线配置失败')
    }
  }

  /** 新建一条总线并写入配置（追加后热重载），成功后自动选中 */
  async function addBus() {
    const port = await submitQuickBus()
    if (!port) return
    busPick.value = port
    await loadBuses()
  }

  /** 就地保存通信参数请求进行中 */
  const savingBusParams = ref(false)

  /**
   * 就地保存当前选中总线的参数（超时 / 重试 / 帧格式 / 对端地址 / 协议变体 / 采集调优）。
   *
   * 「运行参数 › 总线」与「运行参数 › 通信参数」都已改为只读展示：
   * 本页是总线参数的唯一可写入口，建完总线不必跳页再调参。
   * 保存成功后重新读取列表，让界面回到后端真实值（避免本地值与落盘值不一致）。
   */
  async function saveBusParams(patch: BusParamsPatch): Promise<boolean> {
    const port = busPick.value
    if (!port) return false
    savingBusParams.value = true
    try {
      await updateBusParams(port, patch)
      await loadBuses()
      ElMessage.success(`已更新总线 ${port} 的参数`)
      return true
    } catch (e) {
      // 不能再把人引到「运行参数 › 总线 / 通信参数」：那两页已只读，去了也改不了。
      ElMessage.errorAction(e, '保存总线参数失败', '参数未写入网关，请按提示修正后在本页重试（此处是唯一可写入口）')
      return false
    } finally {
      savingBusParams.value = false
    }
  }

  return {
    buses,
    busPick,
    showNewBus,
    addingBus,
    newBus,
    selectedBus,
    savingBusParams,
    loadBuses,
    addBus,
    saveBusParams,
  }
}
