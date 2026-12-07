import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { KeepAlive, defineComponent, h, ref } from 'vue'
import { ElMessage } from 'element-plus'

vi.mock('@/api/protocolTools', () => ({
  scanBus: vi.fn(),
  scanBusStream: vi.fn(),
  canStreamScan: vi.fn(),
}))
vi.mock('@/api/acquisition/protocols', () => ({
  listProtocolCapabilities: vi.fn(),
}))
vi.mock('@/composables/acquisition/useDebugTargets', () => ({
  useDebugTargets: () => ({
    buses: ref([{ port_name: '/dev/ttyUSB0', protocol: 'modbus' }]),
    busOptions: ref([{ label: '调试总线', value: '/dev/ttyUSB0' }]),
    loading: ref(false),
    selectedBus: ref('/dev/ttyUSB0'),
  }),
}))
// 扫描结果「一键转配置」统一跳接入工作台：这里只验证跳转目标与一次性预填参数
const routerMocks = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerMocks.push }),
}))

import SlaveScan from './SlaveScan.vue'
import {
  scanBus,
  scanBusStream,
  canStreamScan,
  type SlaveScanResult,
} from '@/api/protocolTools'
import { listProtocolCapabilities } from '@/api/acquisition/protocols'
import { resetProtocolCapsCache } from '@/composables/acquisition/useProtocolCaps'

/**
 * P0-2 契约 §7：扫描模式选择的回归钉子——
 * 环境支持流式时走 SSE（逐格点亮 + AbortSignal 可停止）；
 * 旧浏览器 / Tauri（canStreamScan=false）回落阻塞 scanBus，不建流。
 */
const online: SlaveScanResult = { slaveId: 2, responded: true, deviceName: null, funcCode: '03', latencyMs: 7 }

async function mountAndClickScan() {
  const wrapper = mount(SlaveScan)
  await flushPromises()
  const btn = wrapper.findAll('button').find((b) => b.text() === '扫描')
  expect(btn).toBeTruthy()
  await btn!.trigger('click')
  await flushPromises()
  return wrapper
}

