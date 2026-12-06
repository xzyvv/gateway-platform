/**
 * 点位批量表格：粘贴映射、逐格校验与一次提交 diff 的纯函数。
 *
 * 后端 `/api/point-tools/batch` 是「整批一次保存、一次热重载」，成功响应只有
 * added/updated/deleted 计数，没有逐条结果。因此这里把反馈分成两段：
 * - 提交前：逐行、逐格校验，错误精确落到 id / bus / address 等列；
 * - 提交后：展示后端真实计数，并由调用方重新拉取清单核对最终状态。
 *
 * 更新行始终保留原始完整 PointConfig 作为基底，只覆盖表格中可编辑的列，
 * 避免把未展示的 aggregation / write_min / write_max 等高级配置抹掉。
 */
import type { PointConfig } from '@/api/types'
import {
  POINT_FIELDS_FULL,
  POINT_FIELD_BY_COLUMN,
  parsePointCell,
  type PointFieldSpec,
} from '@/utils/device/pointFields'
import { parseCsvRows } from '@/utils/csv/csvParse'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import { snakeizeKeys } from '@/utils/case/keys'
import { meterDataIdError, meterProtocolOf } from '@/utils/device/protocolPointAddress'

export type BatchRowMode = 'add' | 'update'

export interface PointBatchRow {
  /** 前端表格行 key，与点位 id 分开：新增行允许临时空 id / 重复 id 便于定位 */
  key: string
  mode: BatchRowMode
  /** 原始完整配置；update 提交时以它为基底 */
  original: PointConfig | null
  /** 表格原始文本：列名 → 单元格文本 */
  cells: Record<string, string>
  /** 粘贴来源的物理行号（从 2 开始），手工新增行可为空 */
  sourceLine?: number
  /** 粘贴行实际出现的列；合并到更新行时只覆盖这些列，避免默认值冲掉未粘贴字段 */
  presentColumns?: string[]
  /** 标记删除；只对 update 行有意义 */
  deleted: boolean
}

export interface CellError {
  column: string
  message: string
}

export interface PointBatchRowDiagnostics {
  row: PointBatchRow
  errors: CellError[]
  changed: boolean
}

export interface PointBatchValidation {
  rows: PointBatchRowDiagnostics[]
  /** key → 列名 → 错误 */
  errorsByRow: Map<string, Map<string, string>>
  errorCount: number
  invalidRowCount: number
  addCount: number
  updateCount: number
  deleteCount: number
  changedCount: number
}

export interface BatchEditPayload {
  add: PointConfig[]
  update: PointConfig[]
  delete: string[]
}

export type RowApplyStatus = 'pending' | 'verified' | 'mismatch'

export interface RowApplyReceipt {
  key: string
  id: string
  mode: BatchRowMode | 'delete'
  status: RowApplyStatus
  message: string
}

function pointValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || left === undefined || right === null || right === undefined) {
    return left == null && right == null
  }
  return false
}

/**
 * 提交后重新 GET 配置，逐行核对最终状态。这里的“逐条结果”是核对回执，
 * 不是后端逐项事务响应；后端只返回整批计数。
 */
