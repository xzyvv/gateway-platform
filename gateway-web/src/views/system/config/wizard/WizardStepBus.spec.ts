import { describe, it, expect, beforeEach } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElButton, ElOption, ElSelect } from 'element-plus'
import WizardStepBus from './WizardStepBus.vue'
import PortSelect from '@/components/industrial/PortSelect.vue'
import BaudrateSelect from '@/components/industrial/BaudrateSelect.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import type { BusConfig } from '@/api/types'
import type { NewBusForm } from './types'

const existingBus = {
  port_name: 'COM1',
  protocol: 'modbus_rtu',
  baud_rate: 9600,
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
})
