/**
 * 采集诊断页（TaskDiagnosis.vue）行为测试。
 *
 * 这页的价值在于「先选设备再选点位」的两级定位，以及诊断结论如实展示：
 * - 只有一台设备时自动选中并加载点位（少一次点击）；
 * - 快速切换设备时旧设备的点位响应不得覆盖新选择（否则诊断会打错点位）；
 * - 无设备 / 无点位时给出可直达的处置入口，而不是空下拉；
 * - 诊断结果完全来自后端，前端只做状态词映射与步骤进度动画。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'

const msg = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }))
const diagnosePointView = vi.hoisted(() => vi.fn())
const listPoints = vi.hoisted(() => vi.fn())
const pushMock = vi.hoisted(() => vi.fn())
/**
 * 统一对象会话（设备/点位）在测试里用可控 ref 替代：本 spec 只验证组件如何消费会话，
 * 会话自身的 URL 双向同步由 useObjectSession.spec.ts 覆盖（该文件现已存在）。
 */
const sess = vi.hoisted(() => ({
  device: null as unknown as { value: string },
  point: null as unknown as { value: string },
  devices: null as unknown as { value: Array<{ id: string; name: string }> },
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})
vi.mock('@/api/diagnostics/view', () => ({ diagnosePointView }))
vi.mock('@/api/acquisition/points', () => ({ listPoints }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: pushMock }) }))
vi.mock('@/composables/acquisition/useObjectSession', async () => {
  const { ref } = await vi.importActual<typeof import('vue')>('vue')
  sess.device = ref('')
  sess.point = ref('')
  sess.devices = ref([])
  return {
    useObjectSession: () => ({
      devices: sess.devices,
      device: sess.device,
      point: sess.point,
      loading: ref(false),
    }),
  }
})

import TaskDiagnosis from './TaskDiagnosis.vue'

const devices = [
  { id: 'dev1', name: '电表 A' },
  { id: 'dev2', name: '电表 B' },
]
const points = [
  { id: 'p1', name: '电压' },
  { id: 'p2', name: '电流' },
]

function diagResult(patch: Record<string, unknown> = {}) {
  return {
    lastCheckAt: 1_700_000_000_000,
    status: 'healthy',
    suggestion: '链路与数据解析均正常',
    steps: [
      { name: '通信链路', message: '串口已打开', status: 'pass' },
      { name: '从站响应', message: '从站正常回应', status: 'pass' },
    ],
    ...patch,
  }
}

const wrappers: Array<{ unmount: () => void }> = []

