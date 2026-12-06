import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getConfig: vi.fn(),
  postConfig: vi.fn(),
}))

vi.mock('@/api/uplink/config', () => ({
  getConfig: api.getConfig,
  postConfig: api.postConfig,
}))

import { appendQuickBus, buildQuickBus } from './options'

describe('quickBus 共享建总线动作', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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

  it('POST 失败向上抛出，由调用方给出带语境的错误提示', async () => {
    api.getConfig.mockResolvedValue({ buses: [] })
    api.postConfig.mockRejectedValue(new Error('forbidden'))
    await expect(
      appendQuickBus({ port_name: 'COM2', baud_rate: 9600, protocol: 'modbus' }),
    ).rejects.toThrow('forbidden')
  })
})
