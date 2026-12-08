/**
 * 「读一次」结果的统一呈现：当前值 / 质量 / 读取时间 / 失败原因 / 失败时的处置建议。
 *
 * 为什么需要它：同一个「读一次」动作在接入工作台、点位清单、验证采集、点位读写、
 * 连接测试五处各有入口，此前各写一套反馈——成功有的只给数值、有的给数值+耗时，
 * 失败有的只回后端原文、有的套一层通用错误提示，现场要学 5 套。这里只收敛
 * **呈现与建议**，触发逻辑（谁发请求、读几个、怎么分批）仍归各页面。
 *
 * 建议映射的依据全部来自后端真实返回，不臆造错误码：
 * - 协议层失败：`GET /api/points/:id/read` 200 + `{ status:'error', error, quality }`，
 *   `error` 是 `CollectorError` 的 Display 文案（见 gateway-core
 *   `south/protocol/mod.rs` 的 `#[error(...)]`），`quality` 是 `to_quality()`；
 * - 传输层失败：请求被 axios 拦截器 reject，`error` 是归一化后的 HTTP 文案
 *   （点位不存在 / 总线无采集器都是 404，文案见 `points/handlers/mod.rs`）。
 *
 * 与 `utils/error/diagHints.ts` 的分工：后者是**通用动作**错误串的可操作化映射
 * （保存 / 删除 / 建总线…），本模块只管**读一次**这一件事，规则按后端读链路的
 * 失败变体写，两者不互相覆盖，也不要在页面里再手写第二份读失败建议表。
 */
import type { RouteLocationRaw } from 'vue-router'
import { formatClock } from '@/utils/time/datetime'
import { qualityText } from '@/utils/ui/qualityLabels'
import { qualityTagType, type TagType } from '@/utils/ui/statusType'
import { busConfigSectionLink, diagnosisLink, onboardingLink, pointsLink } from '@/router/links'

/**
 * 一次读点的原始返回（协议失败与成功同形）。
 *
 * 用结构化类型而不是直接依赖 `PointReadOutcome`：连接测试页拿的是
 * `readPointNow` 的裸响应，两边字段同形，共享同一份判定与文案。
 * `ok` 可选——`useReadPointNow` 的 outcome 已带权威判定，直接沿用，
 * 避免同一个失败被两处口径各判一次。
 */
export interface PointReadSource {
  /** 权威成败判定（`PointReadOutcome.ok`）；缺省时按 status + value 现算 */
  ok?: boolean
  /** 后端状态词：ok / error；传输失败时为空或缺省 */
  status?: string
  value?: number | null
  /** 失败原因原文；成功时缺省 */
  error?: string
  /** 后端质量码（good / uncertain / bad / stale，含首字母大写变体） */
  quality?: unknown
}

/** 处置建议指向的既有入口：只给构造器，不手写路径。 */
export interface PointReadAdviceLink {
  label: string
  to: RouteLocationRaw
}

export interface PointReadView {
  /** 是否读到有效值（status=ok 且有值） */
  ok: boolean
  /** 数值文本；失败时为 '—' */
  valueText: string
  /** 后端质量码原文（good / uncertain / bad / stale…）；未给质量时为空串 */
  qualityCode: string
  /** 质量文案（统一口径）；后端未给质量时为空串 */
  qualityText: string
  /** 质量徽章色 */
  qualityTagType: TagType
  /** 本次读取时间（HH:mm:ss，24 小时制） */
  readAt: string
  /** 失败原因（后端原文，缺失时给状态词兜底）；成功时为空串 */
  reason: string
  /** 失败时的处置建议（短句，指向下一步）；成功时为空串 */
  advice: string
  /** 建议指向的既有入口；无对应入口时为 undefined */
  adviceLink?: PointReadAdviceLink
}

interface AdviceRule {
  /** 小写子串，命中即返回；顺序即优先级 */
  match: string
  advice: string
  link?: PointReadAdviceLink
}

/**
 * 读失败 → 处置建议。顺序敏感：更具体的变体必须排在前面
 * （`bus busy: enqueue timeout` 必须先于 `timeout`；`collector for bus` 必须先于 `not found`）。
 */