describe('SlaveScan 扫描模式选择（p0-2 §7）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 协议能力元数据是模块级单例：本页已改走 useProtocolCaps，
    // 不复位的话上一条用例灌进去的能力位会被下一条误认为「已加载」
    resetProtocolCapsCache()
    // 默认：modbus 支持从站扫描，既有扫描流程测试不受门控影响
    vi.mocked(listProtocolCapabilities).mockResolvedValue([
      { name: 'modbus', capabilities: { supports_batch_read: true, supports_frame_extract: true, supports_write: true, supports_scan_slaves: true, supports_register_scan: true, supports_auto_detect: true, supports_write_multi: false, supports_diag: false } },
    ])
  })

  it('环境支持流式：走 scanBusStream（带 AbortSignal），summary 落地渲染', async () => {
    vi.mocked(canStreamScan).mockReturnValue(true)
    vi.mocked(scanBusStream).mockImplementation(async (_bus, _s, _e, handlers) => {
      handlers.onStarted?.({
        bus: '/dev/ttyUSB0', rangeStart: 1, rangeEnd: 20, total: 20,
        timeoutMs: 500, intervalMs: 50, startedAtMs: 1000,
      })
      handlers.onSlave?.({ slaveId: 1, responded: false })
      handlers.onSlave?.(online)
      handlers.onSummary?.({
        bus: '/dev/ttyUSB0', scanned: 20, found: 1, noise: 0, durationMs: 1200,
        results: [{ slaveId: 1, responded: false }, online],
      })
    })

    const wrapper = await mountAndClickScan()

    expect(scanBusStream).toHaveBeenCalledOnce()
    const [bus, rangeStart, rangeEnd, handlers] = vi.mocked(scanBusStream).mock.calls[0]!
    expect(bus).toBe('/dev/ttyUSB0')
    expect(rangeStart).toBe(1)
    expect(rangeEnd).toBe(20)
    expect(handlers.signal).toBeInstanceOf(AbortSignal)
    expect(scanBus).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('发现 1 台设备')
  })

  it('环境不支持流式（canStreamScan=false）：回落阻塞 scanBus，不建流', async () => {
    vi.mocked(canStreamScan).mockReturnValue(false)
    vi.mocked(scanBus).mockResolvedValue([{ slaveId: 1, responded: false }, online])

    const wrapper = await mountAndClickScan()

    expect(scanBus).toHaveBeenCalledWith('/dev/ttyUSB0', 1, 20)
    expect(scanBusStream).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('发现 1 台设备')
  })

  it('扫描中按钮变「停止」，点击调 abort（已扫部分保留）', async () => {
    vi.mocked(canStreamScan).mockReturnValue(true)
    vi.mocked(scanBusStream).mockImplementation(async (_bus, _s, _e, handlers) => {
      handlers.onSlave?.(online)
      // 挂起直到用户停止（真实场景是等待总线响应/心跳）
      await new Promise<void>((resolve) => {
        if (handlers.signal?.aborted) return resolve()
        handlers.signal?.addEventListener('abort', () => resolve())
      })
    })

    const wrapper = mount(SlaveScan)
    await flushPromises()
    const scanBtn = wrapper.findAll('button').find((b) => b.text() === '扫描')
    await scanBtn!.trigger('click')
    await flushPromises()

    const stopBtn = wrapper.findAll('button').find((b) => b.text() === '停止')
    expect(stopBtn).toBeTruthy()
    // 已扫的格子已点亮
    expect(wrapper.text()).toContain('已扫 1 / 20')

    await stopBtn!.trigger('click')
    await flushPromises()

    const handlers = vi.mocked(scanBusStream).mock.calls[0]![3]
    expect(handlers.signal?.aborted).toBe(true)
    // 停止后按钮恢复「扫描」，可再次发起
    expect(wrapper.findAll('button').some((b) => b.text() === '扫描')).toBe(true)
  })

  /**
   * DD-48 回归钉子：failed 是与 summary 互斥的终态。
   * 失败时不得弹「扫描完成」success toast，必须弹 error 并把带处置建议的原因常驻展示。
   */
  it('流式 failed：不弹「扫描完成」，弹 error，原因常驻页面', async () => {
    const successSpy = vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
    const errorSpy = vi.spyOn(ElMessage, 'error').mockImplementation(() => ({ close: vi.fn() }) as never)
    vi.mocked(canStreamScan).mockReturnValue(true)
    vi.mocked(scanBusStream).mockImplementation(async (_bus, _s, _e, handlers) => {
      handlers.onSlave?.({ slaveId: 1, responded: false })
      handlers.onFailed?.({
        error: 'bus_offline', message: '总线掉线，请检查接线', scanned: 1, total: 20,
      })
    })

    const wrapper = await mountAndClickScan()

    expect(successSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('总线掉线，请检查接线')
    successSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('KeepAlive 切走页签时中止扫描：不在后台继续探测、占用总线', async () => {
    vi.mocked(canStreamScan).mockReturnValue(true)
    vi.mocked(scanBusStream).mockImplementation(async (_bus, _s, _e, handlers) => {
      handlers.onSlave?.(online)
      await new Promise<void>((resolve) => {
        if (handlers.signal?.aborted) return resolve()
        handlers.signal?.addEventListener('abort', () => resolve())
      })
    })

    // 采集调试台把本页放在 KeepAlive 里：切走只触发 onDeactivated，不会卸载
    const show = ref(true)
    const Host = defineComponent({
      components: { SlaveScan },
      setup: () => () => h(KeepAlive, null, { default: () => (show.value ? h(SlaveScan) : null) }),
    })
    const wrapper = mount(Host)
    await flushPromises()
    const scanBtn = wrapper.findAll('button').find((b) => b.text() === '扫描')
    await scanBtn!.trigger('click')
    await flushPromises()

    const handlers = vi.mocked(scanBusStream).mock.calls[0]![3]
    expect(handlers.signal?.aborted).toBe(false)

    show.value = false
    await flushPromises()

    expect(handlers.signal?.aborted).toBe(true)
  })

  it('流式 aborted：不弹「扫描完成」success，弹 warning 提前停止', async () => {
    const successSpy = vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
    const warningSpy = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({ close: vi.fn() }) as never)
    vi.mocked(canStreamScan).mockReturnValue(true)
    vi.mocked(scanBusStream).mockImplementation(async (_bus, _s, _e, handlers) => {
      handlers.onSlave?.(online)
      handlers.onAborted?.({ reason: 'duration_cap', scanned: 1, total: 20 })
    })

    await mountAndClickScan()

    expect(successSpy).not.toHaveBeenCalled()
    expect(warningSpy).toHaveBeenCalledTimes(1)
    expect(warningSpy.mock.calls[0]![0]).toContain('达到时长上限')
    successSpy.mockRestore()
    warningSpy.mockRestore()
  })
})

