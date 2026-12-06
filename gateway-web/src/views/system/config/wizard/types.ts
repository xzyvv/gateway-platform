/**
 * 部署向导的共享类型。
 *
 * 向导主组件（Wizard.vue）持有全部表单状态与流程编排，
 * 各步骤子组件只通过 v-model / props / emits 与主组件通信，
 * 因此这些表单模型集中在本文件，避免每个子组件各写一份形状相同的 interface。
 */

/** 向导步骤元信息：步骤条与卡片标题共用 */
export interface WizardStepMeta {
  title: string
  desc: string
}

/** 就地新建总线的表单模型（第 1 步） */
export interface NewBusForm {
  port_name: string
  baud_rate: number
  protocol: string
}

/** 设备表单模型（第 2 步）：名称 / 从站地址 / 设备模板 */
export interface DeviceFormModel {
  name: string
  slaveId: number
  /** 非 Modbus 的设备地址（DLT645 表号 / CJT188 地址等）；为空时回退 slaveId 字符串 */
  address?: string
  template: string
  /** create=新建设备；existing=复用网关中已有设备（无需设备写权限） */
  source?: 'create' | 'existing'
  existingId?: string
}

/** 手动补录点位的表单模型（第 3 步） */
export interface ManualPointForm {
  name: string
  /**
   * 5 位 Modbus 展示地址（区段首位 + 1 基序号），如 `40001`。
   *
   * 不能直接拿它当偏移用：采集按 `address_num`（0 基）+ `function_code` 寻址，
   * 两者必须由 `parseModbusAddress` 从这串地址推导，否则填的地址与实际读取不符。
   */
  address: string
  /** DLT645/CJT188 的数据标识；其它协议为空，不写入该字段。 */
  dataId: string
  dataType: string
}

/** 上行转发（MQTT 主通道）表单模型（第 4 步） */
export interface UplinkFormModel {
  enabled: boolean
  broker: string
  topic: string
  publishInterval: number
  qos: number
}

/** 就地新建设备模板的表单模型（第 2 步弹出的对话框） */
export interface NewTemplateForm {
  name: string
  protocol: string
  interval: number
}

/** 单个点位的采集验证结果（第 5 步） */
export interface ReadResult {
  name: string
  id: string
  ok: boolean
  value: string
}

/** 本轮采集验证的抽样/分批进度（第 5 步） */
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
