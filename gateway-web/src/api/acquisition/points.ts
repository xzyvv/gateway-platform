import { request } from '../index'
import type { PointConfig } from '../types'

/**
 * 点位新增/编辑请求体，与后端 `PointPayload` 对齐。
 *
 * Bug W4: 后端 `PointPayload.interval` 是必填 `u64`（要求 >= 1，且 MQTT 启用时必须
 * 小于北向上报周期），而前端此前只发 7 个字段并用 `as PointConfig` 强断言掩盖缺失，
 * 后端 serde 反序列化直接 422（missing field `interval`），导致新增/编辑点位必然失败。
 * 这里显式声明必填字段，去掉强断言，让 TS 在编译期拦住契约不一致。
 */
export type PointPayload = Partial<PointConfig> & {
  id: string
  bus: string
  protocol: string
  address: string
  interval: number
}

/** 获取指定设备的点位列表 */
export function listPoints(deviceId: string): Promise<PointConfig[]> {
  return request<PointConfig[]>({ url: `/api/devices/${encodeURIComponent(deviceId)}/points`, method: 'GET' })
}

/** 批量点位查询单次最大设备数，与后端 BATCH_POINTS_MAX_DEVICES 对齐。 */
export const BATCH_POINTS_MAX_DEVICES = 200

export interface BatchPointsResult {
  /** 按请求设备顺序返回的展开点位（包含模板设备点位）。 */
  items: PointConfig[]
  /** 不存在的设备 id；调用方必须将其视为加载失败，不能当成空点位设备。 */
  missingDeviceIds: string[]
}

/**
 * 一次查询多台设备的点位，消除批量命令页的 N+1 请求。
 *
 * `ids` 在内部去重，每个值单独编码为重复 query 参数。查询串直接放进 URL，
 * 因为 Tauri 转发适配器只透传 `config.url`，不会展开 axios `params`。
 * 超过上限时由调用方分批。
 */
export function listPointsBatch(deviceIds: string[]): Promise<BatchPointsResult> {
  const ids = [...new Set(deviceIds)]
  if (!ids.length) return Promise.resolve({ items: [], missingDeviceIds: [] })
  const query = ids.map((id) => `ids=${encodeURIComponent(id)}`).join('&')
  return request<{ items: PointConfig[]; missing_device_ids: string[] }>({
    url: `/api/devices/points?${query}`,
    method: 'GET',
  }).then((res) => ({
    items: res.items,
    missingDeviceIds: res.missing_device_ids,
  }))
}

/**
 * 点位导出结果（`GET /api/point-tools/export`）。
 *
 * `points` 只含**配置点位**（配置文件里的 `points`），不含模板设备展开出来的点位。
 * 导出后改完再导回走的是同一份配置点位，模板点位由设备模板负责。
 */
export interface PointsExportResult {
  total: number
  points: PointConfig[]
}

/** 导出全部配置点位（与批量导入的落库范围一致，可直接回灌） */
export function exportPoints(): Promise<PointsExportResult> {
  return request<PointsExportResult>({ url: '/api/point-tools/export', method: 'GET' })
}

/**
 * 轻量寻址索引条目（`GET /api/point-tools/address-index`）。
 *
 * 只含身份/寻址必要字段，不含采集周期、换算、告警、写入限制等完整配置，
 * 因此可以在不做配置导出的前提下完成点位 ID / 表计 DI 冲突预检。
 */
export interface PointAddressEntry {
  id: string
  device_id: string | null
  protocol: string
  data_id: string | null
  address: string
  bus: string
  name: string
  /**
   * `config`：显式配置点位，可走批量编辑写回；
   * `template`：设备模板展开的运行期点位，只参与占用/冲突核对，不能直接更新。
   */
  source: 'config' | 'template'
}

export interface PointsAddressIndexResult {
  /** 索引实际条数（显式 + 模板展开） */
  total: number
  /** 显式配置点位条数（与 export 的 total 同口径） */
  explicit_total: number
  /** 模板展开点位条数 */
  template_total: number
  /**
   * 是否已成功展开全部模板设备。
   * `false` 时索引未覆盖运行期全集，不能把“未见冲突”当成无冲突。
   */
  template_expanded: boolean
  /** 模板展开失败原因（`template_expanded=false` 时给出） */
  template_error: string | null
  /** 运行期寻址索引（显式点位在前，模板展开点位在后） */
  points: PointAddressEntry[]
}

/**
 * 读取运行期点位寻址索引（只读）。
 *
 * 与 `exportPoints` 相比：字段更少、权限更宽，且**包含模板展开点位**，
 * 用于跨设备点位 ID 预检与表计 DI 占用核对。写回仍需完整 `PointConfig`，
 * 不能直接拿本索引作为更新载荷。
 */