export function verifyAppliedRows(
  rows: PointBatchRow[],
  payload: BatchEditPayload,
  latestPoints: PointConfig[],
): RowApplyReceipt[] {
  const byId = new Map(latestPoints.map((point) => [point.id, point]))
  const receipts: RowApplyReceipt[] = []
  const submitted = new Map<string, PointConfig>()
  for (const point of [...payload.add, ...payload.update]) submitted.set(point.id, point)

  for (const row of rows) {
    const id = row.original?.id ?? (row.cells.id ?? '').trim()
    if (!id) continue
    if (row.mode === 'update' && row.deleted) {
      receipts.push({
        key: row.key, id, mode: 'delete',
        status: byId.has(id) ? 'mismatch' : 'verified',
        message: byId.has(id) ? '重新读取后该 id 仍存在，请刷新核对' : '清单中已不存在（通常已进入回收站）',
      })
      continue
    }
    const expected = submitted.get(id)
    if (!expected) continue
    const actual = byId.get(id)
    if (!actual) {
      receipts.push({ key: row.key, id, mode: row.mode, status: 'mismatch', message: '重新读取后未找到该 id' })
      continue
    }
    const fieldsToCheck = row.mode === 'add'
      ? POINT_FIELDS_FULL
      : POINT_FIELDS_FULL.filter((spec) => {
        const raw = row.cells[spec.column] ?? ''
        if (!raw.trim() && !spec.clearable) return false
        const parsed = parsePointCell(spec, raw)
        return parsed.ok && parsed.value !== undefined && parsed.value !== row.original?.[spec.key]
      })
    const mismatched = fieldsToCheck.filter((spec) => {
      const expectedValue = expected[spec.key]
      const actualValue = actual[spec.key]
      return !pointValuesEqual(expectedValue, actualValue)
    }).map((spec) => spec.column)
    receipts.push(mismatched.length
      ? { key: row.key, id, mode: row.mode, status: 'mismatch', message: `以下字段与提交值不一致：${mismatched.join(', ')}` }
      : { key: row.key, id, mode: row.mode, status: 'verified', message: '重新读取配置，提交字段已生效' })
  }
  return receipts
}

let rowSequence = 0

export function nextBatchRowKey(): string {
  rowSequence += 1
  return `batch-row-${rowSequence}`
}

/** 与点位清单一致：视图层只有 device_id 被转成 deviceId，其余字段保持 snake_case。 */
export function normalizeConfigPoint(row: Partial<PointConfig> & { deviceId?: string | null }): PointConfig {
  const source = { ...row } as Record<string, unknown>
  if (source.device_id === undefined && source.deviceId !== undefined) {
    source.device_id = source.deviceId
  }
  delete source.deviceId
  delete source._source
  return snakeizeKeys(source) as unknown as PointConfig
}

function pointCells(point: PointConfig, fields: PointFieldSpec[] = POINT_FIELDS_FULL): Record<string, string> {
  const out: Record<string, string> = {}
  for (const spec of fields) {
    const value = point[spec.key]
    out[spec.column] = value === null || value === undefined ? '' : String(value)
  }
  return out
}

export function createUpdateRow(point: PointConfig): PointBatchRow {
  const original = normalizeConfigPoint(point)
  return {
    key: nextBatchRowKey(),
    mode: 'update',
    original,
    cells: pointCells(original),
    deleted: false,
  }
}

export function createAddRow(
  defaults: Partial<PointConfig> = {},
  cells: Record<string, string> = {},
): PointBatchRow {
  const base = defaultPointConfig(defaults)
  return {
    key: nextBatchRowKey(),
    mode: 'add',
    original: null,
    cells: { ...pointCells(base, POINT_BATCH_GRID_COLUMNS), ...cells },
    deleted: false,
  }
}

/** 批量修改默认展示常用列；完整字段仍可通过 CSV 表头/列选择录入。 */
export const POINT_BATCH_GRID_COLUMNS: PointFieldSpec[] = [
  POINT_FIELD_BY_COLUMN.get('id')!,
  POINT_FIELD_BY_COLUMN.get('name')!,
  POINT_FIELD_BY_COLUMN.get('device_id')!,
  POINT_FIELD_BY_COLUMN.get('bus')!,
  POINT_FIELD_BY_COLUMN.get('protocol')!,
  POINT_FIELD_BY_COLUMN.get('address')!,
  POINT_FIELD_BY_COLUMN.get('slave_id')!,
  POINT_FIELD_BY_COLUMN.get('address_num')!,
  POINT_FIELD_BY_COLUMN.get('function_code')!,
  POINT_FIELD_BY_COLUMN.get('data_type')!,
  POINT_FIELD_BY_COLUMN.get('byte_order')!,
  POINT_FIELD_BY_COLUMN.get('register_count')!,
  POINT_FIELD_BY_COLUMN.get('ct_ratio')!,
  POINT_FIELD_BY_COLUMN.get('pt_ratio')!,
  // 追加在末尾：无表头 TSV 的既有列序不能因新增字段而整体错位。
  POINT_FIELD_BY_COLUMN.get('data_id')!,
]

