import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'

const mocks = vi.hoisted(() => ({
  diagnosticsExec: vi.fn(),
  notify: vi.fn(),
  triggerDownload: vi.fn(),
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
vi.mock('@/api/diagnostics/raw', () => ({
  diagnosticsExec: (command: string) => mocks.diagnosticsExec(command),
}))
vi.mock('@/composables/uplink/useWebhook', () => ({
  useWebhook: () => ({ notify: mocks.notify }),
}))
vi.mock('@/utils/csv/exportCsv', () => ({ triggerDownload: mocks.triggerDownload }))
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

import Logs from './Logs.vue'

const wrappers: VueWrapper[] = []

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

async function mountPage() {
  const wrapper = mount(Logs)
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

beforeEach(() => {
  vi.clearAllMocks()
  socketState.last = null
  routerState.route = { query: {}, path: '/system/logs' }
  routerState.replace.mockImplementation(({ query }: { query: Record<string, string> }) => {
    routerState.route.query = { ...query }
    return Promise.resolve()
  })
  mocks.notify.mockResolvedValue(undefined)
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('Logs.vue — 实时日志与诊断', () => {
  it('连接后接收日志，关键词和级别筛选同步 URL，无命中时给出明确空态', async () => {
    // 现场风险：日志页空白或筛选计数不准，会让运维误判网关静默、漏掉真正的 ERROR。
    const wrapper = await mountPage()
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
    await settle()
    expect(wrapper.findAll('.log-line')).toHaveLength(1)
    expect(wrapper.find('.log-line').text()).toContain('disk full')
    expect(wrapper.find('.log-line mark').text()).toBe('disk')
    expect(wrapper.text()).toContain('1 / 50 条')
    expect(routerState.replace).toHaveBeenLastCalledWith({
      query: { filter: 'disk', level: 'error' },
    })

    await wrapper.get('input[aria-label="过滤日志"]').setValue('不存在的故障')
    await settle()
    expect(wrapper.findAll('.log-line')).toHaveLength(0)
    expect(wrapper.text()).toContain('当前过滤条件下没有日志')
  })

  it('导出包含真实日志内容和日期文件名，暂停拒收新行，清空恢复零条空态', async () => {
    // 现场风险：导出空文件、暂停后仍滚动或清空不彻底，都会破坏故障取证的时间线。
    const wrapper = await mountPage()
    await button(wrapper, '导出日志').trigger('click')
    expect(mocks.warning).toHaveBeenCalledWith('暂无日志可导出')
    expect(mocks.triggerDownload).not.toHaveBeenCalled()

    feedLogs([...Array.from({ length: 49 }, (_, i) => `INFO line ${i}`), 'ERROR export-me'])
    await settle()
    await button(wrapper, '导出日志').trigger('click')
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

  it('诊断命令先拦截白名单外输入，失败可见且加载态复位，重试使用原命令并展示输出', async () => {
    // 现场风险：命令被静默拒绝、失败后按钮一直转圈或重试错命令，会直接卡住远程排障。
    const wrapper = await mountPage()
    const input = wrapper.get('input[aria-label="执行命令"]')
    await input.setValue('ls -l')
    await settle()
    expect(wrapper.find('.cmd-precheck-error').text()).toContain('白名单')
    await button(wrapper, '执行').trigger('click')
    expect(mocks.diagnosticsExec).not.toHaveBeenCalled()
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('白名单'))

    let rejectFirst!: (reason: Error) => void
    mocks.diagnosticsExec.mockImplementationOnce(() => new Promise<{ output: string }>((_resolve, reject) => {
      rejectFirst = reject
    }))
    await input.setValue('df -h')
    await button(wrapper, '执行').trigger('click')
    await nextTick()
    expect(button(wrapper, '执行').classes()).toContain('is-loading')
    rejectFirst(new Error('gateway timeout'))
    await settle()
    expect(mocks.diagnosticsExec).toHaveBeenCalledWith('df -h')
    expect(mocks.error).toHaveBeenCalledWith('命令执行失败，请稍后重试')
    expect(button(wrapper, '执行').classes()).not.toContain('is-loading')

    mocks.diagnosticsExec.mockResolvedValueOnce({ output: '/dev/sda1  80%' })
    await button(wrapper, '执行').trigger('click')
    await settle()
    expect(mocks.diagnosticsExec).toHaveBeenCalledTimes(2)
    expect(mocks.diagnosticsExec).toHaveBeenNthCalledWith(2, 'df -h')
    expect(wrapper.get('.cmd-output').text()).toBe('/dev/sda1  80%')
  })
})
