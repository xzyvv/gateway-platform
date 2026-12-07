import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, provide, reactive, ref, nextTick, type Ref } from 'vue'
import type { FormInstance, FormRules } from 'element-plus'
import PointsFormBody from './PointsFormBody.vue'
import ModbusAddressInput from '@/components/industrial/ModbusAddressInput.vue'
import { pointFormContextKey, type PointFormContext } from '../pointFormContext'
import type { PointForm } from '@/composables/devices/usePoints'
import type { DialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { useAuthStore } from '@/stores/auth'

/**
 * 单点表单体（PointsFormBody.vue）的回归护栏。
 *
 * 表单体由 PointList / DevicePointsFollowup 注入上下文后渲染（壳层由 EditSurface 提供），
 * 这套用例守的是最容易悄悄断掉的两条链路：
 * 1. 表单字段的 v-model 写回**注入进来的同一个 reactive 对象**
 *    （表单模型若改成 props 下发，`vue/no-mutating-props` 会直接拦下改字段的写法）；
 * 2. `<el-form ref="pointFormRef">` 的实例能回写进注入的 Ref——
 *    composable 的 submitPoint() 依赖 `pointFormRef.value?.validate()`，断了就提交不了。
 */
function createPointForm(): PointForm {
  return {
    id: '', name: '', bus: 'bus1', protocol: 'modbus', address: '', data_id: null, slave_id: 1, address_num: 0,
    interval: 1, writable: false, unit: '', scale: 1, offset: 0,
    write_min: null, write_max: null,
    ct_ratio: null, pt_ratio: null, function_code: 3, data_type: '', byte_order: '',
    register_count: null, formula: '', deadband: 0, on_change: false,
    alarm_high: undefined, alarm_low: undefined, aggregation_fn: '', aggregation_window: 60,
  }
}

let pointForm: PointForm
let pointFormRef: Ref<FormInstance | undefined>
let showForm: Ref<boolean>
let formMode: Ref<'create' | 'edit'>
let submitting: Ref<boolean>
let currentDeviceName: Ref<string>
let northInterval: Ref<number>
let pointRules: FormRules
let formGuard: DialogDirtyGuard
let guardClose: Mock<() => Promise<void>>
let submitPoint: Mock<() => Promise<{ id: string; device: string; bus: string } | null>>
let resetForm: Mock<() => void>

beforeEach(() => {
  vi.clearAllMocks()
  pointForm = reactive<PointForm>(createPointForm())
  pointFormRef = ref<FormInstance>()
  showForm = ref(true)
  formMode = ref<'create' | 'edit'>('create')
  submitting = ref(false)
  currentDeviceName = ref('dianbiao1')
  northInterval = ref(60)
  pointRules = {}
  guardClose = vi.fn<() => Promise<void>>(async () => {})
  formGuard = {
    beforeClose: vi.fn(),
    close: guardClose,
    confirmClose: vi.fn(async () => true),
    isDirty: () => false,
    markClean: vi.fn(),
  }
  submitPoint = vi.fn<() => Promise<{ id: string; device: string; bus: string } | null>>(
    async () => ({ id: pointForm.id, device: 'dev1', bus: 'bus1' }),
  )
  resetForm = vi.fn<() => void>(() => {})
})

/** 用一个宿主组件提供上下文：与真实页面（PointList.vue）走同一条 provide/inject 链路 */
function mountBody(extra: Partial<PointFormContext> = {}): VueWrapper {
  const Host = defineComponent({
    setup() {
      provide(pointFormContextKey, {
        pointForm, pointRules, pointFormRef, formMode, submitting, showForm,
        currentDeviceName, northInterval,
        protocolLabel: { modbus: 'Modbus', dlt645: 'DLT645' },
        formGuard, submitPoint, resetForm,
        ...extra,
      })
      return () => h(PointsFormBody)
    },
  })
  return mount(Host)
}

/** 按 el-form-item 的 label 找表单项（Element Plus 会生成 label + 控件的关联） */
function itemByLabel(wrapper: VueWrapper, label: string) {
  return wrapper.findAll('.el-form-item').find((item) => {
    const l = item.find('.el-form-item__label')
    return l.exists() && l.text().includes(label)
  })
}

describe('PointsFormBody.vue', () => {
  it('表单渲染，字段回写到注入的同一个表单对象', async () => {
    const wrapper = mountBody()
    await flushPromises()

    const idInput = itemByLabel(wrapper, '点位 ID')!.find('input')
    await idInput.setValue('temp_01')

    // 改的是注入进来的同一个 reactive 对象（不是副本）
    expect(pointForm.id).toBe('temp_01')
  })

  it('el-form 实例回写进注入的 pointFormRef，submitPoint 的校验链路不断', async () => {
    mountBody()
    await flushPromises()

    // 断了这一条，composable 的 submitPoint() 拿不到表单实例，提交会静默失败
    expect(pointFormRef.value).toBeTruthy()
    expect(typeof pointFormRef.value!.validate).toBe('function')
    expect(typeof pointFormRef.value!.clearValidate).toBe('function')
  })

  it('总线与协议标注继承自设备，协议名取注入的标签表', async () => {
    pointForm.protocol = 'modbus'
    const wrapper = mountBody()
    await flushPromises()

    expect(wrapper.text()).toContain('继承自设备「dianbiao1」')
    expect(wrapper.text()).toContain('协议继承自设备，不可单独修改')
    // 协议标签表来自上下文（注入的是 { modbus: 'Modbus' }）
    const protocolInput = itemByLabel(wrapper, '协议')!.find('input')
    expect((protocolInput.element as HTMLInputElement).value).toBe('Modbus')
  })

  it('Modbus 走区段寻址输入，其它协议走普通地址输入', async () => {
    const wrapper = mountBody()
    await flushPromises()
    expect(wrapper.findComponent(ModbusAddressInput).exists(), 'Modbus 应走区段输入').toBe(true)

    pointForm.protocol = 's7comm'
    await nextTick()
    expect(wrapper.findComponent(ModbusAddressInput).exists(), '非 Modbus 不应走区段输入').toBe(false)
  })

  it('变比按单位决定 CT/PT 是否可填', async () => {
    const wrapper = mountBody()
    await flushPromises()

    // 电压单位：只有 PT 生效，CT 置灰
    pointForm.unit = 'V'
    await nextTick()
    expect(itemByLabel(wrapper, 'CT 变比')!.find('input').attributes('disabled')).toBeDefined()
    expect(itemByLabel(wrapper, 'PT 变比')!.find('input').attributes('disabled')).toBeUndefined()

    // 功率因数：两者都不生效
    pointForm.unit = 'PF'
    await nextTick()
    expect(itemByLabel(wrapper, 'CT 变比')!.find('input').attributes('disabled')).toBeDefined()
    expect(itemByLabel(wrapper, 'PT 变比')!.find('input').attributes('disabled')).toBeDefined()
  })

  it('采集周期上界跟随北向上报周期', async () => {
    northInterval.value = 30
    const wrapper = mountBody()
    await flushPromises()

    // 上界 = northInterval - 1；提示语里回显当前上报周期
    expect(wrapper.text()).toContain('当前 30 秒')
    expect(wrapper.text()).toContain('必须小于北向上报周期')
  })
})

/**
 * 「修改设备总线」入口护栏：总线与协议属于设备，点位只能继承。
 *
 * 原来这里只有一个跳设备清单的深链，用户要记住设备名再搜一遍；现在由页面接管就地入口
 * （点位页开设备抽屉、工作台切到本页设备段），表单体不再自己跳页。
 */
describe('PointsFormBody.vue — 修改设备总线入口', () => {
  it('给出就地入口并交给页面接管，不再跳设备清单', async () => {
    const requestDeviceBusEdit = vi.fn()
    const wrapper = mountBody({ formDeviceId: ref('dev1'), requestDeviceBusEdit })
    await flushPromises()

    expect(wrapper.text()).not.toContain('去修改总线')
    const entry = wrapper.findAll('button').find((item) => item.text().trim() === '修改设备总线')
    expect(entry).toBeTruthy()
    await entry!.trigger('click')
    expect(requestDeviceBusEdit).toHaveBeenCalledTimes(1)
  })

  it('页面没有接管就地入口时只保留继承说明，不给按钮', async () => {
    const wrapper = mountBody({ formDeviceId: ref('dev1') })
    await flushPromises()
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '修改设备总线')).toBe(false)
    expect(wrapper.text()).toContain('总线与协议由设备决定')
  })

  it('没有 device.write 时只说明原因，不给入口', async () => {
    const auth = useAuthStore()
    auth.credential = 'api_key'
    auth.scopes = []
    const wrapper = mountBody({ formDeviceId: ref('dev1'), requestDeviceBusEdit: vi.fn() })
    await flushPromises()

    expect(wrapper.findAll('button').some((item) => item.text().trim() === '修改设备总线')).toBe(false)
    expect(wrapper.text()).toContain('当前凭证没有 device.write')
  })
})

