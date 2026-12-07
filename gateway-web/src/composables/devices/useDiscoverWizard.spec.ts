/**
 * 设备发现向导数据层契约。
 *
 * 向导的价值是把「扫描 → 勾选 → 批量建档」压缩在一次流程里，风险点也集中在这三段：
 * - 选总线时扫描范围要复位（沿用上一台总线的范围会漏扫）；
 * - 无总线时可就地快速新增，字段用工业默认值补齐，写回失败要给出处置入口；
 * - 扫描只把「有响应」的从站带入下一步，导入按并发上限逐台建档并如实统计成败。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'

const msg = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }))
const showToast = vi.hoisted(() => vi.fn())
const routerPush = vi.hoisted(() => vi.fn())
const getConfig = vi.hoisted(() => vi.fn())
const postConfig = vi.hoisted(() => vi.fn())
const validateConfigDraft = vi.hoisted(() => vi.fn())
const createDevice = vi.hoisted(() => vi.fn())
const scanBus = vi.hoisted(() => vi.fn())
const protocolType = vi.hoisted(() => vi.fn((p: string) => p === 'modbus' ? 'primary' : 'info'))
const protocolDefaultTimeoutMs = vi.hoisted(() => vi.fn(() => 1500))
const protocolTransportOf = vi.hoisted(() => vi.fn((p: string) => (p === 'iec104' ? 'tcp' : 'serial')))
const extractErrorReason = vi.hoisted(() => vi.fn((e: unknown, fallback: string) => (e as Error)?.message || fallback))

vi.mock('vue-router', () => ({ useRouter: () => ({ push: routerPush }) }))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})
vi.mock('@/composables/core/useErrorDisplay', () => ({ useErrorDisplay: () => ({ showToast }) }))
vi.mock('@/api/uplink/config', () => ({ getConfig, postConfig, validateConfigDraft }))
vi.mock('./protocolMeta', () => ({ protocolType, protocolDefaultTimeoutMs, protocolTransportOf }))
vi.mock('@/api/acquisition/devices', () => ({ createDevice }))
vi.mock('@/api/protocolTools/slaveScan', () => ({
  scanBus,
  respondedSlaves: (list: Array<{ responded: boolean }>) => list.filter((r) => r.responded),
}))
vi.mock('@/utils/error/errorHandler', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/error/errorHandler')>()),
  extractErrorReason,
}))

import { useDiscoverWizard } from './useDiscoverWizard'

type Api = ReturnType<typeof useDiscoverWizard>
const wrappers: Array<{ unmount: () => void }> = []

async function harness(): Promise<Api> {
  let api!: Api
  const Comp = defineComponent({
    setup() {
      api = useDiscoverWizard()
      return () => h('div')
    },
  })
  const wrapper = mount(Comp)
  wrappers.push(wrapper)
  await flushPromises()
  return api
}

const buses = [
  { port_name: 'COM1', protocol: 'modbus', baud_rate: 9600 },
  { port_name: 'COM2', protocol: 'dlt645', baud_rate: 2400 },
]

function slave(slaveId: number, responded: boolean) {
  return { slaveId, responded }
}

describe('useDiscoverWizard — 总线选择与快速新增', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfig.mockResolvedValue({ buses })
    postConfig.mockResolvedValue({ status: 'ok' })
    validateConfigDraft.mockResolvedValue({ valid: true, errors: 0, warnings: 0, issues: [] })
    createDevice.mockResolvedValue({})
    scanBus.mockResolvedValue([])
    protocolDefaultTimeoutMs.mockReset().mockReturnValue(1500)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('挂载即加载总线；表格行附带 name=port_name 供选择逻辑复用', async () => {
    const api = await harness()

    expect(getConfig).toHaveBeenCalledTimes(1)
    expect(api.busNames.value).toEqual(['COM1', 'COM2'])
    expect(api.busTable.value[0]).toMatchObject({ name: 'COM1', port_name: 'COM1' })
  })

  it('加载失败时给出动作语境提示，列表保持为空', async () => {
    getConfig.mockRejectedValue(new Error('permission denied'))
    const api = await harness()

    expect(showToast).toHaveBeenCalledWith(expect.any(Error), '加载总线配置失败')
    expect(api.busTable.value).toEqual([])
  })

  it('选择总线进入下一步，并把扫描范围复位到 1~247', async () => {
    const api = await harness()
    api.scanForm.value.start = 50
    api.scanForm.value.end = 100

    api.selectBus({ name: 'COM1', ...buses[0]! } as never)

    expect(api.step.value).toBe(1)
    expect(api.selectedBus.value).toMatchObject({ name: 'COM1' })
    expect(api.scanForm.value).toEqual({ start: 1, end: 247 })
    expect(api.scanCount.value).toBe(247)
  })

  it('扫描范围计数随起止变化，倒序时钳到 0', async () => {
    const api = await harness()
    api.scanForm.value.start = 10
    api.scanForm.value.end = 20
    expect(api.scanCount.value).toBe(11)

    api.scanForm.value.start = 30
    api.scanForm.value.end = 20
    expect(api.scanCount.value).toBe(0)
  })

  it('快速新增：端口为空或已存在时只提示不写配置', async () => {
    const api = await harness()

    api.quickBus.value.port_name = '   '
    expect(await api.quickAddBus()).toBe(false)
    expect(msg.warning).toHaveBeenCalledWith('请先选择或输入串口端口')

    api.quickBus.value.port_name = 'COM1'
    expect(await api.quickAddBus()).toBe(false)
    expect(String(msg.warning.mock.calls[1]![0])).toContain('已存在')
    expect(postConfig).not.toHaveBeenCalled()
  })

  it('快速新增成功：三字段建档，其余串口参数用工业默认值，并刷新列表', async () => {
    const api = await harness()
    api.quickBus.value = { port_name: ' COM9 ', baud_rate: 19200, protocol: 'modbus' }

    expect(await api.quickAddBus()).toBe(true)
    expect(postConfig).toHaveBeenCalledTimes(1)
    const payload = postConfig.mock.calls[0]![0] as { buses: Array<Record<string, unknown>> }
    expect(payload.buses).toHaveLength(3)
    expect(payload.buses[2]).toMatchObject({
      port_name: 'COM9',
      baud_rate: 19200,
      protocol: 'modbus',
      parity: 'none',
      data_bits: 8,
      stop_bits: 1,
      timeout_ms: 1500,
      retry_count: 2,
      retry_delay_ms: 200,
      de_pin: null,
      modbus_mode: 'rtu',
      channel_capacity: 128,
    })
    expect(protocolDefaultTimeoutMs).toHaveBeenCalledWith('modbus')
    // 提交前走后端校验，规则不在前端维护副本
    expect(validateConfigDraft).toHaveBeenCalledTimes(1)
    // 新增后重新拉取，向导里能立即选到（首次加载 + 新增前读 + 新增后刷新）
    expect(getConfig).toHaveBeenCalledTimes(3)
    expect(String(msg.success.mock.calls[0]![0])).toContain('已新增总线 COM9')
  })

  it('快速新增网络类协议：缺对端地址时拦截，填了才写入 tcp_addr', async () => {
    const api = await harness()
    api.quickBus.value = { port_name: 'iec104_1', baud_rate: 9600, protocol: 'iec104' }

    expect(await api.quickAddBus()).toBe(false)
    expect(String(msg.warning.mock.calls[0]![0])).toContain('对端地址')
    expect(postConfig).not.toHaveBeenCalled()

    api.quickBus.value.tcp_addr = '192.168.1.10:2404'
    expect(await api.quickAddBus()).toBe(true)
    const payload = postConfig.mock.calls[0]![0] as { buses: Array<Record<string, unknown>> }
    expect(payload.buses[2]).toMatchObject({ port_name: 'iec104_1', tcp_addr: '192.168.1.10:2404' })
  })

  it('快速新增写回失败：带出后端原因并指向运行参数页', async () => {
    postConfig.mockRejectedValue(new Error('磁盘只读'))
    const api = await harness()
    api.quickBus.value = { port_name: 'COM9', baud_rate: 9600, protocol: 'modbus' }

    expect(await api.quickAddBus()).toBe(false)
    const text = String(msg.error.mock.calls[0]![0])
    expect(text).toContain('磁盘只读')
    expect(text).toContain('系统设置 → 运行参数')
    expect(api.quickAdding.value).toBe(false)
  })
})

describe('useDiscoverWizard — 扫描与导入', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfig.mockResolvedValue({ buses })
    postConfig.mockResolvedValue({ status: 'ok' })
    createDevice.mockResolvedValue({})
    scanBus.mockResolvedValue([])
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('未选总线直接扫描时提示，不发请求', async () => {
    const api = await harness()

    await api.doScan()
    expect(msg.warning).toHaveBeenCalledWith('请先选择总线')
    expect(scanBus).not.toHaveBeenCalled()
  })

  it('扫描只把有响应的从站带入下一步，并生成可直接导入的设备行', async () => {
    scanBus.mockResolvedValue([slave(1, true), slave(2, false), slave(3, true)])
    const api = await harness()
    api.selectBus({ name: 'COM1', ...buses[0]! } as never)
    api.scanForm.value = { start: 1, end: 3 }

    await api.doScan()

    expect(scanBus).toHaveBeenCalledWith('COM1', 1, 3)
    expect(api.scanResult.value).toMatchObject({ status: 'ok', bus: 'COM1', scanned: 3 })
    expect(api.foundDevices.value).toEqual([
      { uid: 'COM1_1_0', slave_id: 1, protocol: 'modbus', name: 'COM1_slave_1', id: '', bus: 'COM1' },
      { uid: 'COM1_3_1', slave_id: 3, protocol: 'modbus', name: 'COM1_slave_3', id: '', bus: 'COM1' },
    ])
    expect(api.step.value).toBe(2)
    expect(String(msg.success.mock.calls[0]![0])).toContain('发现 2 台设备')
    expect(api.scanning.value).toBe(false)
  })

  it('总线协议缺省时按 modbus 处理', async () => {
    scanBus.mockResolvedValue([slave(1, true)])
    const api = await harness()
    api.selectBus({ name: 'COM3', port_name: 'COM3' } as never)

    await api.doScan()
    expect(api.foundDevices.value[0]!.protocol).toBe('modbus')
  })

  it('扫描失败保留处置建议，并把后端原因带出来', async () => {
    scanBus.mockRejectedValue(new Error('bus busy'))
    const api = await harness()
    api.selectBus({ name: 'COM1', ...buses[0]! } as never)

    await api.doScan()

    expect(showToast).toHaveBeenCalledWith(expect.any(Error), '扫描失败，请检查总线连接')
    expect(api.scanning.value).toBe(false)
    expect(api.step.value).toBe(1)
  })

  it('未勾选设备时导入提示，不建档', async () => {
    const api = await harness()

    await api.doImport()
    expect(msg.warning).toHaveBeenCalledWith('请至少选择一台设备')
    expect(createDevice).not.toHaveBeenCalled()
  })

  it('批量导入：缺省 id/名称时按「总线_从站」补齐，全部成功提示成功数', async () => {
    const api = await harness()
    api.onSelectionChange([
      { uid: 'COM1_1_0', slave_id: 1, protocol: 'modbus', name: '', id: '', bus: 'COM1' },
      { uid: 'COM1_2_1', slave_id: 2, protocol: 'modbus', name: '自定义名', id: 'dev-x', bus: 'COM1' },
    ])

    await api.doImport()

    expect(createDevice).toHaveBeenCalledTimes(2)
    expect(createDevice).toHaveBeenCalledWith(expect.objectContaining({
      id: 'COM1_slave_1', name: 'Slave_1', bus: 'COM1', address: '1', slave_id: 1,
    }))
    expect(createDevice).toHaveBeenCalledWith(expect.objectContaining({
      id: 'dev-x', name: '自定义名', address: '2', slave_id: 2,
    }))
    expect(api.importedCount.value).toBe(2)
    expect(api.importDone.value).toBe(true)
    expect(api.importing.value).toBe(false)
    expect(msg.success).toHaveBeenCalledWith('导入完成：成功 2 台')
  })

  it('部分失败时如实提示成功/失败台数', async () => {
    createDevice
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('duplicate'))
    const api = await harness()
    api.onSelectionChange([
      { uid: 'a', slave_id: 1, protocol: 'modbus', name: 'A', id: 'a', bus: 'COM1' },
      { uid: 'b', slave_id: 2, protocol: 'modbus', name: 'B', id: 'b', bus: 'COM1' },
    ])

    await api.doImport()

    expect(api.importedCount.value).toBe(1)
    expect(msg.warning).toHaveBeenCalledWith('导入完成：成功 1 台，失败 1 台')
    expect(api.importing.value).toBe(false)
  })

  it('reset 回到第一步并清空扫描/导入结果，同时重新拉取总线', async () => {
    const api = await harness()
    api.step.value = 3
    api.selectedBus.value = { name: 'COM1' } as never
    api.foundDevices.value = [{ uid: 'x', slave_id: 1, protocol: 'modbus', name: 'x', id: '', bus: 'COM1' }]
    api.selectedDevices.value = api.foundDevices.value
    api.importDone.value = true
    api.importedCount.value = 1

    api.reset()
    await flushPromises()

    expect(api.step.value).toBe(0)
    expect(api.selectedBus.value).toBeNull()
    expect(api.foundDevices.value).toEqual([])
    expect(api.selectedDevices.value).toEqual([])
    expect(api.importDone.value).toBe(false)
    expect(api.importedCount.value).toBe(0)
    expect(getConfig).toHaveBeenCalledTimes(2)
  })

  it('跳转设备列表与协议标签色沿用统一映射', async () => {
    const api = await harness()

    api.goDevices()
    expect(routerPush).toHaveBeenCalledWith('/devices')
    expect(api.protocolTagType('modbus')).toBe('primary')
    expect(api.protocolTagType('dlt645')).toBe('info')
  })
})
