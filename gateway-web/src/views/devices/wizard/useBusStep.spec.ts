/**
 * 部署向导第 1 步（通信总线）的契约。
 *
 * 新建总线会直接改写网关配置并触发热重载，写错端口/参数会让采集整体停摆。
 * 用例锁住：
 * - 读取失败只提示、不阻断向导；
 * - 端口为空 / 重复时不发保存请求；
 * - 新增总线补全串口默认值与协议默认超时，且只追加、不动已有总线；
 * - 保存失败要带出后端原因并复位「新增中」状态。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const msg = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }))
const showToast = vi.hoisted(() => vi.fn())
const getConfigMock = vi.hoisted(() => vi.fn())
const postConfigMock = vi.hoisted(() => vi.fn())
const validateConfigDraftMock = vi.hoisted(() => vi.fn())
const confirmMock = vi.hoisted(() => vi.fn())

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})

vi.mock('@/utils/ui/confirm', () => ({
  confirmAction: (...a: unknown[]) => confirmMock(...a),
  confirmDelete: (...a: unknown[]) => confirmMock(...a),
}))

vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast }),
}))

vi.mock('@/api/uplink/config', () => ({
  getConfig: (...a: unknown[]) => getConfigMock(...a),
  postConfig: (...a: unknown[]) => postConfigMock(...a),
  validateConfigDraft: (...a: unknown[]) => validateConfigDraftMock(...a),
}))

import { useBusStep } from './useBusStep'

function cfgWith(buses: Array<Record<string, unknown>>) {
  return { buses }
}

describe('useBusStep — 读取总线', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    postConfigMock.mockResolvedValue({ status: 'ok' })
  })

  it('读取后默认选中第一条总线', async () => {
    getConfigMock.mockResolvedValue(cfgWith([{ port_name: 'COM1' }, { port_name: 'COM2' }]))
    const { buses, busPick, selectedBus, loadBuses } = useBusStep()

    await loadBuses()

    expect(buses.value).toHaveLength(2)
    expect(busPick.value).toBe('COM1')
    expect(selectedBus.value?.port_name).toBe('COM1')
  })

  it('已有选择时刷新不覆盖用户选择', async () => {
    getConfigMock.mockResolvedValue(cfgWith([{ port_name: 'COM1' }, { port_name: 'COM2' }]))
    const { busPick, loadBuses } = useBusStep()
    busPick.value = 'COM2'

    await loadBuses()

    expect(busPick.value).toBe('COM2')
  })

  it('总线字段非数组时按空列表处理', async () => {
    getConfigMock.mockResolvedValue({ buses: null })
    const { buses, loadBuses } = useBusStep()

    await loadBuses()

    expect(buses.value).toEqual([])
  })

  it('读取失败只提示，不抛出异常', async () => {
    getConfigMock.mockRejectedValue(new Error('offline'))
    const { buses, loadBuses } = useBusStep()

    await expect(loadBuses()).resolves.toBeUndefined()
    expect(buses.value).toEqual([])
    expect(showToast).toHaveBeenCalledWith(expect.any(Error), '加载总线配置失败')
  })
})

describe('useBusStep — 新增总线', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockResolvedValue(cfgWith([{ port_name: 'COM1' }]))
    postConfigMock.mockResolvedValue({ status: 'ok' })
    validateConfigDraftMock.mockResolvedValue({ valid: true, errors: 0, warnings: 0, issues: [] })
    showToast.mockClear()
  })

  it('端口为空时拦截，不读也不写配置', async () => {
    const { newBus, addBus } = useBusStep()
    newBus.value = { port_name: '   ', baud_rate: 9600, protocol: 'modbus' }

    await addBus()

    expect(msg.warning).toHaveBeenCalledWith('请先选择或输入串口端口')
    expect(getConfigMock).not.toHaveBeenCalled()
    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('端口已存在时拦截，不重复写入', async () => {
    const { newBus, loadBuses, addBus } = useBusStep()
    await loadBuses()
    newBus.value = { port_name: 'COM1', baud_rate: 9600, protocol: 'modbus' }

    await addBus()

    expect(String(msg.warning.mock.calls[0]![0])).toContain('已存在')
    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('新增成功：补齐串口默认值与协议默认超时，只追加不动已有总线', async () => {
    getConfigMock.mockResolvedValue(cfgWith([{ port_name: 'COM1', baud_rate: 9600 }]))
    const { newBus, busPick, showNewBus, addingBus, loadBuses, addBus } = useBusStep()
    await loadBuses()
    showNewBus.value = true
    newBus.value = { port_name: 'COM2', baud_rate: 19200, protocol: 'modbus' }

    await addBus()

    const posted = postConfigMock.mock.calls[0]![0] as {
      buses: Array<Record<string, unknown>>
    }
    expect(posted.buses).toHaveLength(2)
    expect(posted.buses[0]).toMatchObject({ port_name: 'COM1', baud_rate: 9600 })
    expect(posted.buses[1]).toMatchObject({
      port_name: 'COM2',
      baud_rate: 19200,
      protocol: 'modbus',
      parity: 'none',
      data_bits: 8,
      stop_bits: 1,
      timeout_ms: 1000,
      retry_count: 2,
      modbus_mode: 'rtu',
      channel_capacity: 128,
    })
    expect(busPick.value).toBe('COM2')
    expect(showNewBus.value).toBe(false)
    expect(addingBus.value).toBe(false)
    // 初次 loadBuses 一次 + addBus 读取一次 + addBus 内重新加载一次
    expect(getConfigMock).toHaveBeenCalledTimes(3)
    expect(String(msg.success.mock.calls[0]![0])).toContain('已新增总线 COM2')
  })

  it('网络类协议缺对端地址时拦截，不写入配置', async () => {
    const { newBus, addBus } = useBusStep()
    newBus.value = { port_name: 'iec104_1', baud_rate: 9600, protocol: 'iec104' }

    await addBus()

    expect(String(msg.warning.mock.calls[0]![0])).toContain('对端地址')
    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('向导里选定的帧格式原样写入配置，不被默认值覆盖', async () => {
    // 现场风险：表单选了 7E2 但落库仍是 8N1，仪表读出来全是乱码且只在运行时才暴露。
    getConfigMock.mockResolvedValue(cfgWith([]))
    const { newBus, addBus } = useBusStep()
    newBus.value = {
      port_name: 'COM2',
      baud_rate: 2400,
      protocol: 'dlt645',
      parity: 'even',
      data_bits: 7,
      stop_bits: 2,
    }

    await addBus()

    const posted = postConfigMock.mock.calls[0]![0] as {
      buses: Array<Record<string, unknown>>
    }
    expect(posted.buses[0]).toMatchObject({ parity: 'even', data_bits: 7, stop_bits: 2 })
  })

  it('保存失败时带出后端原因并复位状态', async () => {
    postConfigMock.mockRejectedValue(new Error('无写入权限'))
    const { newBus, addingBus, addBus } = useBusStep()
    newBus.value = { port_name: 'COM3', baud_rate: 9600, protocol: 'modbus' }

    await addBus()

    expect(msg.error).toHaveBeenCalledWith('新增总线失败：无写入权限')
    expect(addingBus.value).toBe(false)
  })

  it('保存失败且没有可用原因时回退到动作文案', async () => {
    postConfigMock.mockRejectedValue(null)
    const { newBus, addBus } = useBusStep()
    newBus.value = { port_name: 'COM3', baud_rate: 9600, protocol: 'modbus' }

    await addBus()

    expect(msg.error).toHaveBeenCalledWith('新增总线失败')
  })
})

describe('useBusStep — 就地保存总线参数', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    postConfigMock.mockResolvedValue({ status: 'ok' })
    validateConfigDraftMock.mockResolvedValue({ valid: true, errors: 0, warnings: 0, issues: [] })
    // G1：保存前必须确认影响范围（热重载会重建该总线采集器）
    confirmMock.mockResolvedValue(true)
    getConfigMock.mockResolvedValue(cfgWith([
      { port_name: 'COM1', timeout_ms: 1000, retry_count: 2, retry_delay_ms: 200 },
      { port_name: 'COM2', timeout_ms: 1500, retry_count: 3, retry_delay_ms: 300 },
    ]))
  })

  it('保存前先确认影响范围（重建采集器、在采设备短暂中断）', async () => {
    const { loadBuses, saveBusParams } = useBusStep()
    await loadBuses()

    await expect(saveBusParams({ timeout_ms: 2500 })).resolves.toBe(true)

    expect(confirmMock).toHaveBeenCalledTimes(1)
    const opts = confirmMock.mock.calls[0]![0] as { message: string; title?: string }
    expect(opts.message).toContain('COM1')
    expect(opts.message).toContain('短暂中断')
  })

  it('用户取消确认时不写入配置', async () => {
    confirmMock.mockResolvedValue(false)
    const { loadBuses, saveBusParams } = useBusStep()
    await loadBuses()

    await expect(saveBusParams({ timeout_ms: 2500 })).resolves.toBe(false)

    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('只改当前总线三项参数后整体写入，并刷新列表', async () => {
    // 现场风险：就地调参若按整条总线覆盖，会把别的总线参数一起改掉。
    const { loadBuses, savingBusParams, saveBusParams } = useBusStep()
    await loadBuses()

    await expect(saveBusParams({ timeout_ms: 2500, retry_count: 5, retry_delay_ms: 400 })).resolves.toBe(true)

    const posted = postConfigMock.mock.calls[0]![0] as { buses: Array<Record<string, unknown>> }
    expect(posted.buses[0]).toMatchObject({
      port_name: 'COM1', timeout_ms: 2500, retry_count: 5, retry_delay_ms: 400,
    })
    expect(posted.buses[1]).toMatchObject({ port_name: 'COM2', timeout_ms: 1500, retry_count: 3 })
    expect(savingBusParams.value).toBe(false)
    expect(String(msg.success.mock.calls[0]![0])).toContain('已更新总线 COM1')
  })

  it('只上抛改动字段：未给出的字段保持网关原值', async () => {
    // 现场风险：整条覆盖会把别的会话刚改的字段（如对端地址）一起写回旧值。
    const { loadBuses, saveBusParams } = useBusStep()
    await loadBuses()

    await expect(saveBusParams({ channel_capacity: 512 })).resolves.toBe(true)

    const posted = postConfigMock.mock.calls[0]![0] as { buses: Array<Record<string, unknown>> }
    expect(posted.buses[0]).toMatchObject({
      port_name: 'COM1', timeout_ms: 1000, retry_count: 2, retry_delay_ms: 200, channel_capacity: 512,
    })
  })

  it('后端校验报 error 时不落盘', async () => {
    validateConfigDraftMock.mockResolvedValue({ issues: [{ level: 'error', message: '超时必须大于 0' }] })
    const { loadBuses, saveBusParams } = useBusStep()
    await loadBuses()

    await expect(saveBusParams({ timeout_ms: 0, retry_count: 1, retry_delay_ms: 100 })).resolves.toBe(false)

    expect(postConfigMock).not.toHaveBeenCalled()
    expect(String(msg.error.mock.calls[0]![0])).toContain('超时必须大于 0')
  })

  it('未选中总线时不读也不写配置', async () => {
    const { saveBusParams } = useBusStep()

    await expect(saveBusParams({ timeout_ms: 2500, retry_count: 5, retry_delay_ms: 400 })).resolves.toBe(false)

    expect(getConfigMock).not.toHaveBeenCalled()
    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('总线已被删除时提示失败且不写入', async () => {
    const { loadBuses, busPick, saveBusParams } = useBusStep()
    await loadBuses()
    busPick.value = 'GONE'

    await expect(saveBusParams({ timeout_ms: 2500, retry_count: 5, retry_delay_ms: 400 })).resolves.toBe(false)

    expect(postConfigMock).not.toHaveBeenCalled()
    expect(String(msg.error.mock.calls[0]![0])).toContain('已不存在')
  })
})

describe('useBusStep — 切换总线协议（G2）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    postConfigMock.mockResolvedValue({ status: 'ok' })
    validateConfigDraftMock.mockResolvedValue({ valid: true, errors: 0, warnings: 0, issues: [] })
    confirmMock.mockResolvedValue(true)
    getConfigMock.mockResolvedValue(cfgWith([
      {
        port_name: 'COM1',
        protocol: 'modbus',
        timeout_ms: 1000,
        retry_count: 2,
        retry_delay_ms: 200,
        variant: 'abc',
        tcp_addr: '10.0.0.9:502',
        opcua: { username: 'u' },
      },
    ]))
  })

  it('切换协议清空 variant / tcp_addr / opcua，并先确认影响范围', async () => {
    const { loadBuses, changeBusProtocol } = useBusStep()
    await loadBuses()

    await expect(changeBusProtocol('iec104')).resolves.toBe(true)

    expect(confirmMock).toHaveBeenCalledTimes(1)
    const opts = confirmMock.mock.calls[0]![0] as { message: string }
    expect(opts.message).toContain('清空协议变体')
    expect(opts.message).toContain('短暂中断')

    const posted = postConfigMock.mock.calls[0]![0] as { buses: Array<Record<string, unknown>> }
    expect(posted.buses[0]).toMatchObject({
      port_name: 'COM1',
      protocol: 'iec104',
      variant: null,
      tcp_addr: null,
      opcua: null,
    })
  })

  it('用户取消确认时不写入', async () => {
    confirmMock.mockResolvedValue(false)
    const { loadBuses, changeBusProtocol } = useBusStep()
    await loadBuses()

    await expect(changeBusProtocol('iec104')).resolves.toBe(false)

    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('选择相同协议或未选中总线时不发请求', async () => {
    const { loadBuses, busPick, changeBusProtocol } = useBusStep()
    await loadBuses()

    await expect(changeBusProtocol('modbus')).resolves.toBe(false)
    busPick.value = ''
    await expect(changeBusProtocol('iec104')).resolves.toBe(false)

    expect(confirmMock).not.toHaveBeenCalled()
    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('后端校验报 error 时不落盘', async () => {
    validateConfigDraftMock.mockResolvedValue({ issues: [{ level: 'error', message: '协议与端口不匹配' }] })
    const { loadBuses, changeBusProtocol } = useBusStep()
    await loadBuses()

    await expect(changeBusProtocol('iec104')).resolves.toBe(false)

    expect(postConfigMock).not.toHaveBeenCalled()
  })
})
