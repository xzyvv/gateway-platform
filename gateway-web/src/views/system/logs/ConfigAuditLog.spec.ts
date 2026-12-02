import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElDatePicker } from 'element-plus'

const mocks = vi.hoisted(() => ({
  listAuditLogs: vi.fn(),
  showToast: vi.fn(),
  logError: vi.fn(),
}))

const routerState = vi.hoisted(() => ({
  route: { query: {} as Record<string, string>, path: '/system/audit' },
  replace: vi.fn(),
  push: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRoute: () => routerState.route,
  useRouter: () => ({
    currentRoute: { value: routerState.route },
    replace: routerState.replace,
    push: routerState.push,
  }),
}))
vi.mock('@/api/system/auditLog', () => ({
  listAuditLogs: (filter: unknown) => mocks.listAuditLogs(filter),
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
vi.mock('@/utils/logger', () => ({ logError: mocks.logError }))

import ConfigAuditLog from './ConfigAuditLog.vue'
import FilterToolbar from '@/components/FilterToolbar.vue'
import DataTable from '@/components/DataTable.vue'
import type { AuditLogEntry } from '@/api/system/auditLog'

const DEFAULT_FILTER = {
  action: undefined,
  target: undefined,
  source: undefined,
  ts_from: undefined,
  ts_to: undefined,
  limit: 200,
}

function entry(index: number): AuditLogEntry {
  return {
    ts: 1_700_000_000_000 + index,
    action: index % 2 ? 'config.update' : 'device.delete',
    target: `meter-${index}`,
    detail: `变更详情 ${index}`,
    source: 'operator-a',
  }
}

const wrappers: VueWrapper[] = []

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

async function mountPage() {
  const wrapper = mount(ConfigAuditLog)
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

/** DataTable 是泛型 SFC，直接读取内部 props 可避免 vue-tsc 把键名收窄成 never。 */
function auditTableProps(wrapper: VueWrapper) {
  return wrapper.findComponent(DataTable).vm.$.props as unknown as {
    data: AuditLogEntry[]
    loading: boolean
    total: number
    page: number
    pageSize: number
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  routerState.route = { query: {}, path: '/system/audit' }
  mocks.listAuditLogs.mockResolvedValue([])
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('ConfigAuditLog.vue — 配置变更追溯', () => {
  it('首屏按默认 limit=200 请求，加载中传给表格，空结果显示审计专用空态', async () => {
    // 现场风险：默认参数漂移会漏查记录；加载与真空不分会让运维误判无人改过配置。
    let resolveList!: (rows: AuditLogEntry[]) => void
    mocks.listAuditLogs.mockReturnValue(new Promise<AuditLogEntry[]>((resolve) => { resolveList = resolve }))
    const wrapper = mount(ConfigAuditLog)
    wrappers.push(wrapper)
    await nextTick()
    expect(auditTableProps(wrapper).loading).toBe(true)
    expect(mocks.listAuditLogs).toHaveBeenCalledWith(DEFAULT_FILTER)

    resolveList([])
    await settle()
    expect(auditTableProps(wrapper).loading).toBe(false)
    expect(wrapper.text()).toContain('暂无审计记录')
    expect(wrapper.text()).toContain('共 0 条')
  })

  it('组合筛选和时间范围完整传给后端，重置恢复全部默认参数', async () => {
    // 现场风险：筛选字段或毫秒时间戳丢失会查错时间窗，重置不彻底会继续隐藏关键变更。
    const wrapper = await mountPage()
    const toolbar = wrapper.findComponent(FilterToolbar)
    toolbar.vm.$emit('update:modelValue', {
      action: 'device.delete',
      target: 'meter-1',
      source: 'operator-a',
      limit: 500,
    })
    await settle()
    toolbar.vm.$emit('search')
    await settle()
    expect(mocks.listAuditLogs).toHaveBeenLastCalledWith({
      action: 'device.delete',
      target: 'meter-1',
      source: 'operator-a',
      ts_from: undefined,
      ts_to: undefined,
      limit: 500,
    })

    const picker = wrapper.findComponent(ElDatePicker)
    const range: [string, string] = ['1700000000000', '1700000001000']
    picker.vm.$emit('update:modelValue', range)
    picker.vm.$emit('change', range)
    await settle()
    expect(mocks.listAuditLogs).toHaveBeenLastCalledWith({
      action: 'device.delete',
      target: 'meter-1',
      source: 'operator-a',
      ts_from: 1_700_000_000_000,
      ts_to: 1_700_000_001_000,
      limit: 500,
    })

    toolbar.vm.$emit('reset')
    await settle()
    expect(mocks.listAuditLogs).toHaveBeenLastCalledWith(DEFAULT_FILTER)
    expect(picker.props('modelValue')).toBeNull()
  })

  it('加载失败提示原因并结束加载，重新查询重试后展示新记录', async () => {
    // 现场风险：接口失败后页面卡死或无法重查，会让配置事故无法追溯。
    mocks.listAuditLogs.mockRejectedValueOnce(new Error('审计服务不可用'))
    const wrapper = await mountPage()
    expect(mocks.showToast).toHaveBeenCalledWith(expect.any(Error), '加载审计日志失败')
    expect(mocks.logError).toHaveBeenCalledWith('audit-log', expect.any(Error))
    expect(auditTableProps(wrapper).loading).toBe(false)

    mocks.listAuditLogs.mockResolvedValueOnce([entry(1)])
    wrapper.findComponent(FilterToolbar).vm.$emit('search')
    await settle()
    expect(mocks.listAuditLogs).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('共 1 条')
    expect(wrapper.text()).toContain('meter-1')
    expect(wrapper.text()).toContain('变更详情 1')
  })

  it('45 条记录按每页 20 条客户端分页，翻页不重复请求，调大页容量后回到第一页', async () => {
    // 现场风险：把整批记录当一页或翻页重发筛选请求，会造成遗漏、重复和前后页数据不一致。
    const rows = Array.from({ length: 45 }, (_, i) => entry(i))
    mocks.listAuditLogs.mockResolvedValue(rows)
    const wrapper = await mountPage()
    const table = wrapper.findComponent(DataTable)
    const tableProps = auditTableProps(wrapper)
    expect(tableProps.total).toBe(45)
    expect(tableProps.page).toBe(1)
    expect(tableProps.pageSize).toBe(20)
    expect(tableProps.data).toHaveLength(20)
    expect(tableProps.data[0]!.target).toBe('meter-0')

    table.vm.$emit('update:page', 2)
    await settle()
    expect(tableProps.page).toBe(2)
    expect(tableProps.data).toHaveLength(20)
    expect(tableProps.data[0]!.target).toBe('meter-20')
    expect(mocks.listAuditLogs).toHaveBeenCalledOnce()

    table.vm.$emit('update:pageSize', 50)
    await settle()
    expect(tableProps.page).toBe(1)
    expect(tableProps.pageSize).toBe(50)
    expect(tableProps.data).toHaveLength(45)
    expect(mocks.listAuditLogs).toHaveBeenCalledOnce()
  })
})
