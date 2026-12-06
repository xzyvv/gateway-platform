/**
 * 全局会话条的路由显隐与字段裁剪（单一事实源）。
 *
 * 为什么不是「所有页面都显示」：
 * - 总览 / 上行 / 系统设置没有单一操作对象，硬塞设备选择只会增加噪声；
 * - 设备 / 点位 / 历史 / 质量页的 bus/device/point 是**列表筛选条件**，
 *   允许为空表示「全部」，与会话目标（必须选中一个对象）语义不同；
 * - 报文捕获同样如此：它的 bus/device 是结果过滤器；
 * - 历史、质量、日志支持多对象查询，空条件不是“当前目标”；
 * - 批量命令需要多选点位，也不能被压缩成一个单目标会话。
 *
 * 因此这里只登记“单个对象是后续动作必要输入”的页面。新增路由时必须先确认
 * 页面动作语义，不得为了统一外观把列表筛选接到 useObjectSession，也不得在
 * 筛选为空时自动选择第一台设备/第一个点位。允许清空的会话下拉只表示“尚未
 * 选择操作目标”，不表示列表中的“全部”。
 *
 * 字段按页面动作裁剪，避免显示与当前任务无关的下拉：
 * - 协议调试台（扫描 / 报文编辑 / 单步）：总线；
 * - 寄存器扫描页内的「地址占用」：总线 + 从站在页内，全局条只给总线；
 * - 点位读写 / 采集诊断：设备 + 点位（设备决定点位，总线由设备推导，无需重复选择）。
 */
import type { RouteLocationNormalized } from 'vue-router'

export interface SessionVisibility {
  show: boolean
  bus: boolean
  device: boolean
  point: boolean
}

const HIDDEN: SessionVisibility = { show: false, bus: false, device: false, point: false }

export function sessionBarVisibility(route: RouteLocationNormalized): SessionVisibility {
  const name = route.name ? String(route.name) : ''

  if (name === 'OpsHub' && route.query.tab === 'task-diagnosis') {
    return { show: true, bus: false, device: true, point: true }
  }

  if (name === 'ProtocolConsoleHub') {
    // 报文捕获的 bus/device 是结果过滤器，保留页内 FilterToolbar，不显示全局条；
    // 调试向导自带目标选择（含从站等上下文），避免双总线选择。
    const tab = typeof route.query.tab === 'string' ? route.query.tab : 'register-scan'
    if (tab === 'packet-capture' || tab === 'debug-wizard') return HIDDEN
    // tester 的 sub=batch-command 是多目标批量选择，不使用单对象会话。
    if (tab === 'tester') {
      if (route.query.sub === 'batch-command') return HIDDEN
      return { show: true, bus: false, device: true, point: true }
    }
    // 其余调试动作以总线为单位；设备/点位并非必要输入，不展示。
    return { show: true, bus: true, device: false, point: false }
  }

  return HIDDEN
}