const ADVICE_RULES: AdviceRule[] = [
  // —— 查不到点位 / 总线没有采集器（HTTP 404）——
  {
    match: 'collector for bus',
    advice: '该总线没有运行中的采集器：请确认总线已启用且已挂载设备',
    link: { label: '运行参数 › 总线', to: busConfigSectionLink() },
  },
  {
    match: 'not found',
    advice: '点位不存在，可能已被删除：请到「点位管理」核对该点位',
    link: { label: '点位管理', to: pointsLink() },
  },

  // —— 从站 / 链路 ——
  {
    match: 'bus busy',
    advice: '总线排队超时（请求未发出）：请降低采集频率或暂停采集后重试',
  },
  {
    match: 'bus closed',
    advice: '总线已关闭：请确认总线已启用、端口未被其他程序占用',
    link: { label: '运行参数 › 总线', to: busConfigSectionLink() },
  },
  {
    match: 'no reply from device',
    advice: '从站无响应：请检查总线接线与从站地址',
    link: { label: '快速接入 › 总线', to: onboardingLink() },
  },
  {
    match: '无响应',
    advice: '从站无响应：请检查总线接线与从站地址',
    link: { label: '快速接入 › 总线', to: onboardingLink() },
  },
  {
    match: 'no response',
    advice: '从站无响应：请检查总线接线与从站地址',
    link: { label: '快速接入 › 总线', to: onboardingLink() },
  },
  {
    match: 'collector read timeout',
    advice: '读取超时：请检查总线超时与重试参数',
    link: { label: '快速接入 › 总线', to: onboardingLink() },
  },
  {
    match: 'timed out',
    advice: '读取超时：请检查总线超时与重试参数',
    link: { label: '快速接入 › 总线', to: onboardingLink() },
  },
  {
    match: 'timeout',
    advice: '读取超时：请检查总线超时与重试参数',
    link: { label: '快速接入 › 总线', to: onboardingLink() },
  },
  {
    match: '超时',
    advice: '读取超时：请检查总线超时与重试参数',
    link: { label: '快速接入 › 总线', to: onboardingLink() },
  },
  {
    match: 'io error',
    advice: '链路 IO 错误：请检查串口/网口接线与端口占用',
  },

  // —— 帧 / 解码 ——
  {
    match: 'checksum error',
    advice: '校验失败：请检查屏蔽线与接地，必要时降低波特率',
  },
  {
    match: 'crc',
    advice: '校验失败：请检查屏蔽线与接地，必要时降低波特率',
  },
  {
    match: 'invalid frame',
    advice: '解码异常：请检查数据类型与字节序',
  },
  {
    match: 'invalid bcd',
    advice: '解码异常：请检查数据类型与字节序',
  },

  // —— Modbus 异常码：按码给下一步，通用兜底放最后 ——
  {
    match: 'modbus exception 0x01',
    advice: '从站不支持该功能码：请核对点位功能码与设备手册',
  },
  {
    match: 'modbus exception 0x02',
    advice: '寄存器地址超出从站范围：请核对点位地址',
  },
  {
    match: 'modbus exception 0x03',
    advice: '数据值非法：请检查量程与换算参数',
  },
  {
    match: 'modbus exception',
    advice: '从站返回异常码：请对照设备手册核对功能码、地址与数据类型',
  },

  // —— 设备明确拒绝 / 配置 / 能力 ——
  {
    match: 'device rejected the request',
    advice: '设备明确拒绝该请求：请核对点位配置与设备手册',
  },
  {
    match: 'invalid config',
    advice: '点位配置非法：请到「点位管理」核对地址与数据类型',
    link: { label: '点位管理', to: pointsLink() },
  },
  {
    match: 'unsupported',
    advice: '当前协议不支持该操作：请核对协议能力',
  },

  // —— 后端说成功但没给值 ——
  {
    match: '采集返回 status=',
    advice: '后端未返回有效值：请查看采集诊断定位链路断点',
    link: { label: '采集诊断', to: diagnosisLink() },
  },
]

/** 无法判定失败类型时的唯一兜底：指向既有诊断入口，不编造具体原因。 */
const FALLBACK_ADVICE: AdviceRule = {
  match: '',
  advice: '无法判定失败类型：请查看采集诊断定位链路断点',
  link: { label: '采集诊断', to: diagnosisLink() },
}

/** 质量码归一化：后端可能是字符串，也可能在个别旧响应里是数字枚举。 */
function normalizeQuality(quality: unknown): string {
  if (typeof quality === 'string') return quality.trim()
  if (typeof quality === 'number' && Number.isFinite(quality)) return String(quality)
  return ''
}

/**
 * 把一次读点的原始返回收敛成统一视图。
 *
 * 判定口径与 `useReadPointNow` 一致：只有 `status === 'ok'` 且拿到数值才算成功，
 * 避免「后端已明确返回 error」被当成空值吞掉。
 */
export function toPointReadView(source: PointReadSource | null | undefined): PointReadView {
  const raw = source ?? {}
  const status = String(raw.status ?? '')
  const value = raw.value ?? null
  // outcome 已判定过就沿用；裸响应才按「status=ok 且有值」现算
  const ok = typeof raw.ok === 'boolean' ? raw.ok && value !== null : status === 'ok' && value !== null
  const quality = normalizeQuality(raw.quality)

  if (ok) {
    return {
      ok: true,
      valueText: String(value),
      qualityCode: quality,
      qualityText: quality ? qualityText(quality) : '',
      qualityTagType: quality ? qualityTagType(quality) : 'info',
      readAt: formatClock(),
      reason: '',
      advice: '',
    }
  }

  const reason = raw.error || (status ? `采集返回 status=${status}` : '')
  return {
    ok: false,
    valueText: '—',
    qualityCode: quality,
    qualityText: quality ? qualityText(quality) : '',
    qualityTagType: quality ? qualityTagType(quality) : 'info',
    readAt: formatClock(),
    reason,
    ...readAdvice(reason),
  }
}

/** 按失败原因取处置建议；命中不到任何已知变体时给「查看采集诊断」兜底。 */
export function readAdvice(reason: string): { advice: string; adviceLink?: PointReadAdviceLink } {
  const lower = (reason ?? '').toLowerCase()
  const hit = lower ? ADVICE_RULES.find((rule) => lower.includes(rule.match)) : undefined
  const rule = hit ?? FALLBACK_ADVICE
  return { advice: rule.advice, adviceLink: rule.link }
}

/** 成功提示（toast / 日志行）：数值 + 质量 + 读取时间，缺质量时省略该段。 */
export function pointReadSuccessText(label: string, view: PointReadView): string {
  const parts = [`点位 ${label} 当前值: ${view.valueText}`]
  if (view.qualityText) parts.push(`质量：${view.qualityText}`)
  parts.push(`读取于 ${view.readAt}`)
  return `${parts[0]}（${parts.slice(1).join('，')}）`
}

/** 失败提示（toast / 日志行）：原因原文 + 处置建议；原因为空时只给建议。 */
export function pointReadFailureText(label: string, view: PointReadView): string {
  const head = label ? `点位 ${label} 读取失败` : '读取失败'
  return view.reason ? `${head}：${view.reason}。${view.advice}` : `${head}。${view.advice}`
}
