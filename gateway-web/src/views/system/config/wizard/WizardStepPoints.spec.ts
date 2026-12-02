import { describe, it, expect } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElButton, ElSelect } from 'element-plus'
import WizardStepPoints from './WizardStepPoints.vue'
import DataTable from '@/components/DataTable.vue'
import type { BusConfig, PointConfig } from '@/api/types'
import type { ManualPointForm } from './types'

const modbus = { port_name: 'COM1', protocol: 'modbus_rtu', baud_rate: 9600 } as BusConfig
const savedPoint = {
  id: 'dev1_40001',
  name: '电压',
  address: '40001',
  data_type: 'f32',
  interval: 5,
} as PointConfig

interface PointProps {
  deviceName: string
  selectedBus: BusConfig | undefined
  deviceAddress: string | undefined
  points: PointConfig[]
  loadingPoints: boolean
  addingPoint: boolean
  manual: ManualPointForm
}

function mountStep(overrides: Partial<PointProps> = {}) {
  return mount(WizardStepPoints, {
    props: {
      deviceName: '电表 A',
      selectedBus: modbus,
      deviceAddress: '3',
      points: [savedPoint],
      loadingPoints: false,
      addingPoint: false,
      manual: { name: '', address: '', dataType: 'i16' },
      ...overrides,
    },
  })
}

function addButton(wrapper: VueWrapper) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === '添加点位')
  expect(target, '应存在添加点位按钮').toBeTruthy()
  return target!
}

async function settle() {
  await flushPromises()
  await nextTick()
}

describe('WizardStepPoints.vue', () => {
  it('加载中只显示明确进度，不用旧表格或空表单误导操作', () => {
    // 现场风险：加载期间继续提交可能基于旧设备状态建点，必须隐藏录入区。
    const wrapper = mountStep({ loadingPoints: true })
    expect(wrapper.text()).toContain('正在加载该设备的点位…')
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
    expect(wrapper.find('.point-form').exists()).toBe(false)
    expect(wrapper.findAll('button').filter((item) => item.text().includes('添加点位'))).toHaveLength(0)
  })

  it('已有点位展示名称、地址、类型和周期，同时回显设备与总线', async () => {
    // 现场风险：补录前必须能核对已有寄存器，否则容易重复或跨区建点。
    const wrapper = mountStep()
    await settle()
    expect(wrapper.text()).toContain('电表 A')
    expect(wrapper.text()).toContain('COM1')
    expect(wrapper.text()).toContain('3')
    expect(wrapper.text()).toContain('dev1_40001')
    expect(wrapper.text()).toContain('40001')
    expect(wrapper.text()).toContain('f32')
    const tableProps = wrapper.findComponent(DataTable).props() as unknown as { data: PointConfig[] }
    expect(tableProps.data).toEqual([savedPoint])
  })

  it('空点位时保留 Modbus 补录表单，添加按钮可用', () => {
    // 现场风险：新设备往往没有配置点位，空列表不能把唯一补录入口一起隐藏。
    const wrapper = mountStep({ points: [] })
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
    expect(wrapper.find('.point-form').exists()).toBe(true)
    expect(addButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).toContain('5 位地址 = 区段首位 + 1 基序号')
  })

  it('补录名称、寄存器和类型写回模型，点击后上抛添加事件并防重复提交', async () => {
    // 现场风险：地址或数据类型断链会让后端保存错误寻址，现场表现为“有点无数”。
    const manual: ManualPointForm = { name: '', address: '', dataType: 'i16' }
    const wrapper = mountStep({ points: [], manual })
    await wrapper.get('input[placeholder="如：电压"]').setValue('电流')
    await wrapper.get('input[placeholder="40001"]').setValue('30002')
    wrapper.findComponent(ElSelect).vm.$emit('update:modelValue', 'u16')
    await nextTick()
    expect(manual).toEqual({ name: '电流', address: '30002', dataType: 'u16' })

    await addButton(wrapper).trigger('click')
    expect(wrapper.emitted('add-point')).toHaveLength(1)
    await wrapper.setProps({ addingPoint: true })
    const componentButton = wrapper.findAllComponents(ElButton).find((item) => item.text().includes('添加点位'))!
    expect(componentButton.props('loading')).toBe(true)
    expect(addButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('非 Modbus 隐藏寄存器表单并禁用添加，展示协议专用指引', async () => {
    // 现场风险：DLT645 按数据标识寻址，套用 Modbus 寄存器会生成无法采集的点。
    const dlt645 = { ...modbus, protocol: 'dlt645' }
    const wrapper = mountStep({ selectedBus: dlt645, points: [] })
    expect(wrapper.text()).toContain('当前总线不是 Modbus')
    expect(wrapper.text()).toContain('DLT645 / CJT188')
    expect(wrapper.find('.point-form').exists()).toBe(false)
    const target = addButton(wrapper)
    expect(target.attributes('disabled')).toBeDefined()
    ;(target.element as HTMLButtonElement).click()
    await nextTick()
    expect(wrapper.emitted('add-point')).toBeUndefined()
  })
})
