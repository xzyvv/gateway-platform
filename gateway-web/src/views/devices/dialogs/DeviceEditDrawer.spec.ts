import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import DeviceEditDrawer from './DeviceEditDrawer.vue'
import BusSelect from '@/components/industrial/BusSelect.vue'
import type { DeviceConfig } from '@/api/types'

/**
 * 就地改设备总线 / 协议的抽屉（DeviceEditDrawer.vue）回归护栏。
 *
 * 守的是三条链路：
 * 1. 打开时按设备 ID 从网关最新列表回填（不信任调用方手里的旧行）；
 * 2. 保存走 updateDevice（与设备清单同一份表单与提交体），成功后上抛 saved；
 * 3. 协议按模板纠正——设备历史配置里的协议可能与模板不一致，照旧提交会整台采不到数据。
 */

const mocks = vi.hoisted(() => ({
  listDevices: vi.fn(),
  createDevice: vi.fn(),
  updateDevice: vi.fn(),
  deleteDevice: vi.fn(),
  listTemplates: vi.fn(),
  saveTemplate: vi.fn(),
  getConfig: vi.fn(),
  postConfig: vi.fn(),
  validateConfigDraft: vi.fn(),
  push: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/points', query: {} }),
  useRouter: () => ({ push: mocks.push }),
}))

vi.mock('@/api/acquisition/devices', () => ({
  listDevices: mocks.listDevices,
  createDevice: mocks.createDevice,
  updateDevice: mocks.updateDevice,
  deleteDevice: mocks.deleteDevice,
}))

vi.mock('@/api/acquisition/templates', () => ({
  listTemplates: mocks.listTemplates,
  saveTemplate: mocks.saveTemplate,
}))

vi.mock('@/api/uplink/config', () => ({
  getConfig: mocks.getConfig,
  postConfig: mocks.postConfig,
  validateConfigDraft: mocks.validateConfigDraft,
}))

vi.mock('@/utils/ui/feedbackMessage', () => ({
  ElMessage: {
    success: mocks.success,
    warning: mocks.warning,
    error: vi.fn(),
    errorAction: vi.fn(),
  },
}))

const device: DeviceConfig = {
  id: 'dev1',
  name: '电表 A',
  template: '三相电表',
  bus: 'COM1',
  protocol: 'modbus',
  address: '3',
  slave_id: 3,
  address_map: null,
  interval: 5,
} as unknown as DeviceConfig

function mountDrawer(deviceId = 'dev1'): VueWrapper {
  return mount(DeviceEditDrawer, {
    props: { modelValue: true, deviceId },
    attachTo: document.body,
  })
}

function buttonByText(text: string): HTMLButtonElement {
  const target = Array.from(document.body.querySelectorAll('button'))
    .find((item) => item.textContent?.trim() === text)
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target as HTMLButtonElement
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listDevices.mockResolvedValue([structuredClone(device)])
  mocks.listTemplates.mockResolvedValue([{ name: '三相电表', protocol: 'modbus', points: [] }])
  mocks.getConfig.mockResolvedValue({
    buses: [
      { port_name: 'COM1', protocol: 'modbus', baud_rate: 9600 },
      { port_name: 'COM2', protocol: 'modbus', baud_rate: 19200 },
    ],
  })
  mocks.updateDevice.mockResolvedValue({ status: 'ok' })
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('DeviceEditDrawer.vue', () => {
  it('打开时按最新设备回填，保存走 updateDevice 并上抛 saved 后关闭', async () => {
    const wrapper = mountDrawer()
    await flushPromises()

    const nameInput = document.body.querySelector('input[placeholder="请输入设备名称"]') as HTMLInputElement
    expect(nameInput.value).toBe('电表 A')
    expect(document.body.textContent).toContain('总线与协议属于设备')

    // 改总线：与设备清单同一个 BusSelect
    wrapper.findComponent(BusSelect).vm.$emit('update:modelValue', 'COM2')
    await flushPromises()

    buttonByText('保存设备修改').click()
    await flushPromises()

    expect(mocks.updateDevice).toHaveBeenCalledTimes(1)
    const [id, payload] = mocks.updateDevice.mock.calls[0]! as [string, Record<string, unknown>]
    expect(id).toBe('dev1')
    expect(payload).toMatchObject({ id: 'dev1', name: '电表 A', bus: 'COM2', template: '三相电表' })
    expect(mocks.createDevice).not.toHaveBeenCalled()
    expect(wrapper.emitted('saved')).toEqual([['dev1']])
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false])
  })

  it('协议按模板纠正：历史配置与模板不一致时按模板提交', async () => {
    mocks.listDevices.mockResolvedValue([{ ...structuredClone(device), protocol: 's7comm' }])
    mocks.listTemplates.mockResolvedValue([{ name: '三相电表', protocol: 'dlt645', points: [] }])
    const wrapper = mountDrawer()
    await flushPromises()

    buttonByText('保存设备修改').click()
    await flushPromises()

    const [, payload] = mocks.updateDevice.mock.calls[0]! as [string, Record<string, unknown>]
    expect(payload.protocol).toBe('dlt645')
    expect(wrapper.emitted('saved')).toEqual([['dev1']])
  })

  it('设备已不存在时提示并关闭，不发任何写请求', async () => {
    mocks.listDevices.mockResolvedValue([])
    const wrapper = mountDrawer()
    await flushPromises()

    expect(mocks.warning).toHaveBeenCalledWith('网关中已找不到该设备，可能已被删除')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false])
    expect(mocks.updateDevice).not.toHaveBeenCalled()
  })
})
