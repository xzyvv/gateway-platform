import { afterEach, describe, expect, it } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElDialog } from 'element-plus'
import WizardNewTemplateDialog from './WizardNewTemplateDialog.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import DurationSelect from '@/components/industrial/DurationSelect.vue'
import type { NewTemplateForm } from './types'

const wrappers: VueWrapper[] = []

function mountDialog(form: NewTemplateForm = { name: '', protocol: 'modbus_rtu', interval: 5 }) {
  const wrapper = mount(WizardNewTemplateDialog, {
    props: { modelValue: true, form, saving: false },
    attachTo: document.body,
  })
  wrappers.push(wrapper)
  return wrapper
}

function bodyButton(text: string): HTMLButtonElement {
  const target = Array.from(document.body.querySelectorAll('button')).find((item) => item.textContent?.trim() === text)
  expect(target, `弹窗应存在按钮「${text}」`).toBeTruthy()
  return target!
}

async function settle() {
  await flushPromises()
  await nextTick()
}

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  document.body.innerHTML = ''
})

describe('WizardNewTemplateDialog.vue', () => {
  it('打开后展示模板名称、协议、周期及明确的创建并选用动作', async () => {
    // 现场风险：就地建模板是模板库为空时的唯一通路，标题和动作不能含糊。
    mountDialog({ name: '三相电表', protocol: 'modbus_rtu', interval: 15 })
    await settle()
    expect(document.body.textContent).toContain('新建设备模板')
    expect(document.body.textContent).toContain('模板名称')
    expect(document.body.textContent).toContain('采集周期')
    expect((document.body.querySelector('input[placeholder="如：三相电表"]') as HTMLInputElement).value).toBe('三相电表')
    expect(bodyButton('创建并选用').disabled).toBe(false)
  })

  it('名称、协议和周期编辑同步到模板模型', async () => {
    // 现场风险：协议或周期断链会创建出与设备不匹配的模板，后续点位也无法正确展开。
    const form: NewTemplateForm = { name: '', protocol: 'modbus_rtu', interval: 5 }
    const wrapper = mountDialog(form)
    await settle()
    const input = document.body.querySelector('input[placeholder="如：三相电表"]') as HTMLInputElement
    input.value = '  新电表模板  '
    input.dispatchEvent(new Event('input', { bubbles: true }))
    wrapper.findComponent(ProtocolSelector).vm.$emit('update:modelValue', 'dlt645')
    wrapper.findComponent(DurationSelect).vm.$emit('update:modelValue', 30)
    await settle()
    expect(form).toEqual({ name: '  新电表模板  ', protocol: 'dlt645', interval: 30 })
  })

  it('点击创建并选用只发出保存事件，由主向导负责请求与结果确认', async () => {
    // 现场风险：弹窗不能提前关闭或伪报成功，保存失败时主向导必须还能保留输入。
    const wrapper = mountDialog({ name: '新模板', protocol: 'modbus_rtu', interval: 5 })
    await settle()
    bodyButton('创建并选用').click()
    await settle()
    expect(wrapper.emitted('save')).toHaveLength(1)
    expect(wrapper.findComponent(ElDialog).props('modelValue')).toBe(true)
  })

  it('取消回写关闭状态；保存请求中禁止重复点击', async () => {
    // 现场风险：重复提交会产生模板重名冲突，取消则应保留父组件已有设备表单。
    const wrapper = mountDialog()
    await settle()
    bodyButton('取消').click()
    await settle()
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]])

    await wrapper.setProps({ saving: true })
    await settle()
    expect(bodyButton('创建并选用').disabled).toBe(true)
  })
})
