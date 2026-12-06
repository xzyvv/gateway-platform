/**
 * 表单内「就地新建总线」的交互状态。
 *
 * 设备表单、设备发现、部署向导都需要在不离开当前流程的情况下补一条总线。
 * 这里只持有展开/提交状态与校验；配置读取、追加、热重载走 appendQuickBus，
 * 成功后由调用方重新加载总线下拉并选中返回的端口名。
 */
import { reactive, ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { appendQuickBus, type QuickBusInput } from './options'
import { extractErrorReason } from '@/utils/error/errorHandler'

export function useQuickBusCreate(existingPorts: () => string[]) {
  const showQuickBus = ref(false)
  const addingBus = ref(false)
  const quickBus = reactive<QuickBusInput>({
    port_name: '',
    baud_rate: 9600,
    protocol: 'modbus',
  })

  function openQuickBus(protocol?: string): void {
    // 协议尽量跟随当前设备，减少「建了 Modbus 总线却挂 DLT645 设备」的错配
    if (protocol) quickBus.protocol = protocol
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
    const port = quickBus.port_name.trim()
    if (!port) {
      ElMessage.warning('请先选择或输入串口端口')
      return ''
    }
    if (existingPorts().some((name) => name === port)) {
      ElMessage.warning(`端口 ${port} 已存在，直接在总线下拉中选择即可`)
      return ''
    }
    addingBus.value = true
    try {
      await appendQuickBus({ ...quickBus, port_name: port })
      showQuickBus.value = false
      ElMessage.success(`已新增总线 ${port}，其余串口参数使用工业默认值`)
      return port
    } catch (e) {
      ElMessage.error(extractErrorReason(e, '新增总线失败'))
      return ''
    } finally {
      addingBus.value = false
    }
  }

  return {
    showQuickBus,
    addingBus,
    quickBus,
    openQuickBus,
    cancelQuickBus,
    submitQuickBus,
  }
}
