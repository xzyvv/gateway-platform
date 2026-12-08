/**
 * 数据质量 API
 *
 * 路由：
 * - GET /api/devices/point-quality       -> listPointQuality
 * - GET /api/devices/point-quality/stats -> getQualityStats
 *
 * 质量规则（QualityRule）落库到网关（/api/quality/rules），写成功后由网关安装到
 * 处理管道真实执行 range/rate/nan；后端不可用时回退 localStorage 并标记来源为 local。
 */
import { request } from '../index'
import { scopedGet, scopedSet } from '../../utils/storage/gatewayStorage'
import { QUALITY_TEXT } from '../../utils/ui/qualityLabels'
import { qualityTagType } from '../../utils/ui/statusType'
import type { PointQuality as PointQualityRaw } from '../generated/PointQuality'
import type { QualityStats as QualityStatsRaw } from '../generated/QualityStats'
import type { PointBackoff as PointBackoffRaw } from '../generated/PointBackoff'

export type Quality = 'good' | 'bad' | 'uncertain' | 'old'

/** 文案统一取自 utils/qualityLabels 单一来源，本页 key 域为小写 good/bad/uncertain/old */
export const QUALITY_LABEL: Record<Quality, string> = {
  good: QUALITY_TEXT.good, bad: QUALITY_TEXT.bad, uncertain: QUALITY_TEXT.uncertain, old: QUALITY_TEXT.old,
}

/** 取色统一委托 statusType 本源：old 与 stale 同为「过期」，二者必须同色（warning） */
export const QUALITY_COLOR: Record<Quality, string> = {
  good: qualityTagType('good'), bad: qualityTagType('bad'),
  uncertain: qualityTagType('uncertain'), old: qualityTagType('old'),
}

/**
 * 视图类型从 ts-rs generated 契约派生（DD: 契约直用）：
 * 字段名以 generated 为真源，后端加/删/改字段会立即在本文件类型检查中暴露。
 * 仅覆盖两处前端视图差异——u64 在 JSON 里是 number（ts-rs 标 bigint）、
 * quality 收窄为本页字面量联合；运行时行为不变。
 */
export type PointQuality = Omit<PointQualityRaw, 'quality' | 'last_update_at'> & {
  quality: Quality
  last_update_at: number
}

// 字段与 generated 完全一致，直接复用契约类型
export type QualityStats = QualityStatsRaw

export function listPointQuality(): Promise<PointQuality[]> {
  return request<PointQuality[]>({ url: '/api/devices/point-quality', method: 'GET' })
}

export function getQualityStats(): Promise<QualityStats> {
  return request<QualityStats>({ url: '/api/devices/point-quality/stats', method: 'GET' })
}

// ===== 采集退避状态（GET /api/devices/backoff）=====

/**
 * 视图类型从 generated/PointBackoff 派生：字段名以契约为真源，
 * 仅把 ts-rs 的 bigint 毫秒字段收窄为 number、quality 收窄为本页字面量联合。
 */
export type PointBackoff = Omit<
  PointBackoffRaw,
  'base_interval_ms' | 'current_interval_ms' | 'last_good_ts' | 'quality'
> & {
  /** 配置的基础采集间隔（毫秒） */
  base_interval_ms: number
  /** 当前实际采集间隔（退避时放大，毫秒） */
  current_interval_ms: number
  /** 上次成功时间戳（毫秒，0 表示从未成功） */
  last_good_ts: number
  quality: Quality
}

export function listPointBackoff(): Promise<PointBackoff[]> {
  return request<PointBackoff[]>({ url: '/api/devices/backoff', method: 'GET' })
}

// ===== 质量规则（远端优先 + 本地回退）=====

export interface QualityRule {
  id: string
  name: string
  /**
   * 检查条件。只有 range / rate / nan 会被处理管道真正执行；
   * `stale`（超时未更新）由调度器的连续失败/退避机制判定，不是可配置规则。
   * 历史数据里可能仍存在 condition=stale 的规则，但不会生效。
   */
  condition: 'range' | 'rate' | 'nan'
  min?: number
  max?: number
  maxRate?: number
  resultQuality: Quality
  enabled: boolean
}