export function getPointAddressIndex(): Promise<PointsAddressIndexResult> {
  return request<PointsAddressIndexResult>({ url: '/api/point-tools/address-index', method: 'GET' })
}

/**
 * 指定设备的模板展开点位数量（`GET /api/point-tools/template-expanded`）。
 *
 * 只读计算字段：模板库在网关侧，前端拿不到展开结果，因此单独请求。
 * 显式点位数量仍由调用方从 `GET /api/config` 的 `points` 按 `device_id` 过滤得到。
 */
export interface TemplateExpandedResult {
  device_id: string
  /** 该设备引用的模板名 */
  template: string
  /** 该设备模板展开出来的点位数量（不含显式点位） */
  total: number
  /** 模板是否成功展开；false 时 total 无意义，须按「未知」保守处理 */
  expanded: boolean
  /** 展开失败原因（expanded=false 时给出） */
  error: string | null
}

export function getTemplateExpandedCount(deviceId: string): Promise<TemplateExpandedResult> {
  return request<TemplateExpandedResult>({
    url: `/api/point-tools/template-expanded?device_id=${encodeURIComponent(deviceId)}`,
    method: 'GET',
  })
}

/** 创建点位 */
export function createPoint(deviceId: string, point: PointPayload): Promise<PointConfig> {
  return request<PointConfig>({
    url: `/api/devices/${deviceId}/points`,
    method: 'POST',
    data: point,
  })
}

/** 更新点位 */
export function updatePoint(id: string, point: PointPayload): Promise<PointConfig> {
  return request<PointConfig>({ url: `/api/points/${id}`, method: 'PUT', data: point })
}

/** 删除点位（软删除，进入回收站） */
export function deletePoint(id: string): Promise<{ status: string }> {
  return request({ url: `/api/points/${id}`, method: 'DELETE' })
}

/**
 * 回收站条目：被软删除的点位快照 + 删除时间（毫秒时间戳）。
 *
 * 该结构仅用于 `/api/point-trash` 的响应包装，不是后端 ts-rs 导出的领域类型，
 * 因此定义在本模块而非 `api/types.ts`（后者只放生成类型与全局共享类型）。
 */
export interface PointTrashEntry {
  point: PointConfig
  deleted_at_ms: number
}

/**
 * 获取回收站点位列表（按 deleted_at_ms 倒序）。
 *
 * 注意前缀是 `/api/point-trash` 而不是 `/api/points/trash`：后者会与
 * `DELETE /api/points/:id` 的静态段遮蔽（id 恰好为 `trash` 的点位会被路由到
 * 「清空回收站」）。改动前先看后端 `api/points/routes.rs` 的说明。
 */
export function listPointTrash(): Promise<PointTrashEntry[]> {
  return request<PointTrashEntry[]>({ url: '/api/point-trash', method: 'GET' })
}

/**
 * 从回收站恢复单个点位。
 *
 * 后端会校验 id 唯一性：若同 id 点位已存在（例如删除后又新建了同 id 点位），
 * 恢复会失败并由全局拦截器留痕，调用方需自行给出「到回收站重试/改名」提示。
 */
export function restorePoint(id: string): Promise<null> {
  return request<null>({ url: `/api/points/${id}/restore`, method: 'POST' })
}

/** 彻底删除回收站中的单个点位（不可恢复） */
export function purgeTrashPoint(id: string): Promise<null> {
  return request<null>({ url: `/api/point-trash/${id}`, method: 'DELETE' })
}

/** 清空回收站（不可恢复） */
export function purgeAllTrash(): Promise<null> {
  return request<null>({ url: '/api/point-trash', method: 'DELETE' })
}

/** 批量导入点位 */
export function batchImportPoints(points: PointConfig[]): Promise<{ status: string }> {
  return request({ url: '/api/point-tools/batch', method: 'POST', data: points })
}

/**
 * 批量编辑点位（增/改/删）。
 *
 * R3：后端已把 `/api/point-tools/batch/edit` 合并进 `/api/point-tools/batch`，
 * 通过 `action: 'edit'` 判别分支，故此处不再单独请求旧端点。
 */
/** 批量编辑逐项结果：accepted / skipped / error。 */
export interface BatchEditItemResult {
  action: 'add' | 'update' | 'delete'
  id: string
  status: 'accepted' | 'skipped' | 'error'
  /** 稳定的原因码，便于前端分类（not_found / already_exists / point_data_id_dup…）。 */
  reason_code: string
  reason: string
  /** DI 冲突的规范化数据标识（仅 reason_code=point_data_id_dup）。 */
  data_id?: string
  /** 占用同一设备/协议/DI 的另一个点位 ID。 */
  conflict_with?: string
}

