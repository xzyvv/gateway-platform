import { describe, expect, it } from 'vitest'
import {
  buildBatchEditPayload,
  createAddRow,
  createRowsFromPaste,
  createUpdateRow,
  mergePastedCells,
  normalizeConfigPoint,
  parsePointPasteTable,
  validateBatchRows,
  verifyAppliedRows,
} from './pointBatchGrid'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import type { PointConfig } from '@/api/types'

function point(overrides: Partial<PointConfig> = {}): PointConfig {
  return defaultPointConfig({
    id: 'p1',
    name: '电压',
    device_id: 'dev1',
    bus: 'bus1',
    protocol: 'modbus',
    address: '40001',
    slave_id: 1,
    interval: 5,
    ...overrides,
  })
}

function validAddCells(id: string): Record<string, string> {
  return {
    id,
    name: `点位 ${id}`,
    device_id: 'dev1',
    bus: 'bus1',
    protocol: 'modbus',
    address: '40001',
    slave_id: '1',
    interval: '5',
  }
}

describe('pointBatchGrid — 粘贴解析', () => {
  it('识别 Excel 剪贴板 TSV 表头并保留列顺序无关的字段映射', () => {
    const parsed = parsePointPasteTable('name\taddress\tid\tslave_id\n温度\t40002\tp2\t2')
    expect(parsed.headers).toEqual(['name', 'address', 'id', 'slave_id'])
    expect(parsed.records[0]!.cells).toMatchObject({
      id: 'p2', name: '温度', address: '40002', slave_id: '2',
    })
  })

  it('识别 CSV 表头，支持引号内逗号，不引入 xlsx', () => {
    const parsed = parsePointPasteTable('id,name,bus,protocol,address,slave_id\np2,"温度,一号",bus1,modbus,40002,1')
    expect(parsed.records[0]!.cells.name).toBe('温度,一号')
    expect(parsed.records[0]!.cells.id).toBe('p2')
  })

  it('无表头时按常用列顺序解析，而不是把第一行数据吞掉', () => {
    const parsed = parsePointPasteTable('p9\t温度\tdev1\tbus1\tmodbus\t40009\t1')
    expect(parsed.records).toHaveLength(1)
    expect(parsed.records[0]!.cells).toMatchObject({
      id: 'p9', name: '温度', device_id: 'dev1', bus: 'bus1', protocol: 'modbus', address: '40009', slave_id: '1',
    })
  })

  it('未知列明确返回，不会静默当成有效配置提交', () => {
    const parsed = parsePointPasteTable('id,unknown_col,bus,protocol,address\np2,x,bus1,modbus,40002')
    expect(parsed.ignoredColumns).toEqual(['unknown_col'])
  })
})

