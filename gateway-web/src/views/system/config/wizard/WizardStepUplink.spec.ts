import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElInputNumber, ElOption, ElSelect, ElSwitch } from 'element-plus'
import WizardStepUplink from './WizardStepUplink.vue'
import type { UplinkFormModel } from './types'

function mountStep(form: UplinkFormModel) {
  return mount(WizardStepUplink, { props: { uplinkForm: form, canSave: true } })
}

describe('WizardStepUplink.vue', () => {
  it('展示 MQTT 主通道必要字段、固定 QoS1 与其它北向配置边界', () => {
    // 现场风险：向导只写 MQTT，若暗示同时配置 HTTP/OPC UA 会造成漏配上报。
    const wrapper = mountStep({ enabled: true, broker: 'mqtt://broker:1883', topic: 'gw/data', publishInterval: 10, qos: 1 })
    expect(wrapper.find('input[placeholder="mqtt://127.0.0.1:1883"]').exists()).toBe(true)
    expect(wrapper.find('input[placeholder="如：gateway/data"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('格式 mqtt://主机:端口')
    expect(wrapper.text()).toContain('HTTP / OPC UA 上行需在「配置管理 › 运行参数」')
    const options = wrapper.findAllComponents(ElOption)
    expect(options).toHaveLength(1)
    expect(options[0]!.props('value')).toBe(1)
    expect(options[0]!.props('label')).toContain('至少一次（固定）')
  })

  it('开关、Broker、主题与周期修改都同步到上行模型', async () => {
    // 现场风险：表单和模型不同步会把旧 Broker/主题写进网关，数据被发到错误目的地。
    const form: UplinkFormModel = { enabled: false, broker: '', topic: '', publishInterval: 5, qos: 1 }
    const wrapper = mountStep(form)
    wrapper.findComponent(ElSwitch).vm.$emit('update:modelValue', true)
    await wrapper.get('input[placeholder="mqtt://127.0.0.1:1883"]').setValue('mqtts://iot.example:8883')
    await wrapper.get('input[placeholder="如：gateway/data"]').setValue('factory/gateway-1')
    wrapper.findComponent(ElInputNumber).vm.$emit('update:modelValue', 30)
    await nextTick()

    expect(form).toEqual({
      enabled: true,
      broker: 'mqtts://iot.example:8883',
      topic: 'factory/gateway-1',
      publishInterval: 30,
      qos: 1,
    })
  })

  it('周期限制在 1~3600 秒，QoS 选择器始终绑定模型的 QoS1', async () => {
    // 现场风险：周期越界或 QoS 被改成不支持等级会被后端拒绝，阻断首次部署。
    const form: UplinkFormModel = { enabled: true, broker: 'mqtt://b', topic: 'gw/up', publishInterval: 5, qos: 1 }
    const wrapper = mountStep(form)
    const interval = wrapper.findComponent(ElInputNumber)
    expect(interval.props('min')).toBe(1)
    expect(interval.props('max')).toBe(3600)
    expect(wrapper.findComponent(ElSelect).props('modelValue')).toBe(1)
    wrapper.findComponent(ElSelect).vm.$emit('update:modelValue', 1)
    await nextTick()
    expect(form.qos).toBe(1)
  })
})
