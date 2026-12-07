/**
 * 单点（新增 / 编辑）表单上下文
 *
 * 背景：PointList.vue 原本把「点位清单」与「单点表单弹窗」写在同一个文件里，
 * 页面文件超过 500 行预算。拆分后表单体独立成 PointsFormBody.vue（壳层由 EditSurface 提供），
 * 但表单模型（reactive 对象）、校验规则、el-form 实例引用、提交/重置回调
 * 仍然归 composable（usePoints）与页面（PointList.vue）所有——
 * 这里定义一份显式的契约，把它们交给弹窗组件使用。
 *
 * 为什么用 provide/inject 而不是 props：
 * 表单模型是 reactive 对象，模板里有二十多处 `v-model="pointForm.xxx"`。
 * 走 props 下发会触发 `vue/no-mutating-props`（改 props 的深层字段同样算改 prop），
 * 而 provide/inject 共享**同一个** reactive 对象不受该规则约束，
 * 行为与拆分前完全一致（编译产物为 `_unref(pointForm).id = $event`）。
 *
 * 关键不变量：注入方拿到的是同一个 reactive 对象与同一个 Ref，
 * 因此 `pointFormRef` 仍能接住弹窗里 `<el-form ref="pointFormRef">` 的回写，
 * composable 的 `submitPoint()` → `pointFormRef.value?.validate()` 链路不断。
 */
import type { InjectionKey, Ref } from 'vue'
import type { FormInstance, FormRules } from 'element-plus'
import type { PointForm } from '@/composables/devices/usePoints'
import type { DialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'

export interface PointFormContext {
  /** 表单模型：composable 持有的 reactive 对象，弹窗直接 v-model 改字段 */
  pointForm: PointForm
  /** 校验规则（必填项 + CT/PT 变比 + 告警高低限交叉校验） */
  pointRules: FormRules
  /** el-form 实例：弹窗用 `ref="pointFormRef"` 回写，submitPoint 依赖它做校验 */
  pointFormRef: Ref<FormInstance | undefined>
  /** 新增 / 编辑 */
  formMode: Ref<'create' | 'edit'>
  /** 提交中（按钮 loading） */
  submitting: Ref<boolean>
  /** 弹窗可见性 */
  showForm: Ref<boolean>
  /** 当前选中设备名（全部设备视图为“全部设备”） */
  currentDeviceName: Ref<string>
  /** 表单实际所属设备名：编辑跨设备行时取该行设备 */
  formDeviceName?: Ref<string>
  /** 表单实际所属设备 ID：与 formDeviceName 同源，用于「修改设备总线」入口 */
  formDeviceId?: Ref<string>
  /**
   * 点位表单里「修改设备总线」的接管方。
   *
   * 总线与协议属于设备、点位只能继承，所以改总线必须改设备。页面提供该回调时表单给出
   * 就地入口（点位页开设备抽屉、工作台切到本页设备段），不再跳到设备清单；
   * 缺省时只显示继承说明。
   */
  requestDeviceBusEdit?: () => void
  /**
   * 设备总线 / 协议被就地改过后：按最新设备重刷当前表单的继承字段
   * （总线 / 协议 / 表计通信地址），不动用户已填内容。
   */
  refreshDeviceInheritance?: () => Promise<void>
  /** 当前总线的 CJT188 variant；undefined=配置未加载或总线未匹配，均按未知方言兼容 */
  currentBusVariant?: Ref<string | null | undefined>
  /** 北向上报周期（秒）：采集周期上界。读不到配置时弹窗退回兜底值 */
  northInterval?: Ref<number>
  /** 协议中文标签表 */
  protocolLabel: Record<string, string>
  /** 未保存修改守卫（X / ESC / 取消 + 路由级脏标记桥接） */
  formGuard: DialogDirtyGuard
  /** 提交表单；成功时返回刚保存的点位与会话标识，供“读取验证 / 查看历史”使用 */
  submitPoint: () => Promise<{ id: string; device: string; bus: string } | null>
  /** 重置表单（弹窗关闭时调用） */
  resetForm: () => void
}

/**
 * 注入键。
 *
 * 用 Symbol 而非字符串：避免与其它 provide/inject 撞名（本仓已有 hubTabLabelKey 先例）。
 */
export const pointFormContextKey: InjectionKey<PointFormContext> = Symbol('pointFormContext')
