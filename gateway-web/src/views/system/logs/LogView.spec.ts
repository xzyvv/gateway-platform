import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElDatePicker } from 'element-plus'

const mocks = vi.hoisted(() => ({
  listAuditLogs: vi.fn(),
  showToast: vi.fn(),
  logError: vi.fn(),
  notify: vi.fn(),
  triggerDownload: vi.fn(),
  downloadTableCsv: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))

const routerState = vi.hoisted(() => ({
  route: { query: {} as Record<string, string>, path: '/system/logs' },
  replace: vi.fn(),
  push: vi.fn(),
}))

type FakeLogSocket = {
  onLog: ((line: string) => void) | null
  onStatusChange: ((status: string, attempts?: number) => void) | null
  connect: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}
const socketState = vi.hoisted(() => ({ last: null as FakeLogSocket | null }))

vi.mock('vue-router', () => ({
  useRoute: () => routerState.route,
  useRouter: () => ({
    currentRoute: { value: routerState.route },
    replace: routerState.replace,
    push: routerState.push,
  }),
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: mocks.success, error: mocks.error, warning: mocks.warning, info: mocks.info },
  }
})
vi.mock('@/api/system/auditLog', () => ({
  listAuditLogs: (filter: unknown) => mocks.listAuditLogs(filter),
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
vi.mock('@/utils/logger', () => ({ logError: mocks.logError }))
vi.mock('@/composables/uplink/useWebhook', () => ({
  useWebhook: () => ({ notify: mocks.notify }),
}))
vi.mock('@/utils/csv/exportCsv', () => ({
  triggerDownload: mocks.triggerDownload,
  downloadTableCsv: mocks.downloadTableCsv,
  csvFilename: (prefix: string) => `${prefix}-test.csv`,
}))
vi.mock('@/utils/websocket', () => ({
  GatewayWebSocket: class {
    onLog: ((line: string) => void) | null = null
    onStatusChange: ((status: string, attempts?: number) => void) | null = null
    connect = vi.fn()
    close = vi.fn()

    constructor() {
      socketState.last = this
    }
  },
}))

import LogView from './LogView.vue'
import FilterToolbar, { INPUT_DEBOUNCE_MS } from '@/components/FilterToolbar.vue'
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

/** 文本筛选输入有防抖窗口：等窗口过去再断言（时长取自组件导出，不写死） */
async function settleAfterTyping() {
  await new Promise((resolve) => setTimeout(resolve, INPUT_DEBOUNCE_MS))
  await settle()
}

async function mountView(source: 'realtime' | 'audit') {
  const wrapper = mount(LogView, { props: { source } })
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

function button(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === text)
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target!
}

/** 50 条会立即冲刷日志缓冲，避免用例依赖真实定时器。 */
function feedLogs(lines: string[]) {
  for (const line of lines) socketState.last!.onLog!(line)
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
  socketState.last = null
  routerState.route = { query: {}, path: '/system/logs' }
  routerState.replace.mockImplementation(({ query }: { query: Record<string, string> }) => {
    routerState.route.query = { ...query }
    return Promise.resolve()
  })
  mocks.notify.mockResolvedValue(undefined)
  mocks.listAuditLogs.mockResolvedValue([])
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('LogView.vue — 实时日志来源', () => {
  it('连接后接收日志，关键词和级别筛选同步 URL，无命中时给出明确空态', async () => {
    // 现场风险：日志页空白或筛选计数不准，会让运维误判网关静默、漏掉真正的 ERROR。
    const wrapper = await mountView('realtime')
    expect(wrapper.text()).toContain('暂无日志')
    expect(socketState.last!.connect).toHaveBeenCalledOnce()

    socketState.last!.onStatusChange!('connected', 0)
    feedLogs([...Array.from({ length: 49 }, (_, i) => `INFO sensor ${i}`), 'ERROR disk full'])
    await settle()
    expect(wrapper.text()).toContain('已连接')
    expect(wrapper.findAll('.log-line')).toHaveLength(50)
    expect(wrapper.text()).toContain('50 / 50 条')

    await wrapper.get('input[aria-label="过滤日志"]').setValue('disk')
    await button(wrapper, 'ERROR').trigger('click')
    await settleAfterTyping()
    expect(wrapper.findAll('.log-line')).toHaveLength(1)
    expect(wrapper.find('.log-line').text()).toContain('disk full')
    expect(wrapper.find('.log-line mark').text()).toBe('disk')
    expect(wrapper.text()).toContain('1 / 50 条')
    expect(routerState.replace).toHaveBeenLastCalledWith({
      query: { filter: 'disk', level: 'error' },
    })

    await wrapper.get('input[aria-label="过滤日志"]').setValue('不存在的故障')
    await settleAfterTyping()
    expect(wrapper.findAll('.log-line')).toHaveLength(0)
    expect(wrapper.text()).toContain('当前过滤条件下没有日志')
  })

  it('导出包含真实日志内容和日期文件名，暂停拒收新行，清空恢复零条空态', async () => {
    // 现场风险：导出空文件、暂停后仍滚动或清空不彻底，都会破坏故障取证的时间线。
    const wrapper = await mountView('realtime')
    await button(wrapper, '导出').trigger('click')
    expect(mocks.warning).toHaveBeenCalledWith('暂无日志可导出')
    expect(mocks.triggerDownload).not.toHaveBeenCalled()

    feedLogs([...Array.from({ length: 49 }, (_, i) => `INFO line ${i}`), 'ERROR export-me'])
    await settle()
    await button(wrapper, '导出').trigger('click')
    const blob = mocks.triggerDownload.mock.calls[0]![0] as Blob
    const filename = mocks.triggerDownload.mock.calls[0]![1] as string
    expect(await blob.text()).toContain('ERROR export-me')
    expect((await blob.text()).split('\n')).toHaveLength(50)
    expect(filename).toMatch(/^gateway-logs-\d{4}-\d{2}-\d{2}\.log$/)
    expect(mocks.success).toHaveBeenCalledWith('已导出 50 条日志')

    await button(wrapper, '暂停').trigger('click')
    socketState.last!.onLog!('ERROR paused-line')
    await settle()
    expect(wrapper.text()).toContain('继续')
    expect(wrapper.text()).not.toContain('paused-line')

    await button(wrapper, '清空').trigger('click')
    await settle()
    expect(wrapper.findAll('.log-line')).toHaveLength(0)
    expect(wrapper.text()).toContain('0 / 0 条')
    expect(wrapper.text()).toContain('暂无日志')
  })

  it('级别与告警关键词计入「清除筛选」，一键清除后恢复全部日志', async () => {
    // 现场风险：清除筛选漏掉级别或告警关键词，用户会以为日志丢了。
    const wrapper = await mountView('realtime')
    feedLogs([...Array.from({ length: 49 }, (_, i) => `INFO line ${i}`), 'ERROR boom'])
    await settle()

    await button(wrapper, 'ERROR').trigger('click')
    await settle()
    expect(wrapper.findAll('.log-line')).toHaveLength(1)

    await wrapper.get('input[aria-label="告警关键词"]').setValue('boom')
    await settleAfterTyping()
    expect(wrapper.text()).toContain('清除筛选(2)')

    await button(wrapper, '清除筛选(2)').trigger('click')
    await settle()
    expect(wrapper.findAll('.log-line')).toHaveLength(50)
    expect(wrapper.text()).toContain('50 / 50 条')
  })
})

describe('LogView.vue — 配置审计来源', () => {
  it('首屏按默认 limit=200 请求，加载中传给表格，空结果显示审计专用空态', async () => {
    // 现场风险：默认参数漂移会漏查记录；加载与真空不分会让运维误判无人改过配置。
    let resolveList!: (rows: AuditLogEntry[]) => void
    mocks.listAuditLogs.mockReturnValue(new Promise<AuditLogEntry[]>((resolve) => { resolveList = resolve }))
    const wrapper = mount(LogView, { props: { source: 'audit' } })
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
    const wrapper = await mountView('audit')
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

  it('动作筛选只认 audit_action：深链动作键 action 不再被当成筛选值', async () => {
    // 现场风险：审计页把筛选写进 action 时，其它页会把它误读成「打开编辑」深链。
    routerState.route = { query: { action: 'edit', audit_action: 'device.delete' }, path: '/system/audit' }
    await mountView('audit')

    expect(mocks.listAuditLogs).toHaveBeenCalledWith({
      ...DEFAULT_FILTER,
      action: 'device.delete',
    })
  })

  it('加载失败提示原因并结束加载，重新查询重试后展示新记录', async () => {
    // 现场风险：接口失败后页面卡死或无法重查，会让配置事故无法追溯。
    mocks.listAuditLogs.mockRejectedValueOnce(new Error('审计服务不可用'))
    const wrapper = await mountView('audit')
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

  it('统一导出入口导出全部查询结果（不是当前页），无记录时给出提示', async () => {
    // 现场风险：导出只给当前页会让工单里的变更凭据缺一大段。
    const wrapper = await mountView('audit')
    await button(wrapper, '导出').trigger('click')
    expect(mocks.warning).toHaveBeenCalledWith('暂无审计记录可导出')
    expect(mocks.downloadTableCsv).not.toHaveBeenCalled()

    const rows = Array.from({ length: 45 }, (_, i) => entry(i))
    mocks.listAuditLogs.mockResolvedValue(rows)
    wrapper.findComponent(FilterToolbar).vm.$emit('search')
    await settle()

    await button(wrapper, '导出').trigger('click')
    expect(mocks.downloadTableCsv).toHaveBeenCalledTimes(1)
    const [header, body, filename] = mocks.downloadTableCsv.mock.calls[0]! as [string[], unknown[][], string]
    expect(header).toEqual(['时间', '操作来源', '操作', '对象', '详情'])
    expect(body).toHaveLength(45)
    expect(body[0]).toEqual([expect.any(String), 'operator-a', 'device.delete', 'meter-0', '变更详情 0'])
    expect(filename).toBe('config-audit-test.csv')
    expect(mocks.success).toHaveBeenCalledWith('已导出 45 条审计记录')
  })

  it('45 条记录按每页 20 条客户端分页，翻页不重复请求，调大页容量后回到第一页', async () => {
    // 现场风险：把整批记录当一页或翻页重发筛选请求，会造成遗漏、重复和前后页数据不一致。
    const rows = Array.from({ length: 45 }, (_, i) => entry(i))
    mocks.listAuditLogs.mockResolvedValue(rows)
    const wrapper = await mountView('audit')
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
