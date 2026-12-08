import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { DeviceConfig, PointConfig } from '@/api/types'
import type { ScanResult } from '@/api/protocolTools'

const mocks = vi.hoisted(() => ({
  startScan: vi.fn(),
  getScanResult: vi.fn(),
  listScanResults: vi.fn(),
  deleteScanResult: vi.fn(),
  generatePointSuggestions: vi.fn(),
  batchImportPoints: vi.fn(),
  getConfig: vi.fn(),
  listDevices: vi.fn(),
  confirmAction: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@/api/protocolTools', () => ({
  startScan: (...args: unknown[]) => mocks.startScan(...args),
  getScanResult: (...args: unknown[]) => mocks.getScanResult(...args),
  listScanResults: (...args: unknown[]) => mocks.listScanResults(...args),
  deleteScanResult: (...args: unknown[]) => mocks.deleteScanResult(...args),
  generatePointSuggestions: (...args: unknown[]) => mocks.generatePointSuggestions(...args),
}))
vi.mock('@/api/acquisition/points', () => ({
  batchImportPoints: (...args: unknown[]) => mocks.batchImportPoints(...args),
}))
vi.mock('@/api/uplink/config', () => ({ getConfig: (...args: unknown[]) => mocks.getConfig(...args) }))
vi.mock('@/api/acquisition/devices', () => ({ listDevices: (...args: unknown[]) => mocks.listDevices(...args) }))
// 覆盖语义二次确认走统一确认框：这里只钉住「取消不写 / 确认才写」
vi.mock('@/utils/ui/confirm', () => ({ confirmAction: (...args: unknown[]) => mocks.confirmAction(...args) }))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: {
      warning: mocks.warning,
      success: mocks.success,
      error: mocks.error,
      info: mocks.info,
    },
  }
})

import WizardScanPanel from './WizardScanPanel.vue'

const device = {
  id: 'dev1',
  name: '电表 A',
  template: '三相电表',
  bus: 'COM1',
  protocol: 'modbus',
  address: '3',
  slave_id: 7,
  address_map: null,
  interval: 30,
} as unknown as DeviceConfig

const existingPoint = { id: 'dev1_0', name: '旧点位', device_id: 'dev1' } as unknown as PointConfig

/** 一条扫完的记录：地址 0 有响应，够生成一条建议 */
function doneScan(): ScanResult {
  return {
    id: 'scan-1',
    bus: 'COM1',
    slaveId: 7,
    regType: 'holding',
    startAddr: 0,
    endAddr: 99,
    total: 100,
    responded: 1,
    cells: [{ address: 0, responded: true, value: 12 }],
    createdAt: 0,
    status: 'done',
    progress: 100,
  }
}

function runningScan(): ScanResult {
  return { ...doneScan(), status: 'running', progress: 10 }
}

const wrappers: VueWrapper[] = []

function mountPanel(overrides: Record<string, unknown> = {}) {
  const wrapper = mount(WizardScanPanel, {
    props: { device, points: [existingPoint], scanSupported: true, ...overrides },
  })
  wrappers.push(wrapper)
  return wrapper
}

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

function button(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === text)
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target!
}

async function click(wrapper: VueWrapper, text: string) {
  await button(wrapper, text).trigger('click')
  await settle()
}

/** 扫完并生成建议，停在「批量建点位」之前 */
async function scanAndSuggest(wrapper: VueWrapper) {
  await click(wrapper, '开始扫描')
  vi.advanceTimersByTime(1000)
  await settle()
  await click(wrapper, '生成点位建议')
}

beforeEach(() => {
  vi.clearAllMocks()
  // 只伪造定时器，保留真实 setTimeout（flushPromises 依赖它）
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  mocks.listScanResults.mockResolvedValue([])
  mocks.listDevices.mockResolvedValue([])
  // MQTT 未启用 → 北向周期走兜底 60s，设备自身 30s 周期不会被收敛
  mocks.getConfig.mockResolvedValue({ buses: [], mqtt: { enabled: false } })
  mocks.startScan.mockResolvedValue('scan-1')
  mocks.getScanResult.mockResolvedValue(doneScan())
  mocks.generatePointSuggestions.mockResolvedValue([
    { id: 's1', name: '建议点位', address: '0', address_num: 2 },
  ])
  mocks.batchImportPoints.mockResolvedValue({ status: 'ok' })
  mocks.confirmAction.mockResolvedValue(true)
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  vi.useRealTimers()
})

