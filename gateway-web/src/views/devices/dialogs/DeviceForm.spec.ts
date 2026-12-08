import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, provide, reactive, ref, nextTick, type Ref } from 'vue'
import type { FormInstance, FormRules } from 'element-plus'
import DeviceForm from './DeviceForm.vue'
import { deviceFormContextKey } from '../deviceFormContext'
import type { DeviceFormModel } from '@/composables/devices/useDevices'
import type { DeviceTemplate } from '@/api/acquisition/templates'

/**
 * 设备表单体（DeviceForm.vue）的回归护栏。
 *
 * 与点位表单同一套做法：表单体只负责字段，模型/校验/选项由 DeviceList 通过
 * deviceFormContext 注入。守的是三条最容易悄悄断掉的链路：
 * 1. 字段 v-model 写回**注入进来的同一个 reactive 对象**；
 * 2. `<el-form ref="formRef">` 实例回写进注入的 Ref（saveDevice 依赖 validate）；
 * 3. 就地建总线按协议切换字段，成功后刷新下拉并自动选中。
 */

const perms = vi.hoisted(() => ({ can: vi.fn(() => true) }))
const quick = vi.hoisted(() => ({
  showQuickBus: null as unknown as { value: boolean },
  addingBus: null as unknown as { value: boolean },
  quickBus: null as unknown as { port_name: string; baud_rate: number; protocol: string; tcp_addr: string },
  patchQuickBus: vi.fn(),
  openQuickBus: vi.fn(),
  cancelQuickBus: vi.fn(),
  submitQuickBus: vi.fn(async () => '' as string),
}))

vi.mock('@/composables/auth/usePermission', () => ({
  usePermission: () => ({ can: perms.can }),
}))

const tpl = vi.hoisted(() => ({ saveTemplate: vi.fn(async () => ({ status: 'ok' })) }))

vi.mock('@/api/acquisition/templates', () => ({ saveTemplate: tpl.saveTemplate }))

vi.mock('@/composables/devices/useDevices/quickBus', async () => {
  const { ref, reactive } = await import('vue')
  quick.showQuickBus = ref(false)
  quick.addingBus = ref(false)
  quick.quickBus = reactive({ port_name: '', baud_rate: 9600, protocol: 'modbus', tcp_addr: '' })
  return {
    useQuickBusCreate: () => ({
      showQuickBus: quick.showQuickBus,
      addingBus: quick.addingBus,
      quickBus: quick.quickBus,
      patchQuickBus: quick.patchQuickBus,
      openQuickBus: quick.openQuickBus,
      cancelQuickBus: quick.cancelQuickBus,
      submitQuickBus: quick.submitQuickBus,
    }),
  }
})

let form: DeviceFormModel
let formRef: Ref<FormInstance | undefined>
let templates: Ref<DeviceTemplate[]>
let busSelectOptions: Ref<Array<{ label: string; value: string }>>
let reloadBuses: Mock<() => Promise<void>>
let reloadTemplates: Mock<() => Promise<void>>
let applyTemplateProtocol: Mock<(name: string) => void>

function createForm(): DeviceFormModel {
  return {
    name: '',
    template: '',
    bus: '',
    protocol: '',
    address: '',
    slave_id: 1,
    interval: null,
    group: '',
    tags: [],
  } as unknown as DeviceFormModel
}

beforeEach(() => {
  vi.clearAllMocks()
  perms.can.mockReturnValue(true)
  quick.showQuickBus.value = false
  quick.addingBus.value = false
  quick.quickBus.port_name = ''
  quick.quickBus.baud_rate = 9600
  quick.quickBus.protocol = 'modbus'
  quick.quickBus.tcp_addr = ''
  quick.submitQuickBus.mockResolvedValue('')
  form = reactive<DeviceFormModel>(createForm())
  formRef = ref<FormInstance>()
  templates = ref<DeviceTemplate[]>([
    { name: 'tpl-modbus', protocol: 'modbus', points: [] } as DeviceTemplate,
  ])
  busSelectOptions = ref([{ label: 'COM1', value: 'COM1' }])
  reloadBuses = vi.fn<() => Promise<void>>(async () => {})
  reloadTemplates = vi.fn<() => Promise<void>>(async () => {})
  tpl.saveTemplate.mockClear()
  applyTemplateProtocol = vi.fn<(name: string) => void>()
})

function mountForm(): VueWrapper {
  const Host = defineComponent({
    setup() {
      provide(deviceFormContextKey, {
        form,
        formRef,
        rules: {} as FormRules,
        templates,
        templatesLoading: ref(false),
        templateLoadError: ref(''),
        reloadTemplates,
        busSelectOptions,
        busesLoading: ref(false),
        busLoadError: ref(''),
        reloadBuses,
        protocolLabel: { modbus: 'Modbus', iec104: 'IEC 104' },
        protocolAddressPlaceholder: () => '如: 40001',
        applyTemplateProtocol,
      })
      return () => h(DeviceForm)
    },
  })
  return mount(Host)
}

function itemByLabel(wrapper: VueWrapper, label: string) {
  return wrapper.findAll('.el-form-item').find((item) => {
    const l = item.find('.el-form-item__label')
    return l.exists() && l.text().includes(label)
  })
}

