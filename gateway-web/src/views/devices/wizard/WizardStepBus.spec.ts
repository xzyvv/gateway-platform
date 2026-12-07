import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElButton, ElInputNumber, ElOption, ElSelect } from 'element-plus'
import WizardStepBus from './WizardStepBus.vue'
import PortSelect from '@/components/industrial/PortSelect.vue'
import BaudrateSelect from '@/components/industrial/BaudrateSelect.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import type { BusConfig } from '@/api/types'
import type { NewBusForm } from './types'

const push = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))

const existingBus = {
  port_name: 'COM1',
  protocol: 'modbus_rtu',
  baud_rate: 9600,
  timeout_ms: 1000,
  retry_count: 2,
  retry_delay_ms: 200,
} as BusConfig

interface BusProps {
  buses: BusConfig[]
  addingBus: boolean
  canCreateBus: boolean
  busPick: string
  showNewBus: boolean
  newBus: NewBusForm
}

function mountStep(overrides: Partial<BusProps> = {}) {
  return mount(WizardStepBus, {
    props: {
      buses: [existingBus],
      addingBus: false,
      canCreateBus: true,
      busPick: 'COM1',
      showNewBus: false,
      newBus: { port_name: '', baud_rate: 9600, protocol: 'modbus_rtu' },
      ...overrides,
    },
  })
}

function button(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === text)
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target!
}

