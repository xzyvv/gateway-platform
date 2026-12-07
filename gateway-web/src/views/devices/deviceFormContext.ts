/**
 * 设备表单上下文
 *
 * 设备表单原内联在 DeviceList.vue 的 el-dialog 里。为了让同一份表单既能放在
 * 弹窗（窄屏）又能放进右侧检查器（宽屏），把它抽成 DeviceForm.vue。
 * 表单模型、校验实例和选项仍归 useDevices / DeviceList 所有，这里用 provide/inject
 * 下发给表单体——与点位表单（pointFormContext）同一套做法，避免 v-model 改 props。
 */
import type { InjectionKey, Ref } from 'vue'
import type { FormInstance, FormRules } from 'element-plus'
import type { BusOption } from '@/components/industrial/BusSelect.vue'
import type { DeviceTemplate } from '@/api/acquisition/templates'
import type { DeviceFormModel } from '@/composables/devices/useDevices'

export interface DeviceFormContext {
  form: DeviceFormModel
  formRef: Ref<FormInstance | undefined>
  rules: FormRules
  templates: Ref<DeviceTemplate[]>
  templatesLoading: Ref<boolean>
  templateLoadError: Ref<string>
  /** 就地新增模板成功后重新拉取选项 */
  reloadTemplates: () => Promise<void>
  busSelectOptions: Ref<BusOption[]>
  busesLoading: Ref<boolean>
  busLoadError: Ref<string>
  /** 就地新增总线成功后重新拉取选项 */
  reloadBuses: () => Promise<void>
  protocolLabel: Record<string, string>
  protocolAddressPlaceholder: (protocol: string) => string
  applyTemplateProtocol: (templateName: string) => void
}

export const deviceFormContextKey: InjectionKey<DeviceFormContext> = Symbol('deviceFormContext')
