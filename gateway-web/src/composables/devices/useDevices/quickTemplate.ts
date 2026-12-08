/**
 * 表单内「就地新建设备模板」的交互状态。
 *
 * 模板是后端硬约束（POST/PUT /api/devices 的 template 不能为空），模板库里没有合适
 * 的模板时，设备表单必须能就地补一个，否则用户只能跳到「设备管理 › 设备模板」再回来，
 * 打断「总线 → 设备 → 点位」的连续配置。
 *
 * 与 quickBus 同一套做法：这里只持有展开/提交状态与校验，真实写入走 saveTemplate，
 * 成功后由调用方重新加载模板下拉并选中返回的模板名。
 *
 * 草稿形状、点位行与提交体与「设备模板」页完全同源（见 templateDraft）：
 * 就地建模板时可以直接把点位一起配完，不必建完再回模板页补。
 */
import { reactive, ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { saveTemplate } from '@/api/acquisition/templates'
import {
  appendTemplatePoint,
  buildTemplatePayload,
  createBlankTemplateDraft,
  validateTemplateDraft,
  type TemplateDraft,
} from './templateDraft'

/** 就地新建模板的表单值：与模板页同一份草稿（默认不带点位行，可先建空模板） */
export type QuickTemplateInput = TemplateDraft

export function useQuickTemplateCreate(existingNames: () => string[]) {
  const showQuickTemplate = ref(false)
  const addingTemplate = ref(false)
  const quickTemplate = reactive<QuickTemplateInput>(createBlankTemplateDraft())

  function openQuickTemplate(protocol?: string): void {
    // 协议尽量跟随当前设备，减少「建了 Modbus 模板却挂 DLT645 设备」的错配
    Object.assign(quickTemplate, createBlankTemplateDraft())
    quickTemplate.protocol = protocol || 'modbus'
    quickTemplate.defaultInterval = 5
    showQuickTemplate.value = true
  }

  function cancelQuickTemplate(): void {
    showQuickTemplate.value = false
  }

  /** 追加一行点位（与模板页同一套默认地址递增） */
  function addQuickTemplatePoint(): void {
    appendTemplatePoint(quickTemplate)
  }

  function removeQuickTemplatePoint(index: number): void {
    quickTemplate.points.splice(index, 1)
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
    const invalid = validateTemplateDraft(quickTemplate)
    if (invalid) {
      ElMessage.warning(invalid)
      return ''
    }
    addingTemplate.value = true
    try {
      await saveTemplate(buildTemplatePayload(quickTemplate))
      showQuickTemplate.value = false
      const count = quickTemplate.points.length
      ElMessage.success(
        count
          ? `已创建模板「${name}」（含 ${count} 个点位）并自动选用`
          : `已创建模板「${name}」并自动选用，点位可稍后补充`,
      )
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
    addQuickTemplatePoint,
    removeQuickTemplatePoint,
    submitQuickTemplate,
  }
}