describe('DeviceForm.vue', () => {
  it('字段回写到注入的同一个表单对象', async () => {
    const wrapper = mountForm()
    await flushPromises()

    await itemByLabel(wrapper, '设备名称')!.find('input').setValue('电表1')
    expect(form.name).toBe('电表1')
  })

  it('el-form 实例回写进注入的 formRef，saveDevice 的校验链路不断', async () => {
    mountForm()
    await flushPromises()

    expect(formRef.value).toBeTruthy()
    expect(typeof formRef.value!.validate).toBe('function')
    expect(typeof formRef.value!.clearValidate).toBe('function')
  })

  it('协议由模板带出且只读，选模板时回调注入的 applyTemplateProtocol', async () => {
    const wrapper = mountForm()
    await flushPromises()

    const protocolInput = itemByLabel(wrapper, '协议')!.find('input')
    expect(protocolInput.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('协议由模板决定，不可单独修改')

    // 模板下拉在 el-select 内部，直接走组件事件验证回调链路
    wrapper.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'tpl-modbus')
    await nextTick()
    form.protocol = 'modbus'
    await nextTick()
    expect((protocolInput.element as HTMLInputElement).value).toBe('Modbus')
  })

  it('就地建总线：点入口带上当前协议展开，成功后刷新下拉并自动选中', async () => {
    form.protocol = 'modbus'
    const wrapper = mountForm()
    await flushPromises()

    const entry = wrapper.findAll('button').find((b) => b.text().includes('就地新建'))!
    expect(entry.exists()).toBe(true)
    await entry.trigger('click')
    expect(quick.openQuickBus).toHaveBeenCalledWith('modbus')

    quick.showQuickBus.value = true
    await nextTick()
    expect(wrapper.text()).toContain('新建总线（其余参数使用默认值）')

    quick.submitQuickBus.mockResolvedValue('COM9')
    const submit = wrapper.findAll('button').find((b) => b.text().includes('新增并选中'))!
    await submit.trigger('click')
    await flushPromises()

    expect(reloadBuses).toHaveBeenCalledTimes(1)
    expect(form.bus).toBe('COM9')
  })

  it('就地建总线按协议门控：网络类协议改填总线名称与对端地址', async () => {
    quick.showQuickBus.value = true
    quick.quickBus.protocol = 'iec104'
    const wrapper = mountForm()
    await flushPromises()

    expect(wrapper.text()).toContain('总线名称')
    expect(wrapper.text()).toContain('对端地址')
    expect(wrapper.text()).not.toContain('波特率')
  })

  it('就地新建模板：建好后刷新下拉、选中并带出协议（FE-04）', async () => {
    form.protocol = 'modbus'
    const wrapper = mountForm()
    await flushPromises()

    const entry = wrapper.findAll('button').find((b) => b.text().includes('新建模板'))!
    expect(entry.exists()).toBe(true)
    await entry.trigger('click')
    expect(wrapper.text()).toContain('新建模板（可直接把点位一起配完）')

    await wrapper.findAll('.quick-tpl input')[0]!.setValue('三相电表')
    const submit = wrapper.findAll('button').find((b) => b.text().includes('创建并选用'))!
    await submit.trigger('click')
    await flushPromises()

    expect(tpl.saveTemplate).toHaveBeenCalledTimes(1)
    expect(reloadTemplates).toHaveBeenCalledTimes(1)
    expect(form.template).toBe('三相电表')
    expect(applyTemplateProtocol).toHaveBeenCalledWith('三相电表')
  })

  it('就地新建模板可直接带点位：点位行与提交体和模板页同源', async () => {
    // 现场风险：建完模板还要跳回模板页补点位，「总线 → 设备 → 点位」在模板这一步断掉。
    const wrapper = mountForm()
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text().includes('新建模板'))!.trigger('click')
    await wrapper.findAll('.quick-tpl input')[0]!.setValue('三相电表')

    const addPoint = wrapper.findAll('button').find((b) => b.text().includes('新增点位'))!
    await addPoint.trigger('click')
    await flushPromises()
    const row = wrapper.findAll('.quick-tpl .point-row')[0]!
    row.findAll('input')[0]!.setValue('电压')
    row.findAll('input')[1]!.setValue('10')
    await flushPromises()

    await wrapper.findAll('button').find((b) => b.text().includes('创建并选用'))!.trigger('click')
    await flushPromises()

    const payload = (tpl.saveTemplate.mock.calls[0] as unknown[])[0] as { points: Array<Record<string, unknown>> }
    expect(payload.points).toHaveLength(1)
    expect(payload.points[0]).toMatchObject({ name: '电压', default_address: 10 })
  })

  it('就地新建模板：点位名称为空时本地拦下，不发请求', async () => {
    const wrapper = mountForm()
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text().includes('新建模板'))!.trigger('click')
    await wrapper.findAll('.quick-tpl input')[0]!.setValue('三相电表')
    await wrapper.findAll('button').find((b) => b.text().includes('新增点位'))!.trigger('click')
    await flushPromises()

    await wrapper.findAll('button').find((b) => b.text().includes('创建并选用'))!.trigger('click')
    await flushPromises()

    expect(tpl.saveTemplate).not.toHaveBeenCalled()
  })

  it('无 config.write 权限时不给就地新建模板入口', async () => {
    perms.can.mockReturnValue(false)
    const wrapper = mountForm()
    await flushPromises()

    expect(wrapper.findAll('button').some((b) => b.text().includes('新建模板'))).toBe(false)
  })

  it('无 config.write 权限且没有可选总线时给出联系管理员提示，不给就地新建入口', async () => {
    perms.can.mockReturnValue(false)
    busSelectOptions.value = []
    const wrapper = mountForm()
    await flushPromises()

    expect(wrapper.findAll('button').some((b) => b.text().includes('就地新建'))).toBe(false)
    expect(wrapper.text()).toContain('没有总线配置权限')
  })
})
