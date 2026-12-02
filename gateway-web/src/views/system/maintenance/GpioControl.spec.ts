import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElSwitch } from 'element-plus'

const mocks = vi.hoisted(() => ({
  getIoStatus: vi.fn(),
  controlIo: vi.fn(),
  startPoll: vi.fn(),
  stopPoll: vi.fn(),
  showToast: vi.fn(),
  logError: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@/api/acquisition/devices', () => ({
  getIoStatus: () => mocks.getIoStatus(),
  controlIo: (index: number, action: 'on' | 'off') => mocks.controlIo(index, action),
}))
vi.mock('@/composables/core/usePolling', () => ({
  usePolling: () => ({ start: mocks.startPoll, stop: mocks.stopPoll }),
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
vi.mock('@/utils/logger', () => ({ logError: mocks.logError }))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: mocks.success, error: mocks.error, warning: mocks.warning, info: mocks.info },
  }
})

import GpioControl from './GpioControl.vue'
import type { IoStatus } from '@/api/acquisition/devices'

function ioStatus(patch: Partial<IoStatus> = {}): IoStatus {
  return {
    di: [true, false, true, false],
    di_quality: [true, true, false, true],
    do_state: [false, true, false, false],
    platform_supported: true,
    ...patch,
  }
}

const wrappers: VueWrapper[] = []

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

async function mountPage() {
  const wrapper = mount(GpioControl)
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
  mocks.getIoStatus.mockResolvedValue(ioStatus())
  mocks.controlIo.mockResolvedValue({ status: 'ok', index: 0, on: true })
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('GpioControl.vue — 现场 IO 排障与安全控制', () => {
  it('支持平台展示真实 DI/DO 与异常质量，手动刷新重新取样', async () => {
    // 现场风险：把后端默认 OFF 或坏质量信号当成正常状态，会误导接线与传感器排查。
    const wrapper = await mountPage()
    expect(mocks.getIoStatus).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('DI 有异常')
    expect(wrapper.findAll('.group-card')).toHaveLength(2)
    expect(wrapper.findAll('.pin-name').map((node) => node.text())).toEqual([
      'DI0', 'DI1', 'DI2', 'DI3', 'DO0', 'DO1', 'DO2', 'DO3',
    ])
    expect(wrapper.findAll('.pin-value').map((node) => node.text())).toEqual([
      'HIGH', 'LOW', 'HIGH', 'LOW', 'OFF', 'ON', 'OFF', 'OFF',
    ])
    expect(wrapper.text()).toContain('信号异常')
    expect(wrapper.text()).toContain('最后更新')

    mocks.getIoStatus.mockResolvedValueOnce(ioStatus({ di_quality: [true, true, true, true] }))
    await button(wrapper, '刷新').trigger('click')
    await settle()
    expect(mocks.getIoStatus).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('DI 输入正常')
  })

  it('Windows 等不支持平台明确降级，不渲染伪造引脚状态或任何 DO 控制入口', async () => {
    // 现场风险：非 Linux 后端默认数组若照常展示，会让运维误拉不存在的继电器。
    mocks.getIoStatus.mockResolvedValue(ioStatus({
      platform_supported: false,
      di: [false, false, false, false],
      di_quality: [false, false, false, false],
      do_state: [false, false, false, false],
    }))
    const wrapper = await mountPage()
    expect(wrapper.text()).toContain('当前平台不支持 GPIO 控制')
    expect(wrapper.text()).toContain('Linux + gpiod')
    expect(wrapper.text()).toContain('控制入口已禁用')
    expect(wrapper.findAll('.group-card')).toHaveLength(0)
    expect(wrapper.findAll('.pin-actions button')).toHaveLength(0)
    expect(wrapper.findAll('button').some((item) => item.text().includes('拉高'))).toBe(false)
    expect(mocks.controlIo).not.toHaveBeenCalled()
  })

  it('DO 拉高按引脚和 on 动作下发，成功后采用后端真实状态并允许继续操作', async () => {
    // 现场风险：索引或动作错误会控制错继电器；只做乐观更新还可能显示与硬件相反的状态。
    const wrapper = await mountPage()
    const toggle = button(wrapper, '拉高')
    await toggle.trigger('click')
    await settle()
    expect(mocks.controlIo).toHaveBeenCalledWith(0, 'on')
    expect(mocks.success).toHaveBeenCalledWith('DO0 已拉高')
    const firstDo = wrapper.findAll('.pin-row')[4]!
    expect(firstDo.find('.pin-value').text()).toBe('ON')
    expect(button(wrapper, '拉低').attributes('disabled')).toBeUndefined()
  })

  it('DO 拉低失败展示具体引脚和原因，保持原状态且解除忙碌禁用', async () => {
    // 现场风险：失败仍翻转页面状态会让运维误判继电器已经动作，忙碌锁死则无法重试。
    mocks.controlIo.mockRejectedValueOnce(new Error('gpiod busy'))
    const wrapper = await mountPage()
    await button(wrapper, '拉低').trigger('click')
    await settle()
    expect(mocks.controlIo).toHaveBeenCalledWith(1, 'off')
    expect(mocks.error).toHaveBeenCalledWith('控制 DO1 失败：gpiod busy')
    expect(mocks.logError).toHaveBeenCalledWith('gpio-ctrl', expect.any(Error))
    expect(wrapper.findAll('.pin-row')[5]!.find('.pin-value').text()).toBe('ON')
    expect(button(wrapper, '拉低').attributes('disabled')).toBeUndefined()
    expect(mocks.success).not.toHaveBeenCalled()
  })

  it('状态加载失败显示不可用空态并提示，刷新重试恢复；自动刷新启停调用轮询', async () => {
    // 现场风险：状态接口失败后无恢复入口，或自动刷新开关只变外观不工作，都会中断排障。
    mocks.getIoStatus.mockRejectedValueOnce(new Error('io service offline'))
    const wrapper = await mountPage()
    expect(mocks.showToast).toHaveBeenCalledWith(expect.any(Error), '加载 GPIO 状态失败')
    expect(mocks.logError).toHaveBeenCalledWith('gpio', expect.any(Error))
    expect(wrapper.text()).toContain('GPIO 状态不可用')
    expect(wrapper.findAll('.group-card')).toHaveLength(0)

    await button(wrapper, '刷新').trigger('click')
    await settle()
    expect(mocks.getIoStatus).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('.group-card')).toHaveLength(2)

    const auto = wrapper.findComponent(ElSwitch)
    auto.vm.$emit('change', true)
    expect(mocks.startPoll).toHaveBeenCalledWith(true)
    auto.vm.$emit('change', false)
    expect(mocks.stopPoll).toHaveBeenCalledOnce()
  })
})
