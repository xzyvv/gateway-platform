/**
 * 接入工作台（Wizard.vue）的共享类型。
 *
 * 工作台主组件持有全部表单状态与分段编排，
 * 各段子组件只通过 v-model / props / emits 与主组件通信，
 * 因此这些表单模型集中在本文件，避免每个子组件各写一份形状相同的 interface。
 */
import type { QuickBusInput } from '@/composables/devices/useDevices/options'

/** 就地新建总线的表单模型（总线段）：与 QuickBusForm / useQuickBusCreate 同一份输入形状 */
export type NewBusForm = QuickBusInput

/**
 * 单个点位的采集验证结果（附加区）。
 *
 * 字段与 `utils/device/pointReadResult` 的统一视图对齐：成功看数值/质量/读取时间，
 * 失败看原因原文与处置建议，避免同一动作在验证表里只剩一列「数值」承载两种含义。
 */
export interface ReadResult {
  name: string
  id: string
  ok: boolean
  /** 读取到的数值文本；失败时为 '—' */
  value: string
  /** 后端质量码原文；未给质量时为空串（文案与徽章色由统一口径现算） */
  quality: string
  /** 本次读取时间（HH:mm:ss） */
  readAt: string
  /** 失败原因（后端原文）；成功时为空串 */
  reason: string
  /** 失败时的处置建议；成功时为空串 */
  advice: string
}

/** 本轮采集验证的抽样/分批进度（附加区） */
export interface VerifyProgress {
  /** 计划读取的点位数（抽样后 <= 原始点位数） */
  total: number
  /** 已完成的读取数（含成功与失败） */
  completed: number
  /** 当前批次，从 1 开始；未开始时为 0 */
  batchIndex: number
  /** 总批次数 */
  batchCount: number
  /** 原始点位总数 */
  pointCount: number
  /** 因超过上限而未读取的点位数 */
  omittedCount: number
  /** 本轮是否进行了抽样 */
  sampled: boolean
}
