import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getConfig: vi.fn(),
  postConfig: vi.fn(),
  validateConfigDraft: vi.fn(),
}))

vi.mock('@/api/uplink/config', () => ({
  getConfig: api.getConfig,
  postConfig: api.postConfig,
  validateConfigDraft: api.validateConfigDraft,
}))

import { appendQuickBus, buildQuickBus, busFrameText } from './options'

const cleanReport = { valid: true, errors: 0, warnings: 0, issues: [] }

describe('quickBus 共享建总线动作', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.validateConfigDraft.mockResolvedValue(cleanReport)
  })

  it('buildQuickBus：trim 端口并补齐与向导一致的工业默认值', () => {
    const bus = buildQuickBus({ port_name: ' COM9 ', baud_rate: 19200, protocol: 'modbus' })
    expect(bus).toMatchObject({
      port_name: 'COM9',
      baud_rate: 19200,
      parity: 'none',
      data_bits: 8,
      stop_bits: 1,
      protocol: 'modbus',
      retry_count: 2,
      channel_capacity: 128,
    })
  })

  it('buildQuickBus：串行协议不写对端地址，网络类协议才写 tcp_addr', () => {
    expect(buildQuickBus({ port_name: 'COM9', baud_rate: 9600, protocol: 'modbus' }).tcp_addr).toBeNull()
    expect(
      buildQuickBus({
        port_name: 'iec104_1',
        baud_rate: 9600,
        protocol: 'iec104',
        tcp_addr: ' 192.168.1.10:2404 ',
      }).tcp_addr,
    ).toBe('192.168.1.10:2404')
  })

  it('buildQuickBus：显式给出的帧格式原样落库，不被工业默认值覆盖', () => {
    // 现场风险：仪表是 7E2 时若被默认成 8N1，整条总线读出来全是乱码/超时。
    const bus = buildQuickBus({
      port_name: 'COM9',
      baud_rate: 2400,
      protocol: 'dlt645',
      parity: 'even',
      data_bits: 7,
      stop_bits: 2,
    })
    expect(bus).toMatchObject({ parity: 'even', data_bits: 7, stop_bits: 2 })
  })

  it('busFrameText：串行总线给出 8N1 风格文本，网络类协议为空串', () => {
    expect(busFrameText({ protocol: 'modbus', parity: 'none', data_bits: 8, stop_bits: 1 })).toBe('8N1')
    expect(busFrameText({ protocol: 'dlt645', parity: 'even', data_bits: 7, stop_bits: 2 })).toBe('7E2')
    expect(busFrameText({ protocol: 'dlt645', parity: 'odd' })).toBe('8O1')
    expect(busFrameText({ protocol: 'iec104', parity: 'none', data_bits: 8, stop_bits: 1 })).toBe('')
  })

  it('appendQuickBus：基于最新配置追加，不覆盖其他分节，且只 POST 一次', async () => {
    const existing = { port_name: 'COM1', protocol: 'modbus' }
    const cfg = { buses: [existing], mqtt: { enabled: true } }
    api.getConfig.mockResolvedValue(cfg)
    api.postConfig.mockResolvedValue({})

    const list = await appendQuickBus({ port_name: 'COM2', baud_rate: 9600, protocol: 'modbus' })

    expect(list).toHaveLength(2)
    expect(api.postConfig).toHaveBeenCalledTimes(1)
    expect(api.postConfig).toHaveBeenCalledWith({
      ...cfg,
      buses: [existing, expect.objectContaining({ port_name: 'COM2' })],
    })
  })

  it('appendQuickBus：提交前走后端校验，存在 error 级问题时不落盘', async () => {
    api.getConfig.mockResolvedValue({ buses: [] })
    api.validateConfigDraft.mockResolvedValue({
      valid: false,
      errors: 1,
      warnings: 0,
      issues: [
        { level: 'error', field: 'buses[0].tcp_addr', message: "tcp_addr 'abc' 缺少端口" },
        { level: 'warning', field: 'buses[0].timeout_ms', message: '超时偏大' },
      ],
    })

    await expect(
      appendQuickBus({ port_name: 'iec104_1', baud_rate: 9600, protocol: 'iec104', tcp_addr: 'abc' }),
    ).rejects.toThrow("tcp_addr 'abc' 缺少端口")
    expect(api.postConfig).not.toHaveBeenCalled()
  })

  it('POST 失败向上抛出，由调用方给出带语境的错误提示', async () => {
    api.getConfig.mockResolvedValue({ buses: [] })
    api.postConfig.mockRejectedValue(new Error('forbidden'))
    await expect(
      appendQuickBus({ port_name: 'COM2', baud_rate: 9600, protocol: 'modbus' }),
    ).rejects.toThrow('forbidden')
  })
})