async function mountPage(): Promise<{ wrapper: ReturnType<typeof mount> }> {
  const wrapper = mount(TaskDiagnosis, {
    global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function state(wrapper: ReturnType<typeof mount>): any {
  // @ts-expect-error 访问 script setup 内部状态
  return wrapper.vm.$.setupState
}

describe('TaskDiagnosis — 设备 / 点位联动', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sess.device.value = ''
    sess.point.value = ''
    sess.devices.value = devices
    listPoints.mockResolvedValue(points)
    diagnosePointView.mockResolvedValue(diagResult())
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
    vi.useRealTimers()
  })

  it('会话未给出设备时不加载点位；选定设备后加载该设备点位', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    expect(s.devices).toHaveLength(2)
    expect(s.selectedDevice).toBe('')
    expect(listPoints).not.toHaveBeenCalled()

    sess.device.value = 'dev1'
    await flushPromises()
    expect(listPoints).toHaveBeenCalledWith('dev1')
    expect(s.points).toEqual(points)
    expect(s.loadingPoints).toBe(false)
  })

  it('会话已给出设备（深链/单设备回退）时自动加载该设备点位', async () => {
    sess.devices.value = [devices[0]!]
    sess.device.value = 'dev1'
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    expect(s.selectedDevice).toBe('dev1')
    expect(listPoints).toHaveBeenCalledWith('dev1')
    expect(s.points).toEqual(points)
  })

  it('切换设备清空已选点位与旧诊断结果', async () => {
    sess.device.value = 'dev1'
    const { wrapper } = await mountPage()
    const s = state(wrapper)
    s.selectedPoint = 'p1'
    s.result = diagResult()

    sess.device.value = 'dev2'
    await flushPromises()

    expect(s.selectedPoint).toBe('')
    expect(s.result).toBeNull()
    expect(listPoints).toHaveBeenCalledWith('dev2')
  })

  it('快速切换设备时旧响应被丢弃（避免 A 设备点位显示在 B 设备下）', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    let resolveOld: (v: unknown) => void = () => {}
    listPoints.mockImplementation((id: string) => {
      if (id === 'dev1') return new Promise((r) => { resolveOld = r })
      return Promise.resolve([{ id: 'b1', name: 'B 点位' }])
    })

    const old = s.loadPointsForDevice('dev1')
    const fresh = s.loadPointsForDevice('dev2')
    await fresh
    resolveOld([{ id: 'a1', name: 'A 点位' }])
    await old
    await flushPromises()

    expect(s.points).toEqual([{ id: 'b1', name: 'B 点位' }])
    expect(s.loadingPoints).toBe(false)
  })

  it('无设备时展示空态与唯一下一步（去设备列表新增）', async () => {
    sess.devices.value = []
    const { wrapper } = await mountPage()

    const empty = wrapper.find('.diag-empty')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('当前网关还没有设备')
    const btn = empty.findAll('button').find((b) => b.text().includes('去设备列表新增'))
    expect(btn).toBeTruthy()
    await btn!.trigger('click')
    expect(pushMock).toHaveBeenCalledWith({
      name: 'DeviceHub',
      query: { tab: 'devices' },
    })
  })

  it('设备下没有点位时展示空态与唯一下一步（去点位管理新增）', async () => {
    sess.devices.value = [devices[0]!]
    sess.device.value = 'dev1'
    listPoints.mockResolvedValue([])
    const { wrapper } = await mountPage()

    const empty = wrapper.find('.diag-empty')
    expect(empty.text()).toContain('下还没有点位')
    const btn = empty.findAll('button').find((b) => b.text().includes('去点位管理新增'))
    expect(btn).toBeTruthy()
    await btn!.trigger('click')
    expect(pushMock).toHaveBeenCalledWith({
      name: 'PointHub',
      query: { tab: 'points', device: 'dev1' },
    })
  })

  it('加载点位失败时提示并停止 loading', async () => {
    sess.device.value = 'dev1'
    listPoints.mockRejectedValue(new Error('device offline'))
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    await flushPromises()

    expect(String(msg.error.mock.calls[0]![0])).toContain('加载设备点位失败')
    expect(s.loadingPoints).toBe(false)
    expect(s.points).toEqual([])
  })
})

