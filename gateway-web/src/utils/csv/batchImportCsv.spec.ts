import { describe, it, expect, vi } from 'vitest'

// downloadTemplate 通过 downloadCsvText 触发浏览器下载；这里截住文本，
// 用来断言「下载到的模板」能被「同一个解析器」正确解析（防止改表头忘改解析）。
vi.mock('./exportCsv', () => ({ downloadCsvText: vi.fn() }))

import { parseCSV, validateImport, downloadTemplate } from './batchImportCsv'
import { downloadCsvText } from './exportCsv'

/**
 * 列顺序：设备名称,设备 ID,所属总线,协议,从站地址,模板,地址[,采集周期(秒)]。
 * 末列「地址」留空即由从站地址推导；第 8 列「采集周期」留空即沿用模板默认值。
 *
 * 这里刻意沿用手册里的**旧表头**（设备ID / 从站ID）且只有 7 列：解析按列位、不认表头文字，
 * 现场早已存下的 Excel 不能因为改了模板措辞或加了新列就导不进来。
 */
const HEADER = '设备名称,设备ID,所属总线,协议,从站ID,模板,地址'
/** 当前模板：比旧模板多一列「采集周期(秒)」 */
const HEADER_V2 = `${HEADER},采集周期(秒)`

describe('batchImportCsv 形状冒烟（随模块自 mock 迁入）', () => {
  it('解析与校验形状', () => {
    const rows = parseCSV(`${HEADER}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,\n,dev2,RTU-1,modbus-rtu,2,模板A,`)
    expect(rows).toHaveLength(2)
    for (const r of rows) {
      expect(['line', 'name', 'id', 'bus', 'protocol', 'slaveId', 'template', 'address', 'interval', 'valid'].every((k) => k in r)).toBe(true)
    }
    const res = validateImport(rows)
    expect(res.total).toBe(2)
    expect(res.invalid).toBe(1)
    expect(res.rows[1]!.error).toContain('缺少设备名称')
  })
})

/**
 * CSV 解析的回归护栏（P1-14）。
 *
 * 背景：原实现用 `split(',')` 逐行切列，设备名含逗号时字段整体左移——
 * 总线名落到协议列，报错变成「协议须为 modbus-tcp」，用户完全看不出
 * 是自己的文件被切坏了；逗号出现在最后一列时更糟：整行通过校验，
 * 多余字段被无声丢弃。
 */
describe('batchImportCsv CSV 解析（P1-14）', () => {
  it('设备名含逗号且已用双引号包裹：字段不再错位，该行有效', () => {
    const rows = parseCSV(`${HEADER}\n"电表,1号",dev1,TCP-1,modbus-tcp,1,模板A,`)
    expect(rows[0]!.name).toBe('电表,1号')
    expect(rows[0]!.id).toBe('dev1')
    expect(rows[0]!.bus).toBe('TCP-1')
    expect(rows[0]!.protocol).toBe('modbus-tcp')
    const res = validateImport(rows)
    expect(res.valid).toBe(1)
    expect(res.rows[0]!.error).toBeUndefined()
  })

  it('设备名含逗号但没加引号：明确报「列数不符」，而不是误导性的协议错误', () => {
    const rows = parseCSV(`${HEADER}\n电表,1号,dev1,TCP-1,modbus-tcp,1`)
    expect(rows[0]!.error).toContain('列数应为 8 或 7')
    const res = validateImport(rows)
    expect(res.valid).toBe(0)
    expect(res.invalid).toBe(1)
    // 根因（列数）在前，连带错误在后
    expect(res.rows[0]!.error!.indexOf('列数应为 8 或 7')).toBeLessThan(
      res.rows[0]!.error!.indexOf('需要填写表地址'),
    )
  })

  it('列数不符的行不会被静默丢弃：仍在结果里且带错误原因', () => {
    const rows = parseCSV(`${HEADER}\n电表,1号,dev1,TCP-1,modbus-tcp,1`)
    const res = validateImport(rows)
    expect(res.total).toBe(1)
    expect(res.rows).toHaveLength(1)
    expect(res.rows[0]!.error).toBeTruthy()
  })

  it('逗号出现在最后一列时不再「整行通过校验」（旧实现会静默吞掉多余字段）', () => {
    // 9 列同时超出新旧两种宽度，仍是列数错误而不是被静默截断
    const rows = parseCSV(`${HEADER}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,多余,5,多余`)
    const res = validateImport(rows)
    expect(res.valid).toBe(0)
    expect(res.rows[0]!.error).toContain('列数应为 8 或 7')
  })

  it('正常行不受影响', () => {
    const rows = parseCSV(`${HEADER}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,`)
    const res = validateImport(rows)
    expect(res.valid).toBe(1)
    expect(res.rows[0]!.slaveId).toBe(1)
  })

  it('模板不存在 / 协议不一致会被本地拦下（后端同样会拒绝）', () => {
    const rows = parseCSV(`${HEADER}\n仪表-01,dev1,TCP-1,modbus-tcp,1,不存在模板,\n仪表-02,dev2,TCP-1,modbus-tcp,2,DLT模板,`)
    const res = validateImport(rows, [
      { name: 'DLT模板', protocol: 'dlt645' },
      { name: 'Modbus模板', protocol: 'modbus-tcp' },
    ])
    expect(res.invalid).toBe(2)
    expect(res.rows[0]!.error).toContain('不存在')
    expect(res.rows[1]!.error).toContain('协议是 dlt645')
  })
})

