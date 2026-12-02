import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { PassthroughSession } from '@/api/uplink/uplink'

const mocks = vi.hoisted(() => ({
  getSessions: vi.fn(),
  showToast: vi.fn(),
  logError: vi.fn(),
  push: vi.fn(),
}))

vi.mock('@/api/uplink/uplink', () => ({ getPassthroughSessions: mocks.getSessions }))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
vi.mock('@/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@/utils/logger')>('@/utils/logger')
  return { ...actual, logError: mocks.logError }
})
vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.push }) }))

import UplinkPassthrough from './UplinkPassthrough.vue'
import DataTable from '@/components/DataTable.vue'
import TableSkeleton from '@/components/TableSkeleton.vue'
import { getPassthroughSessions } from '@/api/uplink/uplink'

interface SessionsResponse {
  enabled: boolean
  sessions: PassthroughSession[]
}

const sessions: PassthroughSession[] = [
  { id: 'pt-session-1', bus: 'COM1', started_at: 1_767_225_600, timeout_ms: 60_000 },
  { id: 'pt-session-2', bus: 'COM2', started_at: 1_767_225_600_000, timeout_ms: 30_000 },
]

function response(patch: Partial<SessionsResponse> = {}): SessionsResponse {
  return { enabled: true, sessions: structuredClone(sessions), ...patch }
}

async function settle() {
  await flushPromises()
  await nextTick()
}

const wrappers: VueWrapper[] = []

async function mountPage() {
  const wrapper = mount(UplinkPassthrough)
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

async function clickRefresh(wrapper: VueWrapper) {
  const refresh = wrapper.findAll('button').find((item) => item.text().includes('刷新'))
  expect(refresh, '应存在刷新按钮').toBeTruthy()
  await refresh!.trigger('click')
  await settle()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getPassthroughSessions).mockResolvedValue(response())
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('UplinkPassthrough 上行透传会话', () => {
  it('加载时显示会话骨架，成功后渲染会话参数、状态与活跃数量', async () => {
    // 现场风险：透传排障要核对会话落在哪条总线及超时时间；加载中误显示“未启用”会把运维引到错误配置页。
    let resolveSessions!: (value: SessionsResponse) => void
    vi.mocked(getPassthroughSessions).mockReturnValue(new Promise<SessionsResponse>((resolve) => {
      resolveSessions = resolve
    }))
    const wrapper = mount(UplinkPassthrough)
    wrappers.push(wrapper)
    await nextTick()

    const skeleton = wrapper.findComponent(TableSkeleton)
    expect(skeleton.exists()).toBe(true)
    expect(skeleton.props('label')).toBe('正在加载透传会话')
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)

    resolveSessions(response())
    await settle()
    expect(wrapper.findComponent(TableSkeleton).exists()).toBe(false)
    expect((wrapper.findComponent(DataTable).props() as unknown as { data: PassthroughSession[] }).data).toEqual(sessions)
    expect(wrapper.text()).toContain('透传模式已启用')
    expect(wrapper.text()).toContain('pt-session-1')
    expect(wrapper.text()).toContain('COM2')
    expect(wrapper.text()).toContain('60000')
    expect(wrapper.text()).toContain('30000')
    expect(wrapper.text()).toContain('共 2 个活跃会话')
  })

  it('透传已启用但无会话时展示表格空态，不误报存在活跃连接', async () => {
    // 现场风险：“服务已启用”与“上位机已连接”是两件事，零会话必须明确显示，不能伪造连接或隐藏表格。
    vi.mocked(getPassthroughSessions).mockResolvedValue(response({ sessions: [] }))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('透传模式已启用')
    expect((wrapper.findComponent(DataTable).props() as unknown as { data: PassthroughSession[] }).data).toEqual([])
    expect(wrapper.text()).toContain('暂无透传数据')
    expect(wrapper.find('.session-summary').exists()).toBe(false)
  })

  it('透传未启用时展示配置引导，并跳转到运行参数正确页签', async () => {
    // 现场风险：空态若没有准确深链，运维会在上行页面反复刷新，而实际开关位于系统运行参数。
    vi.mocked(getPassthroughSessions).mockResolvedValue(response({ enabled: false, sessions: [] }))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('透传模式未启用')
    expect(wrapper.text()).toContain('modbus_passthrough')
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
    const action = wrapper.findAll('button').find((item) => item.text().includes('去运行参数配置'))
    expect(action).toBeTruthy()
    await action!.trigger('click')
    await settle()
    expect(mocks.push).toHaveBeenCalledWith({ path: '/system/config', query: { tab: 'runtime-config' } })
  })

  it('加载失败给出语境提示与日志，手动刷新可重试并恢复真实会话', async () => {
    // 现场风险：网络瞬断不能卡死骨架或静默吞错；恢复后应能原地重试，不必离开排障页面。
    const failure = new Error('gateway timeout')
    vi.mocked(getPassthroughSessions)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(response({ sessions: [sessions[0]!] }))
    const wrapper = await mountPage()

    expect(mocks.showToast).toHaveBeenCalledWith(failure, '加载透传会话失败')
    expect(mocks.logError).toHaveBeenCalledWith('uplink-pass', failure)
    expect(wrapper.findComponent(TableSkeleton).exists()).toBe(false)

    await clickRefresh(wrapper)
    expect(getPassthroughSessions).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('pt-session-1')
    expect(wrapper.text()).toContain('共 1 个活跃会话')
  })

  it('首载失败显示「加载失败」而非「透传模式未启用」，并可原地重试', async () => {
    // 现场风险：把读取失败误显示成功能未启用，会把运维引去修改本该正常的运行参数。
    vi.mocked(getPassthroughSessions)
      .mockRejectedValueOnce(new Error('gateway timeout'))
      .mockResolvedValueOnce(response())
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('透传会话加载失败')
    expect(wrapper.text()).toContain('gateway timeout')
    expect(wrapper.text()).not.toContain('透传模式未启用')
    expect(wrapper.text()).not.toContain('去运行参数配置')

    const retry = wrapper.findAll('button').find((item) => item.text().trim() === '重试')
    expect(retry, '空态必须提供重试按钮').toBeTruthy()
    await retry!.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('透传模式已启用')
    expect(wrapper.text()).not.toContain('透传会话加载失败')
  })
})
