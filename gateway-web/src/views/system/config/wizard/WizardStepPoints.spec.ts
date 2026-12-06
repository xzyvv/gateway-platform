import { describe, it, expect } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElButton, ElSelect } from 'element-plus'
import WizardStepPoints from './WizardStepPoints.vue'
import PointBatchEditDrawer from '@/views/points/batchEdit/PointBatchEditDrawer.vue'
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
  canAddPoint: boolean
  deviceId?: string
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
      canAddPoint: true,
      deviceId: 'dev1',
      manual: { name: '', address: '', dataId: '', dataType: 'i16' },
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
    const manual: ManualPointForm = { name: '', address: '', dataId: '', dataType: 'i16' }
    const wrapper = mountStep({ points: [], manual })
    await wrapper.get('input[placeholder="如：电压"]').setValue('电流')
    await wrapper.get('input[placeholder="40001"]').setValue('30002')
    wrapper.findComponent(ElSelect).vm.$emit('update:modelValue', 'u16')
    await nextTick()
    expect(manual).toEqual({ name: '电流', address: '30002', dataId: '', dataType: 'u16' })

    await addButton(wrapper).trigger('click')
    expect(wrapper.emitted('add-point')).toHaveLength(1)
    await wrapper.setProps({ addingPoint: true })
    const componentButton = wrapper.findAllComponents(ElButton).find((item) => item.text().includes('添加点位'))!
    expect(componentButton.props('loading')).toBe(true)
    expect(addButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('批量录入打开统一表格，并携带当前设备与已有点位', async () => {
    const wrapper = mountStep()
    const button = wrapper.findAll('button').find((item) => item.text().includes('批量粘贴 / 表格录入'))
    expect(button).toBeTruthy()
    await button!.trigger('click')
    await nextTick()
    const drawer = wrapper.findComponent(PointBatchEditDrawer)
    expect(drawer.props('modelValue')).toBe(true)
    expect(drawer.props('mode')).toBe('wizard')
    expect(drawer.props('selectedDevice')).toBe('dev1')
    expect(drawer.props('points')).toEqual([savedPoint])
  })

  it('DLT645 分开显示设备通信地址与 DI，DI 写入独立模型而不是 address', async () => {
    const dlt645 = { ...modbus, protocol: 'dlt645' }
    const manual: ManualPointForm = { name: '', address: '', dataId: '', dataType: 'u32' }
    const wrapper = mountStep({ selectedBus: dlt645, points: [], manual, deviceAddress: '000000000001' })
    expect(wrapper.text()).toContain('表计地址与数据标识是两个字段')
    expect(wrapper.text()).toContain('000000000001')
    expect(wrapper.find('.point-form').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('5 位地址 = 区段首位 + 1 基序号')
    expect(wrapper.find('input[placeholder="按设备协议填写数据标识 / 软元件地址"]').exists()).toBe(false)
    await wrapper.get('input[placeholder="00010000"]').setValue('00010000')
    await addButton(wrapper).trigger('click')
    expect(manual.dataId).toBe('00010000')
    expect(manual.address).toBe('')
    expect(wrapper.emitted('add-point')).toHaveLength(1)
  })

  it('CJT188-2004 显示 4 位 DI 示例，不套用 Vendor7 的 14 位规则', () => {
    const cjt188 = { ...modbus, protocol: 'cjt188', variant: '2004' } as BusConfig
    const manual: ManualPointForm = { name: '', address: '', dataId: '', dataType: 'f32' }
    const wrapper = mountStep({ selectedBus: cjt188, points: [], manual })
    expect(wrapper.find('input[placeholder="901F"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('4 位十六进制')
  })
})