/**
 * 协议分支护栏：字段露出与否由协议决定，改错门控会让某类协议「填不了」或「填了被后端清空」。
 */
describe('PointsFormBody.vue — 协议分支', () => {
  it('表计协议（DLT645 / CJT188）露出数据标识 DI，地址栏语义改为设备通信地址', async () => {
    const wrapper = mountBody()
    await flushPromises()

    // Modbus：没有 DI，地址栏就是点位地址
    expect(itemByLabel(wrapper, '数据标识 DI')).toBeUndefined()
    expect(itemByLabel(wrapper, '点位地址')).toBeTruthy()

    pointForm.protocol = 'dlt645'
    await nextTick()
    expect(itemByLabel(wrapper, '数据标识 DI')).toBeTruthy()
    expect(itemByLabel(wrapper, '设备通信地址')).toBeTruthy()
    expect(wrapper.text()).toContain('不是数据标识')

    pointForm.protocol = 'cjt188'
    await nextTick()
    expect(itemByLabel(wrapper, '数据标识 DI')).toBeTruthy()
  })

  it('数值解码门控：modbus / dlt645 露出数据类型与字节序，s7comm / iec104 不露出', async () => {
    const wrapper = mountBody()
    await flushPromises()
    expect(itemByLabel(wrapper, '数据类型')).toBeTruthy()
    expect(itemByLabel(wrapper, '字节序')).toBeTruthy()

    pointForm.protocol = 'dlt645'
    await nextTick()
    expect(itemByLabel(wrapper, '数据类型')).toBeTruthy()

    for (const p of ['s7comm', 'iec104']) {
      pointForm.protocol = p
      await nextTick()
      expect(itemByLabel(wrapper, '数据类型'), `${p} 不应露出数据类型`).toBeUndefined()
      expect(itemByLabel(wrapper, '字节序'), `${p} 不应露出字节序`).toBeUndefined()
    }
  })

  it('寄存器数只有 Modbus 可填（其余协议由类型 / 数据标识决定长度）', async () => {
    const wrapper = mountBody()
    await flushPromises()
    expect(wrapper.find('input[placeholder*="寄存器数"]').exists()).toBe(true)

    pointForm.protocol = 'dlt645'
    await nextTick()
    expect(wrapper.find('input[placeholder*="寄存器数"]').exists()).toBe(false)
  })

  it('Modbus 偏移超过 9998 时区段输入装不下，退回手填地址并露出地址偏移', async () => {
    const wrapper = mountBody()
    await flushPromises()
    expect(wrapper.findComponent(ModbusAddressInput).exists()).toBe(true)
    expect(itemByLabel(wrapper, '地址偏移')).toBeUndefined()

    pointForm.address_num = 10000
    await nextTick()
    expect(wrapper.findComponent(ModbusAddressInput).exists()).toBe(false)
    expect(itemByLabel(wrapper, '地址偏移')).toBeTruthy()
  })

  it('写入范围仅在允许写入时露出，且 null 与 undefined 互转不显示成 0', async () => {
    const wrapper = mountBody()
    await flushPromises()
    expect(itemByLabel(wrapper, '写入范围')).toBeUndefined()

    pointForm.writable = true
    pointForm.write_min = 5
    pointForm.write_max = null
    await nextTick()

    expect(itemByLabel(wrapper, '写入范围')).toBeTruthy()
    const min = wrapper.find('input[placeholder="下限（含）"]').element as HTMLInputElement
    const max = wrapper.find('input[placeholder="上限（含）"]').element as HTMLInputElement
    expect(min.value).toBe('5')
    expect(max.value).toBe('')
  })
})