function requiredError(spec: PointFieldSpec, value: string): string | null {
  if (!spec.required) return null
  if (value.trim()) return null
  return `${spec.column} 不能为空`
}

/** 协议相关的业务范围校验；与单点表单、旧批量修改和 CSV 导入保持同一口径。 */
export function validatePointCell(
  spec: PointFieldSpec,
  raw: string,
  allCells: Record<string, string>,
): string | null {
  const text = raw.trim()
  const required = requiredError(spec, text)
  if (required) return required

  const parsed = parsePointCell(spec, raw)
  if (!parsed.ok) return parsed.error
  if (!text) return null

  const value = parsed.value
  if (typeof value === 'number') {
    if (spec.key === 'slave_id') {
      const protocol = (allCells.protocol ?? '').trim().toLowerCase()
      const max = protocol.startsWith('modbus') ? 247 : 65535
      if (!Number.isInteger(value) || value < 0 || value > max) {
        return `${spec.column} 需为 0-${max} 的整数`
      }
    }
    if (spec.key === 'ct_ratio' || spec.key === 'pt_ratio') {
      if (value <= 0) return `${spec.column} 必须大于 0（无需变比请留空）`
    }
    if (spec.key === 'register_count') {
      if (!Number.isInteger(value) || value < 1 || value > 125) {
        return 'register_count 需为 1-125 的整数；留空表示按数据类型自动'
      }
    }
    if (spec.key === 'function_code' && (!Number.isInteger(value) || value < 1 || value > 255)) {
      return 'function_code 需为 1-255 的整数'
    }
    if (spec.key === 'address_num' && (!Number.isInteger(value) || value < 0 || value > 65535)) {
      return 'address_num 需为 0-65535 的整数'
    }
    if (spec.key === 'interval' && (!Number.isInteger(value) || value < 1)) {
      return 'interval 必须是大于等于 1 的整数'
    }
    if (spec.key === 'deadband' && value < 0) {
      return 'deadband 不能小于 0'
    }
  }
  const protocol = (allCells.protocol ?? '').trim().toLowerCase()
  if (spec.key === 'slave_id' && !text && protocol.startsWith('modbus')) {
    return 'modbus 协议需要 slave_id'
  }
  if (spec.key === 'data_id' && meterProtocolOf(protocol) && text) {
    // 批量行可能来自不同总线，这里没有 variant；CJT188 接受两种方言长度。
    return meterDataIdError(protocol, text)
  }
  return null
}

export function isRowChanged(row: PointBatchRow): boolean {
  if (row.mode === 'add') return true
  if (row.deleted) return true
  if (!row.original) return true
  return POINT_FIELDS_FULL.some((spec) => {
    const raw = row.cells[spec.column] ?? ''
    if (!raw.trim() && !spec.clearable) return false
    const parsed = parsePointCell(spec, raw)
    if (!parsed.ok || parsed.value === undefined) return false
    return parsed.value !== row.original?.[spec.key]
  })
}

/**
 * 校验整张表。
 *
 * @param existingIds 网关当前全部配置点位 id（不仅是当前设备），用于发现新增 id 冲突。
 */