describe('pointBatchGrid — 逐格校验', () => {
  it('数字、必填、CT/PT、从站和寄存器错误定位到具体列', () => {
    const row = createAddRow({}, {
      id: 'p2', bus: '', protocol: 'modbus', address: '', slave_id: 'abc',
      ct_ratio: '0', pt_ratio: '-2', register_count: '999',
    })
    const result = validateBatchRows([row])
    const errors = result.errorsByRow.get(row.key)!
    expect(errors.get('bus')).toContain('不能为空')
    expect(errors.get('address')).toContain('不能为空')
    expect(errors.get('slave_id')).toContain('必须是数字')
    expect(errors.get('ct_ratio')).toContain('大于 0')
    expect(errors.get('pt_ratio')).toContain('大于 0')
    expect(errors.get('register_count')).toContain('1-125')
  })

  it('同一新增 id 的两行都标红，已存在 id 的新增行也不能提交', () => {
    const first = createAddRow({}, validAddCells('dup'))
    const second = createAddRow({}, validAddCells('dup'))
    const existing = createAddRow({}, validAddCells('p1'))
    const result = validateBatchRows([first, second, existing], new Set(['p1']))
    expect(result.errorsByRow.get(first.key)?.get('id')).toContain('本批重复')
    expect(result.errorsByRow.get(second.key)?.get('id')).toContain('本批重复')
    expect(result.errorsByRow.get(existing.key)?.get('id')).toContain('已存在')
  })

  it('同一更新 id 出现两行时禁止后写覆盖先写', () => {
    const first = createUpdateRow(point())
    const second = createUpdateRow(point())
    const result = validateBatchRows([first, second], new Set(['p1']))
    expect(result.errorsByRow.get(first.key)?.get('id')).toContain('本批重复')
    expect(result.errorsByRow.get(second.key)?.get('id')).toContain('本批重复')
  })

  it('负 scale 允许用于反向换算，deadband 仍不能为负', () => {
    const scaleRow = createAddRow({}, validAddCells('p2'))
    scaleRow.cells.scale = '-1'
    const deadbandRow = createAddRow({}, validAddCells('p3'))
    deadbandRow.cells.deadband = '-0.1'
    const result = validateBatchRows([scaleRow, deadbandRow])
    expect(result.errorsByRow.get(scaleRow.key)?.has('scale')).toBeUndefined()
    expect(result.errorsByRow.get(deadbandRow.key)?.get('deadband')).toContain('不能小于 0')
  })

  it('表计 data_id 独立校验；历史更新行留空不会被误判为非法 DI', () => {
    const invalid = createAddRow({}, {
      ...validAddCells('meter1_DI'), protocol: 'dlt645', data_id: '0001000',
    })
    const valid = createAddRow({}, {
      ...validAddCells('meter1_DI2'), protocol: 'dlt645', data_id: '00010000',
    })
    const cjt = createAddRow({}, {
      ...validAddCells('cjt1'), protocol: 'cjt188', data_id: '901F',
    })
    const legacyUpdate = createUpdateRow(point({ protocol: 'dlt645', data_id: null }))
    legacyUpdate.cells.name = '仅改名称'
    const result = validateBatchRows([invalid, valid, cjt, legacyUpdate], new Set(['p1']))
    expect(result.errorsByRow.get(invalid.key)?.get('data_id')).toContain('8 位')
    expect(result.errorsByRow.get(valid.key)?.has('data_id')).toBeUndefined()
    expect(result.errorsByRow.get(cjt.key)?.has('data_id')).toBeUndefined()
    expect(result.errorsByRow.get(legacyUpdate.key)?.has('data_id')).toBeUndefined()
  })

  it('更新行不能改 id；删除行不再要求其他必填列', () => {
    const original = point()
    const update = createUpdateRow(original)
    update.cells.id = 'changed'
    expect(validateBatchRows([update]).errorsByRow.get(update.key)?.get('id')).toContain('不能修改 id')

    const del = createUpdateRow(original)
    del.deleted = true
    const result = validateBatchRows([del], new Set(['p1']))
    expect(result.errorCount).toBe(0)
    expect(result.deleteCount).toBe(1)
  })

  it('不可清空的 scale/interval 留空保留原值，不会转成 0', () => {
    const original = point({ scale: 2.5, interval: 10 })
    const row = createUpdateRow(original)
    row.cells.name = '新名称'
    row.cells.scale = ''
    row.cells.interval = ''
    const validation = validateBatchRows([row], new Set(['p1']))
    expect(validation.errorCount).toBe(0)
    const payload = buildBatchEditPayload([row])
    expect(payload.update[0]).toMatchObject({ name: '新名称', scale: 2.5, interval: 10 })
  })
})

