/**
 * 接入工作台（Wizard.vue）的共享类型。
 *
 * 工作台主组件持有全部表单状态与分段编排，
 * 各段子组件只通过 v-model / props / emits 与主组件通信，
 * 因此这些表单模型集中在本文件，避免每个子组件各写一份形状相同的 interface。
 */

/** 就地新建总线的表单模型（总线段） */
export interface NewBusForm {
  port_name: string
  baud_rate: number
  protocol: string
  /** 网络类协议的对端地址（host:port）；串行协议留空 */
  tcp_addr?: string
}

/** 上行转发（MQTT 主通道）表单模型（附加区） */
export interface UplinkFormModel {
  enabled: boolean
  broker: string
  topic: string
  publishInterval: number
  qos: number
}

/** 单个点位的采集验证结果（附加区） */
export interface ReadResult {
  name: string
  id: string
  ok: boolean
  value: string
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