describe('WizardStepBus.vue', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('已有总线显示协议与波特率选项，选择结果回传主向导', async () => {
    // 现场风险：选错串口会让后续设备全部写到错误总线，不能只验证下拉框存在。
    const wrapper = mountStep({
      buses: [existingBus, { ...existingBus, port_name: 'COM2', baud_rate: 19200 }],
    })
    const select = wrapper.findComponent(ElSelect)
    expect(select.props('disabled')).toBe(false)
    expect(select.props('modelValue')).toBe('COM1')
    const options = wrapper.findAllComponents(ElOption)
    expect(options.map((option) => option.props('value'))).toEqual(['COM1', 'COM2'])
    expect(options[1]!.props('label')).toContain('modbus_rtu · 19200')

    select.vm.$emit('update:modelValue', 'COM2')
    await nextTick()
    expect(wrapper.emitted('update:busPick')).toEqual([['COM2']])
  })

  it('空总线禁用选择并保留新建入口，展开后展示三项必要参数', async () => {
    // 现场风险：首次建站通常没有任何总线，空态若无可操作入口会直接卡死向导。
    const wrapper = mountStep({ buses: [], busPick: '' })
    const select = wrapper.findComponent(ElSelect)
    expect(select.props('disabled')).toBe(true)
    expect(select.props('placeholder')).toBe('暂无总线，请先新建')

    await button(wrapper, '新增一条总线').trigger('click')
    expect(wrapper.emitted('update:showNewBus')).toEqual([[true]])
    await wrapper.setProps({ showNewBus: true })
    expect(wrapper.text()).toContain('新建总线')
    expect(wrapper.findComponent(PortSelect).exists()).toBe(true)
    expect(wrapper.findComponent(BaudrateSelect).exists()).toBe(true)
    expect(wrapper.findComponent(ProtocolSelector).exists()).toBe(true)
  })

  it('新建表单修改真实模型并发出新增事件，请求中按钮不可重复提交', async () => {
    // 现场风险：表单显示值若没写回模型，保存时会拿旧端口/旧协议热重载网关。
    const newBus: NewBusForm = { port_name: '', baud_rate: 9600, protocol: 'modbus_rtu' }
    const wrapper = mountStep({ showNewBus: true, newBus })
    wrapper.findComponent(PortSelect).vm.$emit('update:modelValue', 'COM7')
    wrapper.findComponent(BaudrateSelect).vm.$emit('update:modelValue', 19200)
    wrapper.findComponent(ProtocolSelector).vm.$emit('update:modelValue', 'dlt645')
    await nextTick()
    expect(newBus).toEqual({ port_name: 'COM7', baud_rate: 19200, protocol: 'dlt645' })

    await button(wrapper, '新增并选中').trigger('click')
    expect(wrapper.emitted('add-bus')).toHaveLength(1)
    await wrapper.setProps({ addingBus: true })
    const addButton = wrapper.findAllComponents(ElButton).find((item) => item.text().includes('新增并选中'))!
    expect(addButton.props('loading')).toBe(true)
    expect(button(wrapper, '新增并选中').attributes('disabled')).toBeDefined()
  })

  it('网络类协议改填总线名称与对端地址，不再展示串口端口与波特率', async () => {
    // 现场风险：网络协议按串口参数建档会得到一条没有端点的总线，运行时静默连不上。
    const newBus: NewBusForm = { port_name: '', baud_rate: 9600, protocol: 'iec104', tcp_addr: '' }
    const wrapper = mountStep({ showNewBus: true, newBus })

    expect(wrapper.findComponent(PortSelect).exists()).toBe(false)
    expect(wrapper.findComponent(BaudrateSelect).exists()).toBe(false)
    expect(wrapper.text()).toContain('对端地址')

    await wrapper.find('input[placeholder^="如: iec104_1"]').setValue('iec104_1')
    const endpoint = wrapper.findAll('input').find((i) => (i.attributes('placeholder') ?? '').includes('2404'))!
    await endpoint.setValue('192.168.1.10:2404')
    expect(newBus).toMatchObject({ port_name: 'iec104_1', tcp_addr: '192.168.1.10:2404' })
  })

  it('已有总线时取消新建只收起表单，不误发写入事件', async () => {
    // 现场风险：取消操作若触发新增，会在用户明确放弃时仍改写运行中的网关。
    const wrapper = mountStep({ showNewBus: true })
    await button(wrapper, '取消').trigger('click')
    expect(wrapper.emitted('update:showNewBus')).toEqual([[false]])
    expect(wrapper.emitted('add-bus')).toBeUndefined()
  })

  it('选中总线后就地露出通信参数，改动后可保存（不必跳页调参）', async () => {
    // 现场风险：建完总线只能跳到「运行参数 › 通信参数」再调超时/重试，链路在这里断掉。
    const wrapper = mountStep()
    const numbers = wrapper.findAllComponents(ElInputNumber)
    expect(numbers.map((item) => item.props('modelValue'))).toEqual([1000, 2, 200])
    // 未改动时不允许保存，避免无意义的热重载
    expect(button(wrapper, '保存通信参数').attributes('disabled')).toBeDefined()

    numbers[0]!.vm.$emit('update:modelValue', 1500)
    await nextTick()
    await button(wrapper, '保存通信参数').trigger('click')
    expect(wrapper.emitted('save-bus-params')).toEqual([[{ timeout_ms: 1500, retry_count: 2, retry_delay_ms: 200 }]])
  })

  it('切换总线后通信参数回到该总线的真实值', async () => {
    const other = { ...existingBus, port_name: 'COM2', timeout_ms: 3000, retry_count: 5, retry_delay_ms: 500 }
    const wrapper = mountStep({ buses: [existingBus, other] })
    expect(wrapper.findAllComponents(ElInputNumber)[0]!.props('modelValue')).toBe(1000)

    await wrapper.setProps({ busPick: 'COM2' })
    expect(wrapper.findAllComponents(ElInputNumber).map((item) => item.props('modelValue')))
      .toEqual([3000, 5, 500])
    expect(button(wrapper, '保存通信参数').attributes('disabled')).toBeDefined()
  })

  it('没有总线配置权限时通信参数只读且不提供保存按钮', async () => {
    const wrapper = mountStep({ canCreateBus: false })
    expect(wrapper.findAllComponents(ElInputNumber).every((item) => item.props('disabled'))).toBe(true)
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '保存通信参数')).toBe(false)
  })

  it('「更多总线参数」直达运行参数 › 总线分节', async () => {
    const wrapper = mountStep()
    await button(wrapper, '更多总线参数').trigger('click')
    expect(push).toHaveBeenCalledWith({
      name: 'ConfigHub',
      query: { tab: 'runtime-config', section: 'buses' },
    })
  })
})
