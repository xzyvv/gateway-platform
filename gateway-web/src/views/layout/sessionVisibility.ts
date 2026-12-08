/**
 * 全局会话条的路由显隐、字段裁剪与读写模式（单一事实源）。
 *
 * 两种模式：
 *
 * 1. **可改选（readonly=false）**：页面的动作必须以「某个总线/设备/点位」为输入，
 *    用户在顶栏改选后动作目标跟着变。双向同步到地址栏（`useObjectSession`）。
 *    只登记「单个对象是后续动作必要输入」的页面：协议调试台（扫描 / 报文编辑 / 单步）、
 *    点位读写、采集诊断。
 *
 * 2. **只读展示（readonly=true）**：页面的 bus/device/point 是**列表筛选条件**，
 *    允许为空表示「全部」，与会话目标（必须选中一个对象）语义不同；历史、质量还支持
 *    多对象查询。这几页显示会话条只是为了让人看见「当前调试目标是哪个」，
 *    因此**不提供改选控件、也不把会话键写进本页地址栏**：
 *    - 写地址栏会让本页的 `action=edit` 深链（设备清单 / 点位清单读裸 `device` / `point`）
 *      定位到与会话无关的对象，等于把「全部」悄悄改成某一条；
 *    - 历史页的 `fpoint` / `point_id` 是它自己的点位契约，不应被会话值顶掉。
 *    只读条在没有任何已选目标时整条不渲染，避免「空 = 全部」被读成「目标为空」。
 *
 * 新增路由时必须先确认页面动作语义：不得为了统一外观把列表筛选接到 useObjectSession，
 * 也不得在筛选为空时自动选择第一台设备/第一个点位。
 *
 * 字段按页面动作裁剪，避免显示与当前任务无关的目标：
 * - 协议调试台（扫描 / 报文编辑 / 单步）：总线；
 * - 报文页签的「捕获」分段：结果过滤器语义，整条隐藏；
 * - 寄存器扫描页内的「地址占用」：总线 + 从站在页内，全局条只给总线；
 * - 点位读写 / 采集诊断：设备 + 点位（设备决定点位，总线由设备推导，无需重复选择）；
 * - 设备清单：总线 + 设备；点位清单 / 历史 / 质量：设备 + 点位。
 */
import type { RouteLocationNormalized } from 'vue-router'

export interface SessionVisibility {
  show: boolean
  /** true = 只读展示已选目标（不改选、不写地址栏）；false = 可改选并双向同步地址栏 */
  readonly: boolean
  bus: boolean
  device: boolean
  point: boolean
}

const HIDDEN: SessionVisibility = { show: false, readonly: false, bus: false, device: false, point: false }

function tabOf(route: RouteLocationNormalized): string {
  return typeof route.query.tab === 'string' ? route.query.tab : ''
}

export function sessionBarVisibility(route: RouteLocationNormalized): SessionVisibility {
  const name = route.name ? String(route.name) : ''
  const tab = tabOf(route)

  if (name === 'OpsHub' && tab === 'task-diagnosis') {
    return { show: true, readonly: false, bus: false, device: true, point: true }
  }

  // 连通与探测页：连接测试逐设备执行，不需要会话目标；探测两段以总线为单位
  // （参数探测的目标设备由页内下拉选择），沿用原「采集调试 › 从站探测」的字段裁剪。
  if (name === 'OpsHub' && tab === 'connection-test') {
    const sub = typeof route.query.sub === 'string' ? route.query.sub : ''
    if (sub === 'slave-scan' || sub === 'auto-detect') {
      return { show: true, readonly: false, bus: true, device: false, point: false }
    }
    return HIDDEN
  }

  if (name === 'ProtocolConsoleHub') {
    // 报文捕获的 bus/device 是结果过滤器，保留页内 FilterToolbar，不显示全局条；
    // 调试向导自带目标选择（含从站等上下文），避免双总线选择。
    if (tab === 'debug-wizard') return HIDDEN
    // 报文三段合并为 `packet` 页签后按分段判：捕获段是结果过滤器（隐藏），
    // 编辑 / 单步按总线动作（显示总线）。旧 ?tab=packet-* 深链在 HubShell 转写前也按分段处理。
    if (tab === 'packet' || tab === 'packet-capture' || tab === 'packet-editor' || tab === 'step-debug') {
      const sub = typeof route.query.sub === 'string' ? route.query.sub : ''
      const segment = tab === 'packet' ? (sub || 'packet-capture') : tab
      if (segment === 'packet-capture') return HIDDEN
      return { show: true, readonly: false, bus: true, device: false, point: false }
    }
    // tester 的 sub=batch-command 是多目标批量选择，不使用单对象会话。
    if (tab === 'tester') {
      if (route.query.sub === 'batch-command') return HIDDEN
      return { show: true, readonly: false, bus: false, device: true, point: true }
    }
    // 其余调试动作以总线为单位；设备/点位并非必要输入，不展示。
    return { show: true, readonly: false, bus: true, device: false, point: false }
  }

  // 以下是「列表筛选 / 多对象查询」页：只读展示已选会话目标，不改选、不写地址栏。
  if (name === 'DeviceHub' && (tab === 'devices' || tab === 'health-score')) {
    return { show: true, readonly: true, bus: true, device: true, point: false }
  }
  // 接入工作台：页内自带总线 / 设备 / 点位选择，不再给第二套改选控件；
  // 只读条用来确认「这里选的对象已成为全局会话目标」，工作台自己写共享单例。
  if (name === 'DeviceHub' && tab === 'quick-setup') {
    return { show: true, readonly: true, bus: true, device: true, point: true }
  }
  if (name === 'PointHub' && (tab === 'points' || tab === 'point-trash')) {
    return { show: true, readonly: true, bus: false, device: true, point: true }
  }
  if (name === 'DataPipelineHub' && (tab === 'history' || tab === 'data-quality')) {
    return { show: true, readonly: true, bus: false, device: true, point: true }
  }

  return HIDDEN
}
