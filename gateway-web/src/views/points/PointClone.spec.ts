/**
 * 点位克隆页（PointClone.vue）行为测试。
 *
 * 克隆会一次性在目标设备上创建大量点位，源设备选错或竞态导致预览串台，
 * 现场就会「核对的是 A 设备、克隆的是 B 设备」。用例锁住：
 * - 首屏自动选中第一台源设备并加载其点位；
 * - 快速切换源设备时旧响应被丢弃（预览始终对应当前源设备）；
 * - 源/目标加载失败给出可读提示，不把页面卡在 loading；
 * - 未选目标、确认取消时不发克隆请求；成功后提示并刷新两侧数据。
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
const listSourcesMock = vi.hoisted(() => vi.fn())
const listTargetsMock = vi.hoisted(() => vi.fn())
const cloneApplyMock = vi.hoisted(() => vi.fn())
const listPointsMock = vi.hoisted(() => vi.fn())
const confirmMock = vi.hoisted(() => vi.fn())

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})

vi.mock('@/api/acquisition/pointsOps', () => ({
  listCloneSourcesView: () => listSourcesMock(),
  listCloneTargetsView: () => listTargetsMock(),
  cloneApplyView: (...a: unknown[]) => cloneApplyMock(...a),
}))

vi.mock('@/api/acquisition/points', () => ({
  listPoints: (...a: unknown[]) => listPointsMock(...a),
}))

vi.mock('@/utils/ui/confirm', () => ({
  confirmAction: (...a: unknown[]) => confirmMock(...a),
}))

import PointClone from './PointClone.vue'

const sources = [
  { id: 's1', name: '源表 A', pointCount: 2, points: [] },
  { id: 's2', name: '源表 B', pointCount: 1, points: [] },
]
const targets = [
  { deviceId: 't1', deviceName: '目标一', selected: false, pointCount: 0 },
  { deviceId: 't2', deviceName: '目标二', selected: false, pointCount: 0 },
]
const rawPoints = [{ id: 'p1', name: '电压', address_num: 0, data_type: 'u16' }]

const wrappers: Array<{ unmount: () => void }> = []

async function settle() {
  await flushPromises()
  await nextTick()
}

async function mountPage() {
  const wrapper = mount(PointClone)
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

/** 用对象拷贝模拟后端返回，避免用例间共享同一份引用 */
function freshSources() {
  return sources.map((s) => ({ ...s, points: [] }))
}
function freshTargets() {
  return targets.map((t) => ({ ...t }))
}

