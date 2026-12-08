// 上行模板配置 REST 客户端
// 提供：模板读取 + 编译预览 + 测试发送
//
// 写入口已收敛：「上送模板」页只读展示，唯一可写入口是「配置管理 › 运行参数 › MQTT › 高级 ›
// 上送模板」（同一个配置字段 config.mqtt.payload_template），因此这里不再保留保存/导入两个写方法。

import { request } from '../index'
// 内置模板属于运营配置（见下方 BUILTIN_TEMPLATES 注释），单独放 JSON 便于不改代码调整
import templatePresets from '@/config/uplinkTemplates.json'

export interface UplinkConfig {
  /** 是否启用自定义上行模板（后端按 payload_template 是否非空派生，不可单独配置） */
  enabled: boolean
  /** JSON 模板字符串（含 ${var} 占位符） */
  template: string
  /** 更新时间 ISO8601 */
  updated_at?: string
}

export interface TemplateVarInfo {
  name: string
  description: string
  /** 数据类型: number / string / bool */
  type: 'number' | 'string' | 'bool'
  /** 必填变量还是可选（聚合类变量为可选） */
  optional?: boolean
}

export interface UplinkTestRequest {
  template: string
  /** 单条测试数据（与 preview 类似，但只测一条） */
  vars: Record<string, string | number | boolean | null>
  /** 是否真的发送（false = 仅渲染不发送） */
  send: boolean
}

export interface UplinkTestResponse {
  ok: boolean
  rendered: string
  bytes: number
  /** 真的发送时才有 */
  publish?: {
    topic: string
    qos: number
    delivered: boolean
    latency_ms: number
  }
  error?: string
}

/** 获取当前上行模板配置 */
export function getUplinkConfig() {
  return request<UplinkConfig>({ url: '/api/uplink/config', method: 'GET' })
}

/** 列出所有可用模板变量（含说明） */
export function listTemplateVars() {
  return request<TemplateVarInfo[]>({ url: '/api/uplink/vars', method: 'GET' })
}

/** 测试发送：渲染并（可选）真实上行 */
export function testUplink(payload: UplinkTestRequest) {
  return request<UplinkTestResponse>({ url: '/api/uplink/test', method: 'POST', data: payload })
}

/**
 * 内置模板库（按场景预设好的 JSON）。
 *
 * 数据源在 `src/config/uplinkTemplates.json`：模板是**运营配置**而非接口契约，
 * 云平台格式随客户变化时只改这个 JSON，不动 API 层与业务组件（D19）。
 * 这里做一次结构校验：手改配置漏字段时只丢该条，不让整页在选择模板时崩掉。
 */
export interface UplinkTemplatePreset {
  id: string
  name: string
  description: string
  template: string
}

function isUplinkTemplatePreset(v: unknown): v is UplinkTemplatePreset {
  if (!v || typeof v !== 'object') return false
  const t = v as Record<string, unknown>
  return typeof t.id === 'string' && t.id.length > 0
    && typeof t.name === 'string' && t.name.length > 0
    && typeof t.description === 'string'
    && typeof t.template === 'string' && t.template.length > 0
}

export const BUILTIN_TEMPLATES: UplinkTemplatePreset[] = (templatePresets as unknown[])
  .filter(isUplinkTemplatePreset)

/**
 * 新建配置 / 打开测试台时的默认模板。
 *
 * 消费方（useUplinkTester）此前写 `BUILTIN_TEMPLATES[0]!`：
 * 非空断言在数组被清空/重排时不会报错，只会让整页在初始化阶段崩掉；默认值也只散在
 * 各处。这里收敛成一处，取不到时给空串（页面会提示模板为空，而不是白屏）。
 */
export const DEFAULT_UPLINK_TEMPLATE: string = BUILTIN_TEMPLATES[0]?.template ?? ''

// ===== 模板导出（细粒度：仅模板字符串，不含其他网关配置） =====

export interface UplinkTemplateExport {
  template: string
  enabled: boolean
  /** 后端导出时附带的历史遗留字段（固定值，不参与配置读写） */
  encoding: string
  max_bytes: number
  /** 导出时间 ISO8601 */
  exported_at: string
}

// ===== 测试历史 =====

export interface UplinkTestHistoryItem {
  id: number
  /** 创建时间戳（毫秒） */
  timestamp: number
  template: string
  rendered: string
  /** 输入变量 JSON 字符串 */
  vars_json: string
  send: boolean
  delivered: boolean
  latency_ms: number
  error?: string | null
}

/** 导出当前模板（仅模板字符串与 enabled 状态） */
export function exportTemplate() {
  return request<UplinkTemplateExport>({ url: '/api/uplink/template/export', method: 'GET' })
}

/** 列出最近的测试历史（默认 50 条，最多 200 条） */
export function listTestHistory(limit = 50) {
  return request<UplinkTestHistoryItem[]>({ url: `/api/uplink/test/history?limit=${limit}`, method: 'GET' })
}

/** 清空所有测试历史 */
export function clearTestHistory() {
  return request<{ cleared: boolean }>({ url: '/api/uplink/test/history', method: 'DELETE' })
}

/** B11 透传会话（自 network.ts 归拢） */
export interface PassthroughSession { id: string; bus: string; started_at: number; timeout_ms: number }
export async function getPassthroughSessions(): Promise<{enabled: boolean; sessions: PassthroughSession[]}> {
  return request({ url: '/api/passthrough/sessions', method: 'GET' })
}

/** C1 北向通道状态（自 network.ts 归拢） */
export interface NorthChannelExtra { broker?: string; circuit_open?: boolean; url?: string; success_count?: number; failed_count?: number; avg_latency_ms?: number | null; topic?: string; build_supported?: boolean; /** 最近一次失败原因（连接器真实记录，成功后清空） */ last_error?: string }
export interface NorthChannel { name: string; type: string; enabled: boolean; connected: boolean | null; queue_length?: number; extra: NorthChannelExtra }
export interface NorthAggregated { mqtt: number; http: number; mqtt_connected: number; http_connected: number; /** outbox 待发消息数（mqtt + http，status=0） */ pending_messages: number; total_messages_sent: number; /** 扇出订阅 Lagged 累计丢帧批次数 */ lagged_dropped_batches?: number; /** 数据队列未 ack 行数（同时充当本地历史库深度，不代表北向积压） */ data_queue_length?: number; /** 队列健康阈值（后端单一来源）；旧服务端不带该字段时前端不做积压判定 */ queue_thresholds?: { warning: number; error: number } }
/** C2 北向 Server 存活状态（OPC UA / Modbus / 透传 Server） */
export interface NorthServer { name: string; running: boolean }
/**
 * 第 1 期冗余收口：原 `GET /api/north/servers` 已删除，
 * 其内容并入 `GET /api/north/status` 的 `servers` 字段。
 */
export interface NorthStatus { healthy: boolean; channels: NorthChannel[]; aggregated: NorthAggregated; servers: NorthServer[] }
export function getNorthStatus(): Promise<NorthStatus> {
  return request({ url: '/api/north/status', method: 'GET' })
}