describe('pointBatchGrid — 一次提交 diff', () => {
  it('新增、修改、删除分别进入 add/update/delete，未修改行不提交', () => {
    const unchanged = createUpdateRow(point({ id: 'same' }))
    const changed = createUpdateRow(point({ id: 'edit', name: '旧名' }))
    changed.cells.name = '新名'
    const removed = createUpdateRow(point({ id: 'remove' }))
    removed.deleted = true
    const added = createAddRow({}, validAddCells('new'))

    const validation = validateBatchRows([unchanged, changed, removed, added], new Set(['same', 'edit', 'remove']))
    expect(validation.changedCount).toBe(3)
    expect(validation.updateCount).toBe(1)
    const payload = buildBatchEditPayload([unchanged, changed, removed, added])
    expect(payload.add).toHaveLength(1)
    expect(payload.update).toHaveLength(1)
    expect(payload.delete).toEqual(['remove'])
  })

  it('更新保留聚合、写入上下限等未展示字段，并把 deviceId 转回 device_id', () => {
    const original = point({
      device_id: 'dev1',
      aggregation: { function: 'avg', window: 60 },
      write_min: 0,
      write_max: 100,
    } as Partial<PointConfig>)
    const view = { ...original, deviceId: 'dev1', device_id: undefined } as unknown as PointConfig
    const row = createUpdateRow(normalizeConfigPoint(view))
    row.cells.address = '40002'
    const payload = buildBatchEditPayload([row])
    expect(payload.update[0]).toMatchObject({
      id: 'p1',
      device_id: 'dev1',
      address: '40002',
      aggregation: { function: 'avg', window: 60 },
      write_min: 0,
      write_max: 100,
    })
    expect(payload.update[0]).not.toHaveProperty('deviceId')
  })

  it('粘贴合并只覆盖实际出现的列，未粘贴的 scale/formula 与可选类型不被默认值冲掉', () => {
    const original = point({ scale: 3, formula: 'V*10', data_type: 'u32', byte_order: 'ABCD' })
    const [pasted] = createRowsFromPaste('id,name\np1,只改名称').rows
    const update = createUpdateRow(original)
    mergePastedCells(update, pasted!)
    const payload = buildBatchEditPayload([update])
    expect(payload.update[0]).toMatchObject({
      name: '只改名称', scale: 3, formula: 'V*10', data_type: 'u32', byte_order: 'ABCD',
    })
  })

  it('粘贴新 id 生成完整默认配置，不缺少 interval', () => {
    const { rows } = createRowsFromPaste(
      'id,name,bus,protocol,address,slave_id\nnew1,新点,bus1,modbus,40001,1',
      { device_id: 'dev1' },
    )
    const payload = buildBatchEditPayload(rows)
    expect(payload.add[0]).toMatchObject({
      id: 'new1', device_id: 'dev1', bus: 'bus1', protocol: 'modbus', address: '40001', interval: 1,
    })
  })
})

describe('pointBatchGrid — 提交后逐行核对', () => {
  it('只核对本次变更字段，未展示的高级字段由服务端规范化不应造成误报', () => {
    const original = point({ name: '旧名', scale: 1 })
    const row = createUpdateRow(original)
    row.cells.name = '新名'
    const payload = buildBatchEditPayload([row])
    const latest = point({ name: '新名', scale: 1, aggregation: { function: 'avg', window: 30 } })
    const receipts = verifyAppliedRows([row], payload, [latest])
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({ id: 'p1', status: 'verified' })
  })

  it('字段未生效和删除后仍存在分别给出需复核原因', () => {
    const changed = createUpdateRow(point({ id: 'edit', name: '旧名' }))
    changed.cells.name = '新名'
    const removed = createUpdateRow(point({ id: 'remove' }))
    removed.deleted = true
    const payload = buildBatchEditPayload([changed, removed])
    const receipts = verifyAppliedRows(
      [changed, removed],
      payload,
      [point({ id: 'edit', name: '旧名' }), point({ id: 'remove' })],
    )
    expect(receipts.find((r) => r.id === 'edit')?.status).toBe('mismatch')
    expect(receipts.find((r) => r.id === 'edit')?.message).toContain('name')
    expect(receipts.find((r) => r.id === 'remove')?.message).toContain('仍存在')
  })
})