export function validateBatchRows(
  rows: PointBatchRow[],
  existingIds: ReadonlySet<string> = new Set(),
  checkExisting = true,
): PointBatchValidation {
  const diagnostics: PointBatchRowDiagnostics[] = []
  const errorsByRow = new Map<string, Map<string, string>>()
  const addIdCounts = new Map<string, number>()
  const updateIdCounts = new Map<string, number>()
  for (const row of rows) {
    if (row.deleted) continue
    const id = row.mode === 'update' ? row.original?.id ?? '' : (row.cells.id ?? '').trim()
    if (!id) continue
    const counts = row.mode === 'add' ? addIdCounts : updateIdCounts
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  let errorCount = 0
  let invalidRowCount = 0
  let addCount = 0
  let updateCount = 0
  let deleteCount = 0
  let changedCount = 0

  for (const row of rows) {
    const errors: CellError[] = []
    const rowErrors = new Map<string, string>()
    if (row.deleted && row.mode === 'update') {
      deleteCount += 1
      changedCount += 1
      errorsByRow.set(row.key, rowErrors)
      diagnostics.push({ row, errors, changed: true })
      continue
    }

    const columns = new Set([...POINT_BATCH_GRID_COLUMNS.map((f) => f.column), ...Object.keys(row.cells)])
    for (const column of columns) {
      const spec = POINT_FIELD_BY_COLUMN.get(column)
      if (!spec) continue
      const message = validatePointCell(spec, row.cells[column] ?? '', row.cells)
      if (message) {
        errors.push({ column, message })
        rowErrors.set(column, message)
      }
    }

    const id = (row.cells.id ?? '').trim()
    if (row.mode === 'update' && row.original && id !== row.original.id && !rowErrors.has('id')) {
      const message = '更新行不能修改 id；如需更换 id，请新增一行并删除旧行'
      errors.push({ column: 'id', message })
      rowErrors.set('id', message)
    }
    if (row.mode === 'update' && row.original && (updateIdCounts.get(row.original.id) ?? 0) > 1 && !rowErrors.has('id')) {
      const message = `待更新 id「${row.original.id}」在本批重复；请合并为一行，避免后写覆盖先写`
      errors.push({ column: 'id', message })
      rowErrors.set('id', message)
    }
    if (id && !rowErrors.has('id')) {
      if (row.mode === 'add') {
        if ((addIdCounts.get(id) ?? 0) > 1) {
          const message = `新增 id「${id}」在本批重复`
          errors.push({ column: 'id', message })
          rowErrors.set('id', message)
        }
        if (existingIds.has(id)) {
          const message = `id「${id}」已存在；如需修改请使用更新行`
          errors.push({ column: 'id', message })
          rowErrors.set('id', message)
        }
      } else if (row.original && checkExisting && existingIds.size > 0 && !existingIds.has(row.original.id)) {
        const message = `待更新 id「${row.original.id}」已不存在，请刷新后重试`
        errors.push({ column: 'id', message })
        rowErrors.set('id', message)
      }
    }

    const changed = isRowChanged(row)
    if (changed) changedCount += 1
    if (row.mode === 'add') {
      addCount += 1
    } else if (changed) {
      updateCount += 1
    }
    if (errors.length) {
      errorCount += errors.length
      invalidRowCount += 1
    }
    if (rowErrors.size) errorsByRow.set(row.key, rowErrors)
    diagnostics.push({ row, errors, changed })
  }

  return {
    rows: diagnostics,
    errorsByRow,
    errorCount,
    invalidRowCount,
    addCount,
    updateCount,
    deleteCount,
    changedCount,
  }
}

function buildPointFromRow(row: PointBatchRow): PointConfig {
  const base = row.mode === 'update' && row.original
    ? { ...row.original, id: row.original.id }
    : defaultPointConfig()
  const target = base as unknown as Record<string, unknown>
  // 只写本行实际拥有的列：新增行没有的可选列继续沿用 defaultPointConfig，
  // 更新行则由 createUpdateRow 带入完整字段，未展示高级字段不会被触碰。
  const columns = new Set(Object.keys(row.cells))
  for (const column of columns) {
    const spec = POINT_FIELD_BY_COLUMN.get(column)
    if (!spec) continue
    const parsed = parsePointCell(spec, row.cells[column] ?? '')
    if (!parsed.ok || parsed.value === undefined) continue
    target[spec.key] = parsed.value
  }
  // 新增行必须有完整默认值；更新行的未展示高级字段保持原样。
  if (row.mode === 'add') {
    const defaults = defaultPointConfig()
    for (const [key, value] of Object.entries(defaults)) {
      if (target[key] === undefined) target[key] = value
    }
  }
  return normalizeConfigPoint(base)
}

/** 只有通过校验的行才能生成 payload；调用方应先阻止有错误的提交。 */
export function buildBatchEditPayload(rows: PointBatchRow[]): BatchEditPayload {
  const payload: BatchEditPayload = { add: [], update: [], delete: [] }
  for (const row of rows) {
    if (row.mode === 'update' && row.deleted && row.original) {
      payload.delete.push(row.original.id)
      continue
    }
    if (!isRowChanged(row)) continue
    const point = buildPointFromRow(row)
    if (row.mode === 'add') payload.add.push(point)
    else if (row.original) payload.update.push(point)
  }
  return payload
}

export interface ParsedPasteTable {
  headers: string[]
  records: Array<{ line: number; cells: Record<string, string> }>
  ignoredColumns: string[]
}

/**
 * Excel 剪贴板是 TSV；CSV 文本可能是逗号分隔。两者都可能带表头。
 * 无表头时按当前批量表格的常用列顺序解释，便于直接粘贴一串点位数据。
 */
export function parsePointPasteTable(rawText: string): ParsedPasteTable {
  const text = rawText.replace(/^\uFEFF/, '')
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  const hasTab = firstLine.includes('\t')
  const delimiter = hasTab ? '\t' : ','

  const parsed = parseCsvRows(text, { delimiter })
  const rows = parsed.map((r) => r.fields)
  const lineNumbers = parsed.map((r) => r.line)
  if (!rows.length) return { headers: [], records: [], ignoredColumns: [] }

  const first = rows[0]!.map((h) => h.trim().toLowerCase())
  const looksLikeHeader = first.some((h) => POINT_FIELD_BY_COLUMN.has(h))
  const headers = looksLikeHeader
    ? first
    : POINT_BATCH_GRID_COLUMNS.slice(0, Math.max(first.length, 1)).map((f) => f.column)
  const dataRows = looksLikeHeader ? rows.slice(1) : rows
  const dataLines = looksLikeHeader ? lineNumbers.slice(1) : lineNumbers
  const known = new Set(POINT_FIELDS_FULL.map((f) => f.column))
  const ignoredColumns = headers.filter((h) => h && !known.has(h))

  const records = dataRows.map((fields, index) => {
    const cells: Record<string, string> = {}
    headers.forEach((header, columnIndex) => {
      if (known.has(header)) cells[header] = fields[columnIndex] ?? ''
    })
    return { line: dataLines[index] ?? index + 2, cells }
  }).filter((record) => Object.values(record.cells).some((value) => value.trim() !== ''))

  return { headers, records, ignoredColumns }
}

/** 把粘贴行实际包含的列合并进目标行；未出现的列（包括其默认值）绝不覆盖目标。 */
export function mergePastedCells(target: PointBatchRow, source: PointBatchRow): void {
  const columns = source.presentColumns ?? Object.keys(source.cells)
  for (const column of columns) {
    target.cells[column] = source.cells[column] ?? ''
  }
}

/** 粘贴结果转成新增行；已存在 id 的行交给校验标红，不静默丢弃。 */
export function createRowsFromPaste(
  rawText: string,
  defaults: Partial<PointConfig> = {},
): { rows: PointBatchRow[]; ignoredColumns: string[] } {
  const parsed = parsePointPasteTable(rawText)
  return {
    rows: parsed.records.map((record) => {
      const row = createAddRow(defaults, record.cells)
      row.sourceLine = record.line
      // 以实际表头/位置列为准，而不是 createAddRow 补齐的默认 cells。
      row.presentColumns = parsed.headers.filter((column) => POINT_FIELD_BY_COLUMN.has(column))
      return row
    }),
    ignoredColumns: parsed.ignoredColumns,
  }
}