/**
 * 规则数据来源：
 * - remote：已落库网关（写接口成功后规则会安装到处理管道，range/rate/nan 真实执行）
 * - local：读取远端失败（离线 / 老版本）时展示的浏览器 localStorage **只读缓存**
 *
 * 写操作（新增 / 更新 / 删除）**只走网关**：远端失败一律抛错，绝不回退写本地。
 * 回退写本地会让「已删除 / 已停用」在界面上成立、而网关仍在执行旧规则——
 * 属于静默假成功（E1）。localStorage 因此只可能是「最近一次成功读取的快照」。
 */
export type QualityRulesSource = 'remote' | 'local'

const RULES_KEY = 'data_quality_rules'
const RULES_URL = '/api/quality/rules'
const DEFAULT_RULES: QualityRule[] = [
  { id: 'q1', name: '超量程标记 Bad', condition: 'range', min: -100, max: 9999, resultQuality: 'bad', enabled: true },
  { id: 'q2', name: '突变标记 Uncertain', condition: 'rate', maxRate: 100, resultQuality: 'uncertain', enabled: true },
]

/** 最近一次操作实际使用的数据来源（页面据此显示「远端已落库 / 仅本机」） */
let rulesSource: QualityRulesSource = 'local'

export function qualityRulesSource(): QualityRulesSource {
  return rulesSource
}

function loadRules(): QualityRule[] {
  try {
    // #6: 按激活网关隔离，避免多网关切换时质量规则串台
    const raw = scopedGet(RULES_KEY)
    return raw ? JSON.parse(raw) : DEFAULT_RULES
  } catch { return DEFAULT_RULES }
}
function saveRules(rules: QualityRule[]) {
  scopedSet(RULES_KEY, JSON.stringify(rules))
}

/** 读取远端规则；非数组响应视为失败，交给本地回退 */
async function fetchRemoteRules(): Promise<QualityRule[]> {
  const rules = await request<QualityRule[]>({ url: RULES_URL, method: 'GET' })
  if (!Array.isArray(rules)) throw new Error('invalid quality rules response')
  return rules
}

/**
 * 列出规则：优先读网关（已落库规则），失败时回退 localStorage。
 * 远端成功后把结果缓存到本地，供后续离线时作为「最近一次已知规则」。
 */
export async function listQualityRules(): Promise<QualityRule[]> {
  try {
    const rules = await fetchRemoteRules()
    rulesSource = 'remote'
    saveRules(rules)
    return rules
  } catch {
    rulesSource = 'local'
    return loadRules()
  }
}

/**
 * 新增规则：只写网关。远端失败（含响应契约不合法）直接抛错，由调用方提示失败，
 * 不再回退写 localStorage —— 否则界面显示「已创建」而网关从不执行。
 */
export async function createQualityRule(rule: Omit<QualityRule, 'id'>): Promise<QualityRule> {
  const created = await request<QualityRule>({ url: RULES_URL, method: 'POST', data: rule })
  if (!created || typeof created.id !== 'string') throw new Error('invalid create response')
  rulesSource = 'remote'
  return created
}

/** 更新规则：后端 PUT 为局部更新，仅提交 patch；远端失败即抛错，不回退写本地 */
export async function updateQualityRule(id: string, patch: Partial<QualityRule>): Promise<void> {
  await request<void>({ url: `${RULES_URL}/${id}`, method: 'PUT', data: patch })
  rulesSource = 'remote'
}

/** 删除规则：远端失败即抛错——本地删掉而网关仍在执行是最危险的假成功 */
export async function deleteQualityRule(id: string): Promise<void> {
  await request<void>({ url: `${RULES_URL}/${id}`, method: 'DELETE' })
  rulesSource = 'remote'
}