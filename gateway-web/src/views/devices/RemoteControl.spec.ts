/**
 * 远程控制页（RemoteControl.vue）行为测试。
 *
 * 这是「向现场设备写值」的入口，错一次就可能改坏运行参数。用例锁住：
 * - 首屏同时加载可写点位与下发历史，单条失败不能拖垮整页；
 * - 未选点位、写入值非数字时**不发请求**，并提示到具体字段；
 * - 确认弹窗取消后一个写请求都不发；
 * - 成功 / 结果未知 / 失败三种结果分别给出对应文案与结果条颜色，
 *   且「结果未知」不能伪装成失败或成功（设备可能已执行）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'

const msg = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))
const listWritablePointsMock = vi.hoisted(() => vi.fn())
const listCommandsMock = vi.hoisted(() => vi.fn())
const confirmWriteMock = vi.hoisted(() => vi.fn())
const writeOnceMock = vi.hoisted(() => vi.fn())

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})

vi.mock('@/api/acquisition/remoteControl', () => ({
  listWritablePoints: () => listWritablePointsMock(),
  listCommands: () => listCommandsMock(),
}))

vi.mock('@/composables/data/usePointWrite', () => ({
  confirmPointWrite: (...a: unknown[]) => confirmWriteMock(...a),
  usePointWrite: () => ({ writeOnce: (...a: unknown[]) => writeOnceMock(...a) }),
}))

import RemoteControl from './RemoteControl.vue'

const points = [
  { id: 'p1', name: '目标温度', device_name: '温控器', data_type: 'f32' },
  { id: 'p2', name: '开关', device_name: '继电器', data_type: 'bool' },
]

function command(id: string, status = 'success') {
  return {
    id,
    device_name: '温控器',
    point_name: '目标温度',
    write_value: 22,
    operator: 'admin',
    status,
    created_at: 1_700_000_000_000,
    result: 'ok',
  }
}

const wrappers: Array<{ unmount: () => void }> = []

async function settle() {
  await flushPromises()
  await nextTick()
}

async function mountPage() {
  const wrapper = mount(RemoteControl, {
    global: { mocks: { $router: { push: vi.fn() } } },
  })
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

type MountedPage = Awaited<ReturnType<typeof mountPage>>

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function state(wrapper: MountedPage): any {
  // @ts-expect-error 访问 script setup 内部状态
  return wrapper.vm.$.setupState
}

describe('RemoteControl — 加载与展示', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listWritablePointsMock.mockResolvedValue(points.map((p) => ({ ...p })))
    listCommandsMock.mockResolvedValue([command('c1')])
    confirmWriteMock.mockResolvedValue(true)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('挂载后同时加载可写点位与下发历史', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(listWritablePointsMock).toHaveBeenCalledTimes(1)
    expect(listCommandsMock).toHaveBeenCalledTimes(1)
    expect(s.writablePoints).toHaveLength(2)
    expect(s.commands).toHaveLength(1)
    expect(s.loadingPoints).toBe(false)
    expect(wrapper.text()).toContain('温控器')
    expect(wrapper.text()).toContain('成功')
  })

  it('可写点位加载失败不阻断页面，历史仍正常展示', async () => {
    listWritablePointsMock.mockRejectedValue(new Error('timeout'))
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(s.writablePoints).toEqual([])
    expect(s.loadingPoints).toBe(false)
    expect(s.commands).toHaveLength(1)
  })

  it('点位类型随选中点位联动（写入值 placeholder 依赖它）', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(s.pointType).toBe('')
    s.selPoint = 'p1'
    expect(s.pointType).toBe('f32')
  })
})

describe('RemoteControl — 下发校验与结果', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listWritablePointsMock.mockResolvedValue(points.map((p) => ({ ...p })))
    listCommandsMock.mockResolvedValue([])
    confirmWriteMock.mockResolvedValue(true)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('未选点位：只提示，不发写入请求', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    await s.send()

    expect(msg.warning).toHaveBeenCalledWith('点位不存在')
    expect(confirmWriteMock).not.toHaveBeenCalled()
    expect(writeOnceMock).not.toHaveBeenCalled()
  })

  it('写入值不是数字：提示字段错误并中止', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.selPoint = 'p1'
    s.writeValue = 'abc'

    await s.send()

    expect(msg.warning).toHaveBeenCalledWith('写入值必须是数字')
    expect(confirmWriteMock).not.toHaveBeenCalled()
    expect(writeOnceMock).not.toHaveBeenCalled()
  })

  it('确认弹窗取消后不写设备', async () => {
    confirmWriteMock.mockResolvedValue(false)
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.selPoint = 'p2'
    s.writeValue = '1'

    await s.send()

    expect(writeOnceMock).not.toHaveBeenCalled()
    expect(s.sending).toBe(false)
    expect(s.lastResult).toBe('')
  })

  it('写入成功：提示成功、结果条为绿色，并刷新下发历史', async () => {
    writeOnceMock.mockResolvedValue({ ok: true, value: 22, status: 'ok', error: '', uncertain: false })
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.selPoint = 'p1'
    s.writeValue = '22'

    await s.send()
    await settle()

    expect(confirmWriteMock).toHaveBeenCalledWith([{ id: 'p1', value: 22 }], '目标温度')
    expect(writeOnceMock).toHaveBeenCalledWith('p1', 22, 'admin')
    expect(msg.success).toHaveBeenCalledWith('已下发')
    expect(s.lastType).toBe('success')
    expect(s.lastResult).toBe('写入成功：22')
    // 初始一次 + 下发后刷新一次
    expect(listCommandsMock).toHaveBeenCalledTimes(2)
    expect(s.sending).toBe(false)
  })

  it('结果未知：提示先读回核实，结果条为警告色而非失败', async () => {
    writeOnceMock.mockResolvedValue({
      ok: false,
      value: null,
      status: 'uncertain',
      error: '响应超时',
      uncertain: true,
    })
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.selPoint = 'p1'
    s.writeValue = '22'

    await s.send()

    expect(msg.error).not.toHaveBeenCalled()
    expect(String(msg.warning.mock.calls[0]![0])).toContain('下发结果未知')
    expect(s.lastType).toBe('warning')
    expect(s.lastResult).toContain('下发结果未知')
  })

  it('写入失败：带上后端原因，结果条为错误色', async () => {
    writeOnceMock.mockResolvedValue({
      ok: false,
      value: null,
      status: 'error',
      error: '点位不可写',
      uncertain: false,
    })
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.selPoint = 'p1'
    s.writeValue = '22'

    await s.send()

    expect(String(msg.error.mock.calls[0]![0])).toContain('下发失败：点位不可写')
    expect(s.lastType).toBe('error')
    expect(s.lastResult).toBe('点位不可写')
    expect(s.sending).toBe(false)
  })
})