/**
 * 采集周期列（第 8 列）回归护栏。
 *
 * 背景：导入曾把 interval 硬编码为 null，批量建出来的设备只能用模板默认周期，
 * 现场「重要设备 1s、普通设备 10s」的需求只能导入后逐台手改。
 * 同时必须保证历史 7 列文件仍可导入——否则升级模板会让存量 Excel 全部报错。
 */
describe('batchImportCsv 采集周期列', () => {
  it('第 8 列填了正整数：解析为数值并通过校验', () => {
    const rows = parseCSV(`${HEADER_V2}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,,1`)
    const res = validateImport(rows)
    expect(res.valid).toBe(1)
    expect(res.rows[0]!.interval).toBe(1)
  })

  it('第 8 列留空：沿用模板默认周期，不报错', () => {
    const rows = parseCSV(`${HEADER_V2}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,,`)
    const res = validateImport(rows)
    expect(res.valid).toBe(1)
    expect(res.rows[0]!.interval).toBe('')
  })

  it('历史 7 列文件仍可导入，周期视为留空', () => {
    const rows = parseCSV(`${HEADER}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,`)
    const res = validateImport(rows)
    expect(res.valid).toBe(1)
    expect(res.rows[0]!.interval).toBe('')
  })

  it('非正整数 / 超范围被拦下并回显用户填的内容', () => {
    const cases = ['abc', '0', '-3', '1.5', '86401']
    for (const bad of cases) {
      const rows = parseCSV(`${HEADER_V2}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,,${bad}`)
      const res = validateImport(rows)
      expect(res.valid, `「${bad}」应被判为无效`).toBe(0)
      expect(res.rows[0]!.error).toContain('采集周期须为 1-86400 的整数秒')
      expect(res.rows[0]!.error).toContain(bad)
    }
  })

  it('边界值 1 与 86400 合法', () => {
    for (const ok of ['1', '86400']) {
      const rows = parseCSV(`${HEADER_V2}\n仪表-01,dev1,TCP-1,modbus-tcp,1,模板A,,${ok}`)
      expect(validateImport(rows).valid, `「${ok}」应合法`).toBe(1)
    }
  })

  it('下载的模板本身可被解析：8 列、示例行全部有效', () => {
    // 表头与解析器分处两处常量，改了一处忘了另一处会让用户下到「自己都导不进」的模板
    downloadTemplate()
    const text = vi.mocked(downloadCsvText).mock.calls.at(-1)![0] as string
    const rows = parseCSV(text)
    expect(rows).toHaveLength(2)
    expect(validateImport(rows).valid).toBe(2)
    expect(rows[0]!.interval).toBe(1)
    expect(rows[1]!.interval).toBe(5)
  })
})
