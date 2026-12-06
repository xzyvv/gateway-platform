import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'

const mocks = vi.hoisted(() => ({
  diagnosticsExec: vi.fn(),
  error: vi.fn(),
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: mocks.error, warning: vi.fn(), info: vi.fn() },
  }
})
vi.mock('@/api/diagnostics/raw', () => ({
  diagnosticsExec: (command: string) => mocks.diagnosticsExec(command),
}))

import DiagnosticConsole from './DiagnosticConsole.vue'

const wrappers: VueWrapper[] = []

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

async function mountPage() {
  const wrapper = mount(DiagnosticConsole)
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
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('DiagnosticConsole.vue — 白名单诊断命令', () => {
  it('先拦截白名单外输入，失败可见且加载态复位，重试使用原命令并展示输出', async () => {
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
    expect(mocks.error).toHaveBeenCalledWith('命令执行失败：gateway timeout')
    expect(button(wrapper, '执行').classes()).not.toContain('is-loading')

    mocks.diagnosticsExec.mockResolvedValueOnce({ output: '/dev/sda1  80%' })
    await button(wrapper, '执行').trigger('click')
    await settle()
    expect(mocks.diagnosticsExec).toHaveBeenCalledTimes(2)
    expect(mocks.diagnosticsExec).toHaveBeenNthCalledWith(2, 'df -h')
    expect(wrapper.get('.cmd-output').text()).toBe('/dev/sda1  80%')
  })

  it('快捷命令与自由输入走同一套白名单预校验', async () => {
    // 现场风险：快捷按钮与输入框各走一套校验，会出现「点了按钮却被后端拒」的 UX 撕裂。
    const wrapper = await mountPage()
    mocks.diagnosticsExec.mockResolvedValueOnce({ output: 'ok' })
    const quick = wrapper.findAll('.quick-cmds button')[0]!
    await quick.trigger('click')
    await settle()
    expect(mocks.diagnosticsExec).toHaveBeenCalledOnce()
    expect(wrapper.get('.cmd-output').text()).toBe('ok')
  })
})
