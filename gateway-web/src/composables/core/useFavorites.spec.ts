/**
 * 点位收藏（useFavorites）行为测试。
 *
 * 收藏列表是模块级单例并直接落到 localStorage，页面刷新、多标签页共享都依赖
 * 这条持久化链路。用例锁住三件事：
 * 1. 首次进入与刷新后能正确恢复，脏数据不能把下游 `.has(id)` 弄崩；
 * 2. toggle 的返回值与持久化内容一致（Realtime 置顶靠返回值判断是否已置顶）；
 * 3. 200 条上限只拦「新增」，已收藏的点位仍能正常取消。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'

const STORAGE_KEY = 'gw_favorite_points'

/** 模块级单例 + 导入时读取 localStorage：每个用例重新加载模块，模拟一次页面启动 */
async function loadModule() {
  vi.resetModules()
  return await import('./useFavorites')
}

/** watch 的持久化是异步 flush，等两个 tick 确保落盘 */
async function flushPersist() {
  await nextTick()
  await nextTick()
}

describe('useFavorites', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('首次进入：没有收藏，isFavorite 恒为 false', async () => {
    const { useFavorites } = await loadModule()
    const { favorites, isFavorite } = useFavorites()

    expect(favorites.value.size).toBe(0)
    expect(isFavorite('p1')).toBe(false)
  })

  it('toggleFavorite 加入后返回 true，并把结果写入 localStorage', async () => {
    const { useFavorites } = await loadModule()
    const { toggleFavorite, isFavorite } = useFavorites()

    expect(toggleFavorite('p1')).toBe(true)
    expect(isFavorite('p1')).toBe(true)
    await flushPersist()

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual(['p1'])
  })

  it('再次 toggle 移除收藏，并持久化为空列表', async () => {
    const { useFavorites } = await loadModule()
    const { toggleFavorite, isFavorite, favorites } = useFavorites()

    toggleFavorite('p1')
    await flushPersist()

    expect(toggleFavorite('p1')).toBe(false)
    expect(isFavorite('p1')).toBe(false)
    expect(favorites.value.size).toBe(0)
    await flushPersist()

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual([])
  })

  it('刷新页面（重新加载模块）后恢复已有收藏', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(['p1', 'p2']))

    const { useFavorites } = await loadModule()
    const { favorites, isFavorite } = useFavorites()

    expect(favorites.value.size).toBe(2)
    expect(isFavorite('p2')).toBe(true)
  })

  it('脏数据只保留字符串元素，非法 JSON / 非数组结构回退为空', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(['p1', 1, null, { id: 'x' }]))
    let mod = await loadModule()
    expect([...mod.useFavorites().favorites.value]).toEqual(['p1'])

    localStorage.setItem(STORAGE_KEY, '{bad json')
    mod = await loadModule()
    expect(mod.useFavorites().favorites.value.size).toBe(0)

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ p1: true }))
    mod = await loadModule()
    expect(mod.useFavorites().favorites.value.size).toBe(0)
  })

  it('超过 200 条上限后拒绝新增，但已收藏的条目仍可取消', async () => {
    const seed = Array.from({ length: 200 }, (_, i) => `p${i}`)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(seed))

    const { useFavorites } = await loadModule()
    const { toggleFavorite, favorites } = useFavorites()

    expect(toggleFavorite('overflow')).toBe(false)
    expect(favorites.value.has('overflow')).toBe(false)
    expect(favorites.value.size).toBe(200)

    expect(toggleFavorite('p0')).toBe(false)
    expect(favorites.value.size).toBe(199)
    expect(favorites.value.has('p0')).toBe(false)
  })

  it('clearFavorites 清空全部收藏并持久化', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(['p1', 'p2']))

    const { useFavorites } = await loadModule()
    const { favorites, clearFavorites } = useFavorites()

    expect(favorites.value.size).toBe(2)
    clearFavorites()
    await flushPersist()

    expect(favorites.value.size).toBe(0)
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual([])
  })

  it('多次调用 useFavorites 共享同一份收藏状态', async () => {
    const { useFavorites } = await loadModule()
    const a = useFavorites()
    const b = useFavorites()

    a.toggleFavorite('p1')
    expect(b.isFavorite('p1')).toBe(true)

    b.toggleFavorite('p1')
    expect(a.isFavorite('p1')).toBe(false)
  })
})
