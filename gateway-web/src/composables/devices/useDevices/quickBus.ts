/**
 * 「就地新建总线」的唯一实现（FE-06）。
 *
 * 设备表单、部署向导第 1 步、设备发现向导都需要在不离开当前流程的情况下补一条总线，
 * 过去三处各写一套表单 + 校验 + 提示，口径容易漂移。现在统一走这里：
 *   - 状态：quickBus（ref，宿主用 patchQuickBus 改字段，避免各处直接赋值）
 *   - 校验：端口非空 / 端口不重复 / 网络类协议必须给对端地址
 *   - 写入：appendQuickBus（GET 最新配置 → 追加 → 后端校验 → POST 热重载）
 *   - 成功返回端口名，由宿主决定刷新下拉并选中
 *
 * 表单 UI 由 components/industrial/QuickBusForm.vue 统一渲染，宿主不再各写一份。
 */
import { ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { appendQuickBus, busFrameText, quickBusNeedsEndpoint, type QuickBusInput } from './options'

export interface QuickBusCreateOptions {
  /** 写入失败时的处置建议（errorAction 第三参），各入口指向自己的精调页 */
  failureHint?: string
}

export function useQuickBusCreate(existingPorts: () => string[], options: QuickBusCreateOptions = {}) {
  const showQuickBus = ref(false)
  const addingBus = ref(false)
  const quickBus = ref<QuickBusInput>({
    port_name: '',
    baud_rate: 9600,
    protocol: 'modbus',
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    tcp_addr: '',
  })

  /** 局部改字段：宿主与 QuickBusForm 都走这里，不直接改 quickBus.value 的属性 */
  function patchQuickBus(patch: Partial<QuickBusInput>): void {
    quickBus.value = { ...quickBus.value, ...patch }
  }

  function openQuickBus(protocol?: string): void {
    // 协议尽量跟随当前设备，减少「建了 Modbus 总线却挂 DLT645 设备」的错配
    if (protocol) patchQuickBus({ protocol })
    showQuickBus.value = true
  }

  function cancelQuickBus(): void {
    showQuickBus.value = false
  }

  /**
   * 提交新建。
   * @returns 成功时返回端口名；失败/校验不通过返回空串
   */
  async function submitQuickBus(): Promise<string> {
    const port = quickBus.value.port_name.trim()
    if (!port) {
      ElMessage.warning('请先选择或输入串口端口')
      return ''
    }
    if (existingPorts().some((name) => name === port)) {
      ElMessage.warning(`端口 ${port} 已存在，直接在总线下拉中选择即可`)
      return ''
    }
    // 网络类协议没有对端地址建不出连接，提交前先拦住（后端 validate 也会报，但提示更晚）
    if (quickBusNeedsEndpoint(quickBus.value.protocol) && !quickBus.value.tcp_addr?.trim()) {
      ElMessage.warning('网络类协议必须填写对端地址（如 192.168.1.10:502）')
      return ''
    }
    addingBus.value = true
    try {
      await appendQuickBus({ ...quickBus.value, port_name: port })
      showQuickBus.value = false
      const frame = busFrameText(quickBus.value)
      ElMessage.success(
        frame
          ? `已新增总线 ${port}（帧格式 ${frame}），其余参数使用工业默认值`
          : `已新增总线 ${port}，其余参数使用工业默认值`,
      )
      return port
    } catch (e) {
      ElMessage.errorAction(e, '新增总线失败', options.failureHint)
      return ''
    } finally {
      addingBus.value = false
    }
  }

  return {
    showQuickBus,
    addingBus,
    quickBus,
    patchQuickBus,
    openQuickBus,
    cancelQuickBus,
    submitQuickBus,
  }
}
