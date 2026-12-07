/**
 * 表单内「就地新建设备模板」的交互状态。
 *
 * 模板是后端硬约束（POST/PUT /api/devices 的 template 不能为空），模板库里没有合适
 * 的模板时，设备表单必须能就地补一个，否则用户只能跳到「设备管理 › 设备模板」再回来，
 * 打断「总线 → 设备 → 点位」的连续配置。
 *
 * 与 quickBus 同一套做法：这里只持有展开/提交状态与校验，真实写入走 saveTemplate，
 * 成功后由调用方重新加载模板下拉并选中返回的模板名。
 */
import { reactive, ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { saveTemplate } from '@/api/acquisition/templates'

/** 就地新建模板的最小输入；点位清单留空，后续在「点位管理」补充 */
export interface QuickTemplateInput {
  name: string
  protocol: string
  /** 默认采集周期（秒）；设备未覆盖时用它 */
  interval: number
}

export function useQuickTemplateCreate(existingNames: () => string[]) {
  const showQuickTemplate = ref(false)
  const addingTemplate = ref(false)
  const quickTemplate = reactive<QuickTemplateInput>({
    name: '',
    protocol: 'modbus',
    interval: 5,
  })

  function openQuickTemplate(protocol?: string): void {
    // 协议尽量跟随当前设备，减少「建了 Modbus 模板却挂 DLT645 设备」的错配
    quickTemplate.name = ''
    quickTemplate.protocol = protocol || 'modbus'
    quickTemplate.interval = 5
    showQuickTemplate.value = true
  }

  function cancelQuickTemplate(): void {
    showQuickTemplate.value = false
  }

  /**
   * 提交新建。
   * @returns 成功时返回模板名；失败/校验不通过返回空串
   */
  async function submitQuickTemplate(): Promise<string> {
    const name = quickTemplate.name.trim()
    if (!name) {
      ElMessage.warning('请填写模板名称')
      return ''
    }
    if (existingNames().some((item) => item === name)) {
      ElMessage.warning(`模板「${name}」已存在，直接在上方选择它即可`)
      return ''
    }
    addingTemplate.value = true
    try {
      await saveTemplate({
        name,
        vendor: '',
        model: '',
        protocol: quickTemplate.protocol,
        default_interval: quickTemplate.interval,
        points: [],
      })
      showQuickTemplate.value = false
      ElMessage.success(`已创建模板「${name}」并自动选用，点位可到「点位管理」补充`)
      return name
    } catch (e) {
      ElMessage.errorAction(e, '创建模板失败')
      return ''
    } finally {
      addingTemplate.value = false
    }
  }

  return {
    showQuickTemplate,
    addingTemplate,
    quickTemplate,
    openQuickTemplate,
    cancelQuickTemplate,
    submitQuickTemplate,
  }
}
