/**
 * 仪表盘布局偏好。
 *
 * 这是一个模块级单例 + localStorage + 200ms 防抖写。事故形态通常很隐蔽：
 * 新版本新增的区块不出现（合并逻辑错）、拖拽后刷新顺序回退（防抖没落盘）、
 * 脏数据把整页布局清空。用例锁住默认项、合并、排序、边界移动与防抖写入。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'

const KEY = 'gw_dashboard_layout'

type LayoutModule = typeof import('./useDashboardLayout')

async function loadModule(): Promise<LayoutModule> {
  vi.resetModules()
  return import('./useDashboardLayout')
}

function seed(value: unknown) {
  localStorage.setItem(KEY, typeof value === 'string' ? value : JSON.stringify(value))
}

describe('useDashboardLayout — 启动加载', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('无存档时给出 6 个默认区块，顺序与可见性符合「先看异常」的口径', async () => {
    const { useDashboardLayout } = await loadModule()
    const { sections } = useDashboardLayout()

    expect(sections.value.map((s) => s.key)).toEqual([
      'metrics', 'attention', 'trend', 'gauges', 'health', 'devices',
    ])
    expect(sections.value.every((s) => s.visible)).toBe(true)
    expect(sections.value.map((s) => s.order)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('存档只覆盖已知区块：保留用户顺序/显隐，新版本新增区块自动补默认项', async () => {
    seed([
      { key: 'devices', label: '我的设备', visible: false, order: 0 },
      { key: 'metrics', visible: false, order: 5 },
      { 没有: 'key 的脏数据' },
    ])
    const { useDashboardLayout } = await loadModule()
    const { sections } = useDashboardLayout()

    expect(sections.value.map((s) => s.key)).toEqual([
      'devices', 'attention', 'trend', 'gauges', 'health', 'metrics',
    ])
    // 存档字段优先
    expect(sections.value[0]).toMatchObject({ key: 'devices', label: '我的设备', visible: false, order: 0 })
    // 新增区块沿用默认文案与可见性
    expect(sections.value[1]).toMatchObject({ key: 'attention', label: '需要关注', visible: true, order: 1 })
    // 缺 label 的存档回退为 key 本身，而不是默认文案
    expect(sections.value[5]).toMatchObject({ key: 'metrics', label: 'metrics', visible: false, order: 5 })
  })

  it('存档字段缺失/类型不对时逐项回落默认值', async () => {
    seed([{ key: 'trend', label: 123, visible: 'no', order: 'x' }])
    const { useDashboardLayout } = await loadModule()

    expect(useDashboardLayout().sections.value.find((s) => s.key === 'trend')).toMatchObject({
      label: 'trend',
      visible: true,
      order: 0,
    })
  })

  it('重复 key 以最后一条为准', async () => {
    seed([
      { key: 'metrics', visible: false, order: 0 },
      { key: 'metrics', visible: true, order: 9 },
    ])
    const { useDashboardLayout } = await loadModule()

    const metrics = useDashboardLayout().sections.value.find((s) => s.key === 'metrics')!
    expect(metrics.visible).toBe(true)
    expect(metrics.order).toBe(9)
  })

  it('坏 JSON 或非数组存档回退默认布局，不抛异常', async () => {
    seed('{坏 json')
    let { useDashboardLayout } = await loadModule()
    expect(useDashboardLayout().sections.value).toHaveLength(6)

    localStorage.clear()
    seed({ sections: [] })
    useDashboardLayout = (await loadModule()).useDashboardLayout
    expect(useDashboardLayout().sections.value).toHaveLength(6)
  })
})

describe('useDashboardLayout — 显隐、排序与重置', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('toggle 切换指定区块；未知 key 不改任何项', async () => {
    const { sections, toggle } = (await loadModule()).useDashboardLayout()

    toggle('trend')
    expect(sections.value.find((s) => s.key === 'trend')!.visible).toBe(false)
    toggle('trend')
    expect(sections.value.find((s) => s.key === 'trend')!.visible).toBe(true)

    const snapshot = JSON.stringify(sections.value)
    toggle('not-exist')
    expect(JSON.stringify(sections.value)).toBe(snapshot)
  })

  it('move 交换顺序并重排数组；首项上移、末项下移、未知 key 均为空操作', async () => {
    const { sections, move } = (await loadModule()).useDashboardLayout()

    move('attention', -1)
    expect(sections.value.map((s) => s.key).slice(0, 2)).toEqual(['attention', 'metrics'])
    expect(sections.value[0]!.order).toBe(0)
    expect(sections.value[1]!.order).toBe(1)

    // 首项继续上移、末项继续下移、未知 key 都是空操作
    move('attention', -1)
    move('devices', 1)
    move('nope', 1)
    expect(sections.value.map((s) => s.key)).toEqual([
      'attention', 'metrics', 'trend', 'gauges', 'health', 'devices',
    ])
  })

  it('reset 恢复默认布局，且默认常量不被运行时修改污染', async () => {
    const { sections, toggle, reset } = (await loadModule()).useDashboardLayout()

    toggle('metrics')
    sections.value[0]!.label = '被改过的文案'
    reset()

    expect(sections.value).toHaveLength(6)
    expect(sections.value[0]).toMatchObject({ key: 'metrics', label: '指标卡片', visible: true, order: 0 })
    expect(sections.value.every((s) => s.visible)).toBe(true)
  })
})

describe('useDashboardLayout — 防抖落盘', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('变更后不立即写盘，200ms 后写入一次', async () => {
    const { sections, toggle } = (await loadModule()).useDashboardLayout()

    toggle('trend')
    await nextTick()
    expect(localStorage.getItem(KEY)).toBeNull()

    vi.advanceTimersByTime(199)
    expect(localStorage.getItem(KEY)).toBeNull()

    vi.advanceTimersByTime(1)
    const saved = JSON.parse(localStorage.getItem(KEY)!) as Array<{ key: string; visible: boolean }>
    expect(saved).toHaveLength(6)
    expect(saved.find((s) => s.key === 'trend')!.visible).toBe(false)
    expect(sections.value.find((s) => s.key === 'trend')!.visible).toBe(false)
  })

  it('连续拖拽只落盘最后一次（防抖合并写）', async () => {
    const { toggle } = (await loadModule()).useDashboardLayout()
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    toggle('trend')
    await nextTick()
    vi.advanceTimersByTime(100)
    toggle('gauges')
    await nextTick()
    vi.advanceTimersByTime(100)
    toggle('health')
    await nextTick()
    vi.advanceTimersByTime(200)

    expect(setItem).toHaveBeenCalledTimes(1)
    const saved = JSON.parse(localStorage.getItem(KEY)!) as Array<{ key: string; visible: boolean }>
    expect(saved.filter((s) => !s.visible).map((s) => s.key)).toEqual(['trend', 'gauges', 'health'])
    setItem.mockRestore()
  })

  it('落盘后重新加载模块能恢复用户布局（刷新页面不丢）', async () => {
    const first = (await loadModule()).useDashboardLayout()
    first.toggle('metrics')
    first.move('devices', -1)
    await nextTick()
    vi.advanceTimersByTime(200)

    const { sections } = (await loadModule()).useDashboardLayout()
    expect(sections.value.find((s) => s.key === 'metrics')!.visible).toBe(false)
    // devices 上移一位后排在 health 之前，health 顺延到末尾
    expect(sections.value[4]!.key).toBe('devices')
    expect(sections.value[5]!.key).toBe('health')
  })

  it('localStorage 写入抛错时静默忽略，不影响内存布局', async () => {
    const { sections, toggle } = (await loadModule()).useDashboardLayout()
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    toggle('trend')
    await nextTick()
    expect(() => vi.advanceTimersByTime(200)).not.toThrow()
    expect(sections.value.find((s) => s.key === 'trend')!.visible).toBe(false)

    setItem.mockRestore()
  })
})