/**
 * 审查#3b：从站扫描能力门控。
 * DLT645/CJT188 等协议未实现从站扫描，前端应按协议能力位禁用按钮并给出提示，
 * 而非等后端返回错误。能力元数据缺失（未加载/加载失败）时同样禁用：
 * 后端仅对 Modbus 总线开放扫描，放行等于给用户一个「点了必然失败」的按钮。
 */
describe('SlaveScan 协议能力门控（#3b）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 单例复位：每条用例各自声明能力位 / 加载失败，不受上一条影响
    resetProtocolCapsCache()
  })

  it('协议 supports_scan_slaves=true：扫描按钮可用，无禁用提示', async () => {
    vi.mocked(listProtocolCapabilities).mockResolvedValue([
      { name: 'modbus', capabilities: { supports_batch_read: true, supports_frame_extract: true, supports_write: true, supports_scan_slaves: true, supports_register_scan: true, supports_auto_detect: true, supports_write_multi: false, supports_diag: false } },
    ])
    const wrapper = mount(SlaveScan)
    await flushPromises()
    const btn = wrapper.findAll('button').find((b) => b.text() === '扫描')!
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).not.toContain('不支持从站扫描')
  })

  it('协议 supports_scan_slaves=false：扫描按钮禁用，展示「不支持从站扫描」提示', async () => {
    vi.mocked(listProtocolCapabilities).mockResolvedValue([
      { name: 'modbus', capabilities: { supports_batch_read: true, supports_frame_extract: true, supports_write: true, supports_scan_slaves: false, supports_register_scan: false, supports_auto_detect: false, supports_write_multi: false, supports_diag: false } },
    ])
    const wrapper = mount(SlaveScan)
    await flushPromises()
    const btn = wrapper.findAll('button').find((b) => b.text() === '扫描')!
    expect(btn.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('不支持从站扫描')
    // 口径钉子（C2）：协议语义上不适用 ≠ 尚未实现，现场不得误判为缺功能
    expect(wrapper.text()).toContain('从站扫描不适用（不是尚未实现）')
    expect(wrapper.text()).toContain('当前总线协议（modbus）不支持从站扫描')
  })

  it('能力元数据加载失败：按不支持处理，扫描按钮禁用并提示加载失败', async () => {
    vi.mocked(listProtocolCapabilities).mockRejectedValue(new Error('network'))
    const wrapper = mount(SlaveScan)
    await flushPromises()
    const btn = wrapper.findAll('button').find((b) => b.text() === '扫描')!
    expect(btn.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('协议能力元数据加载失败')
  })
})

/**
 * FE-10：扫描结果「一键转配置」统一打开接入工作台（?tool=onboarding），
 * 扫描到的总线与从站地址走一次性预填键（onb_bus / onb_slave），不占用会话键 bus / device。
 */
describe('SlaveScan 一键转配置入口（FE-10）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetProtocolCapsCache()
    vi.mocked(listProtocolCapabilities).mockResolvedValue([
      { name: 'modbus', capabilities: { supports_batch_read: true, supports_frame_extract: true, supports_write: true, supports_scan_slaves: true, supports_register_scan: true, supports_auto_detect: true, supports_write_multi: false, supports_diag: false } },
    ])
  })

  it('点击有响应的从站：跳接入工作台并带上总线与从站地址预填', async () => {
    vi.mocked(canStreamScan).mockReturnValue(false)
    vi.mocked(scanBus).mockResolvedValue([{ slaveId: 1, responded: false }, online])

    const wrapper = await mountAndClickScan()
    const cell = wrapper.findAll('.cell').find((c) => c.text().includes('2'))
    expect(cell, '应渲染出有响应的从站格子').toBeTruthy()
    await cell!.trigger('click')
    await flushPromises()

    expect(routerMocks.push).toHaveBeenCalledWith({
      name: 'ConfigHub',
      query: {
        tab: 'quick-setup',
        tool: 'onboarding',
        onb_bus: '/dev/ttyUSB0',
        onb_slave: 2,
      },
    })
  })
})
