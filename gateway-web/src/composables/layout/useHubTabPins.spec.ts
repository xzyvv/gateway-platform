import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useHubTabPins } from './useHubTabPins'

const store = vi.hoisted(() => ({ data: new Map<string, string>() }))
vi.mock('@/utils/storage/gatewayStorage', () => ({
  globalGet: (k: string) => store.data.get(k) ?? null,
  globalSet: (k: string, v: string) => { store.data.set(k, v) },
}))

const KEY = 'gw-hub-pins:/devices'

beforeEach(() => store.data.clear())

describe('useHubTabPins', () => {
  it('初始从 storage 读取置顶集合', () => {
    store.data.set(KEY, JSON.stringify(['a', 'b']))
    const { pinnedTabs, isPinned } = useHubTabPins(() => '/devices')
    expect(pinnedTabs.value).toEqual(['a', 'b'])
    expect(isPinned('a')).toBe(true)
    expect(isPinned('c')).toBe(false)
  })

  it('坏 JSON / 非数组 / 非字符串项都容错为空集合', () => {
    store.data.set(KEY, '{bad json')
    expect(useHubTabPins(() => '/devices').pinnedTabs.value).toEqual([])
    store.data.set(KEY, JSON.stringify({ a: 1 }))
    expect(useHubTabPins(() => '/devices').pinnedTabs.value).toEqual([])
    store.data.set(KEY, JSON.stringify(['a', 1, null]))
    expect(useHubTabPins(() => '/devices').pinnedTabs.value).toEqual(['a'])
  })

  it('togglePin 置顶后写回 storage，再 toggle 取消', () => {
    const { pinnedTabs, togglePin } = useHubTabPins(() => '/devices')
    togglePin('points')
    expect(pinnedTabs.value).toEqual(['points'])
    expect(JSON.parse(store.data.get(KEY)!)).toEqual(['points'])
    togglePin('points')
    expect(pinnedTabs.value).toEqual([])
    expect(JSON.parse(store.data.get(KEY)!)).toEqual([])
  })

  it('storage key 跟随 Hub 路由，不同 Hub 互不影响', () => {
    const a = useHubTabPins(() => '/devices')
    a.togglePin('x')
    const b = useHubTabPins(() => '/points')
    expect(b.isPinned('x')).toBe(false)
    expect(store.data.has('gw-hub-pins:/devices')).toBe(true)
  })
})