describe('PointClone — 首屏加载与源点位预览', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listSourcesMock.mockResolvedValue(freshSources())
    listTargetsMock.mockResolvedValue(freshTargets())
    listPointsMock.mockResolvedValue(rawPoints.map((p) => ({ ...p })))
    confirmMock.mockResolvedValue(true)
    cloneApplyMock.mockResolvedValue({ total: 2, targets: ['t1'] })
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('自动选中第一台源设备并加载其点位', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(s.sources).toHaveLength(2)
    expect(s.targets).toHaveLength(2)
    expect(s.sourceId).toBe('s1')
    expect(listPointsMock).toHaveBeenCalledWith('s1')
    expect(s.sourcePoints).toEqual(rawPoints)
    expect(s.currentSource?.name).toBe('源表 A')
    expect(s.loading).toBe(false)
  })

  it('点位字段缺省时补默认值，名称空则回退 id', async () => {
    listPointsMock.mockResolvedValue([{ id: 'p9', name: '', address_num: 0, data_type: '' }])
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(s.sourcePoints[0]).toEqual({ id: 'p9', name: 'p9', address_num: 0, data_type: 'f32' })
  })

  it('加载源设备失败：给出动作语境提示并结束 loading', async () => {
    listSourcesMock.mockRejectedValue(new Error('boom'))
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(String(msg.error.mock.calls[0]![0])).toContain('加载源设备失败')
    expect(s.sources).toEqual([])
    expect(s.loading).toBe(false)
  })

  it('加载目标设备失败只提示，不影响源设备选择', async () => {
    listTargetsMock.mockRejectedValue(new Error('boom'))
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(String(msg.error.mock.calls[0]![0])).toContain('加载目标设备失败')
    expect(s.targets).toEqual([])
    expect(s.sourceId).toBe('s1')
  })

  it('清空源设备时清掉预览，不再请求点位', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)
    listPointsMock.mockClear()
    s.sourceId = ''
    s.sourcePoints = [...rawPoints]

    await s.onSourceChange()

    expect(s.sourcePoints).toEqual([])
    expect(listPointsMock).not.toHaveBeenCalled()
  })

  it('切换源设备后加载新设备点位', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)
    listPointsMock.mockResolvedValue([{ id: 'b1', name: 'B 点位', address_num: 1, data_type: 'f32' }])

    s.sourceId = 's2'
    await s.onSourceChange()

    expect(listPointsMock).toHaveBeenLastCalledWith('s2')
    expect(s.sourcePoints[0]?.id).toBe('b1')
  })

  it('快速切换源设备时旧响应被丢弃，预览始终对应最新设备', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    let resolveOld: (v: unknown) => void = () => {}
    listPointsMock.mockImplementation((id: string) => {
      if (id === 's1') return new Promise((r) => { resolveOld = r })
      return Promise.resolve([{ id: 'b1', name: 'B 点位', address_num: 1, data_type: 'f32' }])
    })

    s.sourceId = 's1'
    const old = s.onSourceChange()
    s.sourceId = 's2'
    const fresh = s.onSourceChange()
    await fresh
    resolveOld([{ id: 'a1', name: 'A 点位', address_num: 9, data_type: 'u16' }])
    await old
    await settle()

    expect(s.sourcePoints).toEqual([{ id: 'b1', name: 'B 点位', address_num: 1, data_type: 'f32' }])
    expect(s.loading).toBe(false)
  })

  it('源点位加载失败：清空预览并提示', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)
    listPointsMock.mockRejectedValue(new Error('device offline'))

    await s.onSourceChange()

    expect(s.sourcePoints).toEqual([])
    expect(String(msg.error.mock.calls[0]![0])).toContain('加载点位失败')
    expect(s.loading).toBe(false)
  })
})

describe('PointClone — 克隆执行', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listSourcesMock.mockResolvedValue(freshSources())
    listTargetsMock.mockResolvedValue(freshTargets())
    listPointsMock.mockResolvedValue(rawPoints.map((p) => ({ ...p })))
    confirmMock.mockResolvedValue(true)
    cloneApplyMock.mockResolvedValue({ total: 2, targets: ['t1'] })
  })

  afterEach(() => {
    for (const w of wrappers.splice(0)) w.unmount()
  })

  it('未勾选目标设备时 canClone 为 false，也不发克隆请求', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)

    expect(s.canClone).toBe(false)
    await s.doClone()

    expect(confirmMock).not.toHaveBeenCalled()
    expect(cloneApplyMock).not.toHaveBeenCalled()
  })

  it('勾选目标后可克隆，确认取消则一个写请求都不发', async () => {
    confirmMock.mockResolvedValue(false)
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.targets[0].selected = true

    expect(s.canClone).toBe(true)
    await s.doClone()

    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(cloneApplyMock).not.toHaveBeenCalled()
  })

  it('确认后按选中的源/目标/后缀克隆，并刷新两侧数据', async () => {
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.targets[0].selected = true
    s.nameSuffix = '_#2'
    const sourcesCalls = listSourcesMock.mock.calls.length

    await s.doClone()
    await settle()

    expect(cloneApplyMock).toHaveBeenCalledWith('s1', s.targets, '_#2')
    expect(s.result).toEqual({ total: 2, targets: ['t1'] })
    expect(msg.success).toHaveBeenCalledWith('已克隆 2 个点位')
    // 克隆成功后刷新目标与源（点位数会变）
    expect(listSourcesMock.mock.calls.length).toBe(sourcesCalls + 1)
    expect(listTargetsMock).toHaveBeenCalledTimes(2)
  })

  it('克隆失败给出可见报错，不写结果卡片', async () => {
    cloneApplyMock.mockRejectedValue(new Error('conflict'))
    const wrapper = await mountPage()
    const s = state(wrapper)
    s.targets[0].selected = true

    await s.doClone()

    expect(msg.error).toHaveBeenCalledWith('克隆点位失败：conflict')
    expect(s.result).toBeNull()
  })
})
