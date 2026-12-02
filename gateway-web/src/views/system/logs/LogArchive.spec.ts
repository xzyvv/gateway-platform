import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'

const mocks = vi.hoisted(() => ({
  listArchives: vi.fn(),
  viewArchive: vi.fn(),
  downloadArchive: vi.fn(),
  showToast: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@/api/system/logArchive', () => ({
  listArchives: () => mocks.listArchives(),
  viewArchive: (date: string) => mocks.viewArchive(date),
  downloadArchive: (date?: string) => mocks.downloadArchive(date),
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: mocks.success, error: mocks.error, warning: mocks.warning, info: mocks.info },
  }
})

import LogArchive from './LogArchive.vue'
import type { LogArchiveItem } from '@/api/system/logArchive'

const CURRENT: LogArchiveItem = { date: '2026-12-02', size_bytes: 2048, current: true }
const HISTORY: LogArchiveItem = { date: '2026-12-01', size_bytes: 512, current: false }
const wrappers: VueWrapper[] = []

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

async function mountPage() {
  const wrapper = mount(LogArchive, { attachTo: document.body })
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

function button(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === text)
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target!
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listArchives.mockResolvedValue([CURRENT, HISTORY])
  mocks.downloadArchive.mockResolvedValue(undefined)
  mocks.viewArchive.mockResolvedValue({ date: HISTORY.date, lines: [] })
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  document.body.innerHTML = ''
})

describe('LogArchive.vue — 真实日志文件排障', () => {
  it('首屏加载期间刷新按钮显示加载态，完成后展示真实日期、大小与当期标记', async () => {
    // 现场风险：加载态缺失或展示虚构归档，会让运维误以为故障时段没有日志可查。
    let resolveList!: (items: LogArchiveItem[]) => void
    mocks.listArchives.mockReturnValue(new Promise<LogArchiveItem[]>((resolve) => { resolveList = resolve }))
    const wrapper = mount(LogArchive, { attachTo: document.body })
    wrappers.push(wrapper)
    await nextTick()
    expect(button(wrapper, '刷新').classes()).toContain('is-loading')

    resolveList([CURRENT, HISTORY])
    await settle()
    expect(mocks.listArchives).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('2026-12-02')
    expect(wrapper.text()).toContain('2.0 KB')
    expect(wrapper.text()).toContain('当期')
    expect(wrapper.text()).toContain('历史')
    expect(button(wrapper, '刷新').classes()).not.toContain('is-loading')
  })

  it('空目录展示专用说明；列表请求失败后可手动刷新恢复真实数据', async () => {
    // 现场风险：网关刚启动或接口故障时都需要可恢复入口，不能永远停在空列表。
    mocks.listArchives.mockResolvedValueOnce([])
    const wrapper = await mountPage()
    expect(wrapper.text()).toContain('日志目录下暂无归档文件')

    mocks.listArchives.mockRejectedValueOnce(new Error('日志目录不可读'))
    await button(wrapper, '刷新').trigger('click')
    await settle()
    expect(wrapper.text()).toContain('日志目录下暂无归档文件')
    expect(button(wrapper, '刷新').classes()).not.toContain('is-loading')

    mocks.listArchives.mockResolvedValueOnce([HISTORY])
    await button(wrapper, '刷新').trigger('click')
    await settle()
    expect(mocks.listArchives).toHaveBeenCalledTimes(3)
    expect(wrapper.text()).toContain('2026-12-01')
    expect(wrapper.text()).not.toContain('日志目录下暂无归档文件')
  })

  it('查看归档展示日志尾部；读取失败显示原因，重试空文件时显示空文件而非旧错误', async () => {
    // 现场风险：把取样失败当成“当天无日志”会丢掉关键证据，重试也不能残留旧报错。
    const wrapper = await mountPage()
    mocks.viewArchive.mockResolvedValueOnce({
      date: HISTORY.date,
      lines: [{
        time: '2026-12-01T10:20:30.123Z',
        level: 'ERROR',
        target: 'collector',
        message: '串口读取超时',
        raw: '{}',
      }],
    })
    await button(wrapper, '查看').trigger('click')
    await settle()
    expect(mocks.viewArchive).toHaveBeenCalledWith('2026-12-02')
    expect(wrapper.text()).toContain('2026-12-02 日志尾部')
    expect(wrapper.text()).toContain('10:20:30')
    expect(wrapper.text()).toContain('collector')
    expect(wrapper.text()).toContain('串口读取超时')

    mocks.viewArchive.mockRejectedValueOnce(new Error('读取日志超时'))
    await button(wrapper, '查看').trigger('click')
    await settle()
    expect(wrapper.text()).toContain('读取日志超时')
    expect(wrapper.text()).not.toContain('串口读取超时')
    expect(wrapper.text()).not.toContain('该日没有日志内容')

    mocks.viewArchive.mockResolvedValueOnce({ date: CURRENT.date, lines: [] })
    await button(wrapper, '查看').trigger('click')
    await settle()
    expect(wrapper.text()).toContain('该日没有日志内容')
    expect(wrapper.text()).not.toContain('读取日志超时')
  })

  it('下载当期与指定日期分别传参，成功提示对应文件', async () => {
    // 现场风险：下载参数串日期会拿到错误时段的日志，误导根因分析。
    const wrapper = await mountPage()
    await button(wrapper, '下载当期日志').trigger('click')
    await settle()
    expect(mocks.downloadArchive).toHaveBeenLastCalledWith(undefined)
    expect(mocks.success).toHaveBeenCalledWith('已下载当期日志')

    await button(wrapper, '下载').trigger('click')
    await settle()
    expect(mocks.downloadArchive).toHaveBeenLastCalledWith('2026-12-02')
    expect(mocks.success).toHaveBeenCalledWith('已下载 2026-12-02 的日志')
  })

  it('下载失败给出动作语境且不谎报成功', async () => {
    // 现场风险：浏览器未保存文件却提示成功，会让故障证据在交接时丢失。
    mocks.downloadArchive.mockRejectedValue(new Error('磁盘写入失败'))
    const wrapper = await mountPage()
    await button(wrapper, '下载当期日志').trigger('click')
    await settle()
    expect(mocks.showToast).toHaveBeenCalledWith(expect.any(Error), '下载日志失败')
    expect(mocks.success).not.toHaveBeenCalled()
  })
})
