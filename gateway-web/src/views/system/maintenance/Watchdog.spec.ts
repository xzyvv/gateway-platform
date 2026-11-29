/**
 * 看门狗页（Watchdog.vue）行为测试。
 *
 * 这页同时管「服务状态」「自愈配置」「自愈事件」三块，写入的是会让网关行为
 * 变化的 self_heal 配置。用例锁住：
 * - 服务与事件一起加载，失败要给出动作语境，不能卡在 loading；
 * - 自愈配置按「缺省值 + 配置节」合并，缺字段不会把表单清空；
 * - 保存走 getConfig → 改 self_heal → 整份回写，只覆盖该分节；
 * - 重启服务成功后延迟刷新列表，且在 1.5s 内只触发一次。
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
const listServicesMock = vi.hoisted(() => vi.fn())
const listHealEventsMock = vi.hoisted(() => vi.fn())
const restartServiceMock = vi.hoisted(() => vi.fn())
const getConfigMock = vi.hoisted(() => vi.fn())
const postConfigMock = vi.hoisted(() => vi.fn())

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})

vi.mock('@/api/system/watchdog', () => ({
  listServices: () => listServicesMock(),
  listHealEvents: () => listHealEventsMock(),
  restartService: (...a: unknown[]) => restartServiceMock(...a),
  ACTION_LABEL: { RestartService: '重启服务', ResetSerial: '重置串口', ResetNetwork: '重置网络' },
  STATUS_LABEL: { Running: '运行中', Restarting: '重启中', Stopped: '已停止', Unknown: '未知' },
  STATUS_TYPE: { Running: 'success', Restarting: 'warning', Stopped: 'danger', Unknown: 'info' },
}))

vi.mock('@/api/uplink/config', () => ({
  getConfig: () => getConfigMock(),
  postConfig: (...a: unknown[]) => postConfigMock(...a),
}))

import Watchdog from './Watchdog.vue'

const services = [
  {
    name: 'collector',
    status: 'Running',
    pid: 1234,
    uptime: 90061,
    cpu: 12.345,
    mem: 88,
    panic_count: 0,
    publish_fail_count: 0,
    collect_fail_count: 1,
    heartbeat_stall_count: 0,
  },
]
const events = [
  {
    id: 'e1',
    time: 1_700_000_000,
    action: 'RestartService',
    target: 'collector',
    reason: '连续失败',
    result: 'success',
    detail: '已重启',
  },
]

const wrappers: Array<{ unmount: () => void }> = []

async function settle() {
  await flushPromises()
  await nextTick()
}

async function mountPage() {
  const wrapper = mount(Watchdog)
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

describe('Watchdog — 状态加载与展示', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listServicesMock.mockResolvedValue(services.map((s) => ({ ...s })))
    listHealEventsMock.mockResolvedValue(events.map((e) => ({ ...e })))
    getConfigMock.mockResolvedValue({})
    postConfigMock.mockResolvedValue({ status: 'ok' })
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
    vi.useRealTimers()
  })

  it('挂载后并行加载服务、事件与自愈配置', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(listServicesMock).toHaveBeenCalledTimes(1)
    expect(listHealEventsMock).toHaveBeenCalledTimes(1)
    expect(getConfigMock).toHaveBeenCalledTimes(1)
    expect(s.services).toHaveLength(1)
    expect(s.events).toHaveLength(1)
    expect(s.loading).toBe(false)
  })

  it('服务列按口径渲染：状态中文、运行时长、CPU 一位小数', async () => {
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('运行中')
    expect(wrapper.text()).toContain('1天1时1分')
    expect(wrapper.text()).toContain('12.3')
  })

  it('事件为空时展示空态引导，有事件时按时间线展示原因与详情', async () => {
    listHealEventsMock.mockResolvedValue([])
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(wrapper.text()).toContain('启用自愈执行器后')

    s.events = events.map((e) => ({ ...e }))
    await nextTick()

    expect(wrapper.text()).toContain('重启服务')
    expect(wrapper.text()).toContain('collector')
    expect(wrapper.text()).toContain('原因: 连续失败')
    expect(wrapper.text()).toContain('详情: 已重启')
  })

  it('加载状态失败：提示动作语境并结束 loading', async () => {
    listServicesMock.mockRejectedValue(new Error('timeout'))
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(String(msg.error.mock.calls[0]![0])).toContain('加载看门狗状态失败')
    expect(s.loading).toBe(false)
    expect(s.services).toEqual([])
  })

  it('自愈配置读取失败时保留默认值并提示', async () => {
    getConfigMock.mockRejectedValue(new Error('config gone'))
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(String(msg.error.mock.calls[0]![0])).toContain('加载自愈配置失败')
    expect(s.heal.enabled).toBe(false)
    expect(s.heal.check_interval_secs).toBe(15)
  })

  it('配置节缺字段时与默认值合并，不清空表单', async () => {
    getConfigMock.mockResolvedValue({ self_heal: { enabled: true, debounce_k: 5 } })
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(s.heal.enabled).toBe(true)
    expect(s.heal.debounce_k).toBe(5)
    expect(s.heal.cooldown_secs).toBe(300)
    expect(s.heal.max_actions_per_window).toBe(10)
  })

  it('formatUptime 换算天/时/分', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(s.formatUptime(90061)).toBe('1天1时1分')
    expect(s.formatUptime(59)).toBe('0天0时0分')
  })
})

describe('Watchdog — 自愈配置保存', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listServicesMock.mockResolvedValue(services.map((s) => ({ ...s })))
    listHealEventsMock.mockResolvedValue([])
    getConfigMock.mockResolvedValue({ buses: [{ port_name: 'COM1' }] })
    postConfigMock.mockResolvedValue({ status: 'ok' })
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
    vi.useRealTimers()
  })

  it('保存时整份回写，只覆盖 self_heal 分节', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.heal.enabled = true
    s.heal.cooldown_secs = 60

    await s.saveHeal()

    const posted = postConfigMock.mock.calls[0]![0] as {
      buses: unknown[]
      self_heal: Record<string, unknown>
    }
    expect(posted.buses).toEqual([{ port_name: 'COM1' }])
    expect(posted.self_heal).toMatchObject({ enabled: true, cooldown_secs: 60 })
    expect(msg.success).toHaveBeenCalledWith('自愈配置已保存，重启网关后生效')
    expect(s.saving).toBe(false)
  })

  it('保存失败时提示原因并复位 saving', async () => {
    postConfigMock.mockRejectedValue(new Error('只读文件系统'))
    const wrapper = await mountPage()
    const s = state(wrapper)

    await s.saveHeal()

    expect(String(msg.error.mock.calls[0]![0])).toContain('保存自愈配置失败')
    expect(s.saving).toBe(false)
  })
})

describe('Watchdog — 服务重启', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listServicesMock.mockResolvedValue(services.map((s) => ({ ...s })))
    listHealEventsMock.mockResolvedValue([])
    getConfigMock.mockResolvedValue({})
    postConfigMock.mockResolvedValue({ status: 'ok' })
    restartServiceMock.mockResolvedValue(undefined)
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
    vi.useRealTimers()
  })

  it('重启成功后 1.5 秒刷新一次状态列表', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)
    expect(listServicesMock).toHaveBeenCalledTimes(1)

    vi.useFakeTimers()
    await s.restart('collector')

    expect(restartServiceMock).toHaveBeenCalledWith('collector')
    expect(msg.success).toHaveBeenCalledWith('已触发 collector 服务重启')
    expect(s.restarting).toBeNull()

    await vi.advanceTimersByTimeAsync(1500)
    await flushPromises()

    expect(listServicesMock).toHaveBeenCalledTimes(2)
  })

  it('重启失败时提示服务名并复位重启态', async () => {
    restartServiceMock.mockRejectedValue(new Error('service busy'))
    const wrapper = await mountPage()
    const s = state(wrapper)

    await s.restart('collector')

    expect(String(msg.error.mock.calls[0]![0])).toContain('重启 collector 服务失败')
    expect(s.restarting).toBeNull()
  })
})