describe('TaskDiagnosis — 诊断执行与结果展示', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sess.device.value = 'dev1'
    sess.point.value = ''
    sess.devices.value = [devices[0]!]
    listPoints.mockResolvedValue(points)
    diagnosePointView.mockResolvedValue(diagResult())
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
    vi.useRealTimers()
  })

  it('调用后端诊断并逐步推进步骤：结束后 loading 关闭、步骤停在末项', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)
    s.selectedPoint = 'p1'

    vi.useFakeTimers()
    await s.runDiagnosis()
    expect(diagnosePointView).toHaveBeenCalledWith('p1')
    expect(s.result).toMatchObject({ status: 'healthy', suggestion: '链路与数据解析均正常' })
    expect(s.result.steps).toHaveLength(2)
    expect(s.diagnosing).toBe(true)
    expect(s.activeStep).toBe(0)

    await vi.advanceTimersByTimeAsync(400)
    expect(s.activeStep).toBe(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(s.activeStep).toBe(2)
    await vi.advanceTimersByTimeAsync(400)
    expect(s.activeStep).toBe(2)
    expect(s.diagnosing).toBe(false)
  })

  it('状态词映射：healthy/degraded/offline → 徽章色与中文', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    s.result = diagResult({ status: 'healthy' })
    expect(s.statusType).toBe('success')
    expect(s.statusLabel).toBe('健康')

    s.result = diagResult({ status: 'degraded' })
    expect(s.statusType).toBe('warning')
    expect(s.statusLabel).toBe('降级')

    s.result = diagResult({ status: 'offline' })
    expect(s.statusType).toBe('danger')
    expect(s.statusLabel).toBe('离线')

    s.result = null
    expect(s.statusType).toBe('info')
    expect(s.statusLabel).toBe('')
  })

  it('诊断失败后显示查看报文 / 编辑点位，编辑深链直接带 action=edit', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)
    s.selectedDevice = 'dev1'
    s.selectedPoint = 'p1'
    await flushPromises()
    s.result = diagResult({ status: 'offline', steps: [{ name: '从站响应', status: 'fail' }] })
    await nextTick()
    await flushPromises()

    const buttons = wrapper.findAll('button')
    const packet = buttons.find((b) => b.text().includes('查看报文'))
    const edit = buttons.find((b) => b.text().includes('编辑点位'))
    expect(packet).toBeTruthy()
    expect(edit).toBeTruthy()
    await edit!.trigger('click')
    expect(pushMock).toHaveBeenCalledWith(expect.objectContaining({
      name: 'PointHub',
      query: expect.objectContaining({ action: 'edit', point: 'p1' }),
    }))

    s.result = diagResult({ status: 'healthy' })
    await flushPromises()
    expect(wrapper.findAll('button').some((b) => b.text().trim() === '编辑点位')).toBe(false)
  })

  it('步骤状态词映射到 Element Plus 的进度状态', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    expect(s.stepStatus('pass')).toBe('success')
    expect(s.stepStatus('fail')).toBe('error')
    expect(s.stepStatus('warning')).toBe('warning')
    expect(s.stepStatus('pending')).toBe('process')
  })

  it('结果标题优先显示点位名称，找不到名称时回退 ID', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    s.selectedPoint = 'p1'
    expect(s.selectedPointName).toBe('电压')

    s.selectedPoint = 'p9'
    expect(s.selectedPointName).toBe('p9')
  })

  it('重新选择点位会清空上一次诊断结果', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)
    s.result = diagResult()

    s.selectedPoint = 'p2'
    await flushPromises()
    expect(s.result).toBeNull()
  })

  it('未选点位时开始诊断是空操作', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)

    await s.runDiagnosis()
    expect(diagnosePointView).not.toHaveBeenCalled()
  })

  it('诊断结果可带当前设备/点位跳转报文、历史与错误日志', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)
    s.selectedPoint = 'p1'

    s.goPacketCapture()
    s.goHistory()
    s.goLogs()

    expect(pushMock).toHaveBeenNthCalledWith(1, {
      name: 'ProtocolConsoleHub',
      query: { tab: 'packet-capture', device: 'dev1', point: 'p1' },
    })
    expect(pushMock).toHaveBeenNthCalledWith(2, {
      name: 'DataPipelineHub',
      query: { tab: 'history', device: 'dev1', point: 'p1', point_id: 'p1' },
    })
    expect(pushMock).toHaveBeenNthCalledWith(3, {
      name: 'SystemHub',
      query: { tab: 'logs', filter: 'p1', level: 'error' },
    })
  })

  it('诊断结果渲染到页面：标题、建议与步骤名称', async () => {
    const { wrapper } = await mountPage()
    const s = state(wrapper)
    s.selectedPoint = 'p1'

    vi.useFakeTimers()
    await s.runDiagnosis()
    await vi.advanceTimersByTimeAsync(2000)
    vi.useRealTimers()
    await flushPromises()

    expect(wrapper.text()).toContain('诊断结果 - 电压')
    expect(wrapper.text()).toContain('链路与数据解析均正常')
    expect(wrapper.text()).toContain('通信链路')
    expect(wrapper.text()).toContain('从站响应')
  })
})