describe('WizardScanPanel.vue — 按当前设备预填与扫描', () => {
  it('扫描参数按当前设备预填：总线钉死设备所在总线，从站取设备自身，区间留扫描页默认', async () => {
    // 现场风险：预填错了总线/从站会扫到别的设备上，扫出来的地址全部不可信。
    const wrapper = mountPanel()
    await settle()
    expect(wrapper.text()).toContain('按当前设备扫描：总线 COM1 · 协议 modbus · 从站 7')

    await click(wrapper, '开始扫描')
    expect(mocks.startScan).toHaveBeenCalledWith('COM1', 7, 'holding', 0, 99)
  })

  it('协议门控关闭时禁用扫描按钮，不给出必然失败的入口', async () => {
    const wrapper = mountPanel({ scanSupported: false })
    await settle()
    expect(button(wrapper, '开始扫描').attributes('disabled')).toBeDefined()
    await click(wrapper, '开始扫描')
    expect(mocks.startScan).not.toHaveBeenCalled()
  })

  it('批量建点位的目标设备固定为当前设备，采集周期取设备自身周期', async () => {
    // 现场风险：让用户再选一次设备就会把点位建到别的设备上；周期被默认值覆盖会打爆总线。
    const wrapper = mountPanel()
    await settle()
    await scanAndSuggest(wrapper)

    expect(wrapper.text()).not.toContain('选择目标设备')
    await click(wrapper, '批量建点位')
    expect(mocks.batchImportPoints).toHaveBeenCalledTimes(1)
    const drafts = mocks.batchImportPoints.mock.calls[0]![0] as PointConfig[]
    expect(drafts[0]).toMatchObject({
      id: 'dev1_0',
      device_id: 'dev1',
      bus: 'COM1',
      protocol: 'modbus',
      slave_id: 7,
      address_num: 0,
      function_code: 3,
      register_count: 2,
      interval: 30,
    })
  })
})

describe('WizardScanPanel.vue — 覆盖语义二次确认', () => {
  it('执行前提示同 ID 覆盖并列出将被覆盖的点位', async () => {
    const wrapper = mountPanel()
    await settle()
    await scanAndSuggest(wrapper)
    await click(wrapper, '批量建点位')

    const message = (mocks.confirmAction.mock.calls[0]![0] as { message: string }).message
    expect(message).toContain('同 ID 会覆盖已有点位')
    expect(message).toContain('本次将覆盖 1 个已有点位')
    expect(message).toContain('dev1_0')
  })

  it('取消确认时不调用批量接口，也不上抛创建结果', async () => {
    // 现场风险：覆盖不可撤销，取消后仍写网关等于把用户的「取消」当成「确定」。
    mocks.confirmAction.mockResolvedValue(false)
    const wrapper = mountPanel()
    await settle()
    await scanAndSuggest(wrapper)
    await click(wrapper, '批量建点位')

    expect(mocks.batchImportPoints).not.toHaveBeenCalled()
    expect(wrapper.emitted('created')).toBeUndefined()
  })

  it('确认后才写入网关，并上抛实际提交的点位供主组件回填', async () => {
    const wrapper = mountPanel()
    await settle()
    await scanAndSuggest(wrapper)
    await click(wrapper, '批量建点位')

    expect(mocks.batchImportPoints).toHaveBeenCalledTimes(1)
    const created = wrapper.emitted('created')
    expect(created).toHaveLength(1)
    expect((created![0]![0] as PointConfig[])[0]!.id).toBe('dev1_0')
  })
})

describe('WizardScanPanel.vue — 轮询与在途请求释放', () => {
  it('收起面板后停止轮询，不再拉取扫描进度', async () => {
    // 现场风险：面板关了还在轮询网关，扫描页与工作台同时开着会一直空耗低功耗网关。
    mocks.getScanResult.mockResolvedValue(runningScan())
    const wrapper = mountPanel()
    await settle()
    await click(wrapper, '开始扫描')

    vi.advanceTimersByTime(1000)
    await settle()
    vi.advanceTimersByTime(1000)
    await settle()
    const polled = mocks.getScanResult.mock.calls.length
    expect(polled).toBeGreaterThanOrEqual(2)

    await click(wrapper, '收起')
    expect(wrapper.emitted('close')).toHaveLength(1)

    vi.advanceTimersByTime(5000)
    await settle()
    expect(mocks.getScanResult.mock.calls.length).toBe(polled)
  })

  it('切换设备后停止轮询并清空上一台设备的扫描结果与建议', async () => {
    // 现场风险：换了设备还留着上一台的结果，点位建议会被批量建到新设备上。
    mocks.getScanResult.mockResolvedValue(runningScan())
    const wrapper = mountPanel()
    await settle()
    await click(wrapper, '开始扫描')
    vi.advanceTimersByTime(1000)
    await settle()
    const polled = mocks.getScanResult.mock.calls.length

    await wrapper.setProps({ device: { ...device, id: 'dev2', name: '电表 B', slave_id: 9 } })
    await settle()

    vi.advanceTimersByTime(5000)
    await settle()
    expect(mocks.getScanResult.mock.calls.length).toBe(polled)
    expect(wrapper.text()).toContain('从站 9')
    expect(wrapper.findComponent({ name: 'RegisterScanGrid' }).exists()).toBe(false)
  })

  it('扫描请求在飞时收起面板：请求返回后不再开启轮询', async () => {
    // 现场风险：组件已卸载才 beginPoll，订阅会永久挂在共享调度器上继续轮询。
    let resolveStart: ((id: string) => void) | undefined
    mocks.startScan.mockImplementation(() => new Promise<string>((resolve) => { resolveStart = resolve }))
    const wrapper = mountPanel()
    await settle()
    await click(wrapper, '开始扫描')

    await click(wrapper, '收起')
    resolveStart?.('scan-1')
    await settle()

    vi.advanceTimersByTime(5000)
    await settle()
    expect(mocks.getScanResult).not.toHaveBeenCalled()
  })
})
