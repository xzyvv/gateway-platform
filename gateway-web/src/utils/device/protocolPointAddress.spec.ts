import { describe, expect, it } from 'vitest'
import {
  cjt188DataIdHexLength,
  meterDataIdError,
  meterDataIdHint,
  meterProtocolOf,
  normalizeMeterDataId,
} from './protocolPointAddress'

describe('meter protocol data_id rules', () => {
  it('只识别 DLT645/CJT188，不把其它非 Modbus 协议套入 DI 规则', () => {
    expect(meterProtocolOf('DLT645')).toBe('dlt645')
    expect(meterProtocolOf(' cjt188 ')).toBe('cjt188')
    expect(meterProtocolOf('modbus_rtu')).toBeNull()
    expect(meterProtocolOf('s7')).toBeNull()
    expect(meterProtocolOf('')).toBeNull()
  })

  it('规范化 0x 前缀、空白和大小写输入，但不擅自重排字节序', () => {
    expect(normalizeMeterDataId(' 0x00 01 ab cd ')).toBe('0001abcd')
  })

  it('DLT645 必须为 8 位 HEX', () => {
    expect(meterDataIdError('dlt645', '00010000')).toBeNull()
    expect(meterDataIdError('dlt645', '0x00010000')).toBeNull()
    expect(meterDataIdError('dlt645', '0001000')).toContain('8 位')
    expect(meterDataIdError('dlt645', '0001000G')).toContain('十六进制')
    expect(meterDataIdError('dlt645', '')).toContain('数据标识')
  })

  it('CJT188 按 variant 区分 4/14 位；未知方言接受两种合法长度', () => {
    expect(cjt188DataIdHexLength('2004')).toBe(4)
    expect(cjt188DataIdHexLength('2018')).toBe(4)
    expect(cjt188DataIdHexLength('vendor7')).toBe(14)
    expect(meterDataIdError('cjt188', '901F', '2004')).toBeNull()
    expect(meterDataIdError('cjt188', '901F00000100FF', 'vendor7')).toBeNull()
    expect(meterDataIdError('cjt188', '901F', 'vendor7')).toContain('14')
    expect(meterDataIdError('cjt188', '901F00000100FF', '2004')).toContain('4')
    expect(meterDataIdError('cjt188', '901F')).toBeNull()
    expect(meterDataIdError('cjt188', '901F00000100FF')).toBeNull()
    expect(meterDataIdError('cjt188', 'ABC', undefined)).toContain('4 或 14')
    // 已知 BusConfig.variant=null/'' 时后端默认 Vendor7，不再当成未知方言。
    expect(meterDataIdError('cjt188', '901F', null)).toContain('14')
    expect(meterDataIdError('cjt188', '901F00000100FF', '')).toBeNull()
  })

  it('提示文案随方言变化，其它协议不显示表计 DI 提示', () => {
    expect(meterDataIdHint('dlt645')).toContain('8 位')
    expect(meterDataIdHint('cjt188', '2018')).toContain('4 位')
    expect(meterDataIdHint('cjt188', 'vendor7')).toContain('14 位')
    expect(meterDataIdHint('s7')).toBe('')
  })
})