export interface BatchEditPointsResult {
  /** ok / partial / skipped / error；skipped 表示没有任何条目被接受。 */
  status: string
  total?: number
  accepted?: number
  skipped?: number
  errors?: number
  /**
   * accepted 条目是否整批一次保存。恒为 true：保存或校验失败时整批不生效，
   * 不会出现「部分已落盘」。
   */
  atomic?: boolean
  /** 是否实际执行了保存；没有任何 accepted 条目时为 false。 */
  saved?: boolean
  /** 逐项结果，按 delete → update → add 的处理顺序返回。 */
  results?: BatchEditItemResult[]
  added?: number
  updated?: number
  deleted?: number
  notes?: string[]
  applied?: Record<string, unknown>
  restart_required?: boolean
}

/**
 * 一次提交新增/修改/删除，后端在同一个配置锁内完成并只保存、热重载一次。
 * 响应含逐项 accepted/skipped/error 与冲突原因；accepted 条目整批原子生效，
 * skipped/error 条目从未写入。调用方应逐条展示，不得只汇总计数。
 */
export function batchEditPoints(data: {
  add: PointConfig[]
  update: PointConfig[]
  delete: string[]
}): Promise<BatchEditPointsResult> {
  return request({
    url: '/api/point-tools/batch',
    method: 'POST',
    data: { action: 'edit', ...data },
  })
}

/**
 * 手动读取点位
 *
 * 后端失败时仍返回 200 + `{ status: 'error', error, quality }`，
 * 因此 `error` 必须参与类型，调用方才不会把失败当成空值吞掉。
 */
export function readPointNow(id: string): Promise<{ status: string; value?: number; error?: string; quality?: unknown }> {
  return request({ url: `/api/points/${id}/read`, method: 'GET' })
}

/** 统一写入口的单条：点位 id + 目标值（与后端 `PointWriteEntry` 对齐） */
export interface PointWriteEntry {
  id: string
  value: number
}

/**
 * 写入单项结果，与后端统一写入口 `POST /api/point-tools/write` 的 `results` 元素对齐。
 * `results` 与入参**等长且逐位对应**；单点失败不影响其余点位。
 */
export interface BatchWriteResultItem {
  point_id: string
  status: string
  /** 写结果三态 */
  outcome?: WriteOutcome
  value?: number
  error?: string
  quality?: unknown
}

/**
 * 写结果三态（后端契约，与 `docs/architecture/read-write-invariants.md` 一致）：
 * - `ok`：写成功
 * - `failed`：能证明写没有生效（设备拒绝 / 总线忙 / 参数非法…）→ 可安全重试
 * - `uncertain`：写帧已下发但没有可确认的应答 → 设备可能已执行，
 *   **禁止自动重试**，必须先读回核实
 */
export type WriteOutcome = 'ok' | 'failed' | 'uncertain'

/** 统一写响应：status 为 ok | partial | error */
export interface WritePointsResponse {
  status: string
  total: number
  succeeded: number
  failed: number
  /** 结果未知条数（failed 的子集）：设备可能已执行，禁止自动重试 */
  uncertain?: number
  /**
   * ROI-09：批量写是否为「全成功才算数」。恒为 false——逐条独立生效，
   * 成功的条目不会回滚，逐条结果才是真相。
   */
  atomic?: boolean
  /**
   * ROI-09：整批原样重发是否安全。仅当「没有任何条目成功、也没有结果未知」
   * 时为 true；否则整批重发会重复写，必须按 results 逐条处理。
   */
  retryable?: boolean
  results: (BatchWriteResultItem | null)[]
}

/** 写请求的可选上下文（DD-56 操作人 / ROI-09 幂等键） */
export interface WriteOptions {
  /** 真实操作人；为空时后端审计回退到 `api` */
  operator?: string
  /** 幂等键：同一 key 在有效期内重复提交返回首次结果，不再重复下发 */
  idempotencyKey?: string
}

/**
 * 点位写入统一入口（B2）
 *
 * `POST /api/point-tools/write`，请求体 `{ writes: [{ id, value }] }`。
 * 前端只传数组，单/批分发由后端决定：
 * - 1 条走单写业务（查点 / writable 白名单 / 审计与点位写入完全一致；
 *   写失败返回业务码 5101（明确失败，可安全重试）或 5102（结果未知，
 *   设备可能已执行，禁止自动重试），由 axios 拦截器 reject，调用方走错误分支）；
 * - ≥2 条走批写业务（按总线分组 `write_multi`，单条失败在 `results` 对应位置返回）。
 *
 * 两个写入口页（点位读写测试、批量命令）统一调用本函数。
 */
export function writePoints(
  writes: PointWriteEntry[],
  opts: WriteOptions = {},
): Promise<WritePointsResponse> {
  return request({
    url: '/api/point-tools/write',
    method: 'POST',
    data: {
      writes,
      operator: opts.operator || undefined,
      idempotency_key: opts.idempotencyKey || undefined,
    },
  })
}
