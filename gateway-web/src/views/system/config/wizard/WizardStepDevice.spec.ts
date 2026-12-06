import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElInputNumber, ElOption, ElSelect } from 'element-plus'
import WizardStepDevice from './WizardStepDevice.vue'
import type { BusConfig, DeviceConfig } from '@/api/types'
import type { DeviceTemplate } from '@/api/acquisition/templates'
import type { DeviceFormModel } from './types'

const selectedBus = {
  port_name: 'COM1',
  protocol: 'modbus_rtu',
  baud_rate: 9600,
} as BusConfig

const templates: DeviceTemplate[] = [
  { name: '三相电表', protocol: 'modbus_rtu', points: [{ name: '电压' }, { name: '电流' }] },
  { name: '水表', protocol: 'dlt645', points: [] },
]

function mountStep(deviceForm: DeviceFormModel, templateList = templates) {
  return mount(WizardStepDevice, {
    props: {
      selectedBus,
      templates: templateList,
      deviceForm,
      canCreateDevice: true,
      canCreateTemplate: true,
    },
  })
}

describe('WizardStepDevice.vue', () => {
  it('回显所选总线并列出模板点位数，必填项标识清晰', () => {
    // 现场风险：设备绑错总线或选到空模板会导致采不到数，回显信息必须足以核对。
    const wrapper = mountStep({ name: '', slaveId: 1, template: '' })
    expect(wrapper.text()).toContain('COM1')
    expect(wrapper.text()).toContain('modbus_rtu')
    expect(wrapper.text()).toContain('9600')
    expect(wrapper.text()).toContain('设备名称')
    expect(wrapper.text()).toContain('从站地址')
    expect(wrapper.text()).toContain('Modbus 从站地址 1~247')
    const options = wrapper.findAllComponents(ElOption)
    expect(options.map((option) => option.props('label'))).toEqual([
      '三相电表（2 个点位）',
      '水表（0 个点位）',
    ])
  })

  it('名称、从站地址和模板都写回同一个设备模型', async () => {
    // 现场风险：任一 v-model 断链都会让创建请求带空名称、错误站号或错误模板。
    const form: DeviceFormModel = { name: '', slaveId: 1, template: '' }
    const wrapper = mountStep(form)
    await wrapper.get('input[placeholder="如：1 号电表"]').setValue('  1 号电表  ')
    wrapper.findComponent(ElInputNumber).vm.$emit('update:modelValue', 8)
    wrapper.findComponent(ElSelect).vm.$emit('update:modelValue', '三相电表')
    await nextTick()

    expect(form).toEqual({ name: '  1 号电表  ', slaveId: 8, template: '三相电表' })
    expect(wrapper.findComponent(ElInputNumber).props('min')).toBe(1)
    expect(wrapper.findComponent(ElInputNumber).props('max')).toBe(247)
  })

  it('模板库为空时选择器没有伪造选项，并保留下拉必填提示', () => {
    // 现场风险：模板加载失败时不能假装有模板可选，应引导用户就地创建。
    const wrapper = mountStep({ name: '电表', slaveId: 1, template: '' }, [])
    const select = wrapper.findComponent(ElSelect)
    expect(select.props('placeholder')).toBe('选择设备模板（必选）')
    expect(wrapper.findAllComponents(ElOption)).toHaveLength(0)
    expect(wrapper.text()).toContain('没有合适的？新建模板')
  })

  it('点击新建模板只上抛打开事件，不擅自修改设备表单', async () => {
    // 现场风险：打开兜底弹窗不应清空已填设备信息，否则取消后还要重复录入。
    const form: DeviceFormModel = { name: '电表 A', slaveId: 3, template: '' }
    const wrapper = mountStep(form)
    const target = wrapper.findAll('button').find((item) => item.text().includes('新建模板'))!
    await target.trigger('click')
    expect(wrapper.emitted('open-new-template')).toHaveLength(1)
    expect(form).toEqual({ name: '电表 A', slaveId: 3, template: '' })
  })

  it('无设备写权限时可切换已有设备，选择后只上抛复用事件', async () => {
    const form: DeviceFormModel = { source: 'create', name: '', slaveId: 1, template: '' }
    const existing: DeviceConfig = {
      id: 'dev-existing', name: '老电表', bus: 'COM1', protocol: 'modbus_rtu', address: '2', slave_id: 2,
      template: '', address_map: null, interval: 1,
    }
    const wrapper = mount(WizardStepDevice, {
      props: {
        selectedBus,
        templates,
        devices: [existing],
        deviceForm: form,
        canCreateDevice: false,
        canCreateTemplate: false,
      },
    })
    const source = wrapper.findAll('input[type="radio"]').find((input) => input.attributes('value') === 'existing')
    expect(source).toBeTruthy()
    await source!.setValue(true)
    await nextTick()

    expect(form.source).toBe('existing')
    const select = wrapper.findComponent(ElSelect)
    select.vm.$emit('update:modelValue', 'dev-existing')
    await nextTick()
    expect(form.existingId).toBe('dev-existing')
    expect(wrapper.emitted('choose-existing')?.[0]).toEqual([existing])
  })
})
