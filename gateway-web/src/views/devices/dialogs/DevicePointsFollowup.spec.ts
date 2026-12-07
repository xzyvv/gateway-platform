import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, ref } from 'vue'

const mockOpenCreate = vi.fn()
const mockSubmitPoint = vi.fn()
const mockLoadDevices = vi.fn()
const mockConfirmAction = vi.fn(async () => true)
const mockNextStep = vi.fn()

// vi.mock 工厂被提升到 import 之前：共享状态必须在 hoisted 里用动态 import 取 vue
const state = await vi.hoisted(async () => {
  const { reactive, ref } = await import('vue')
  return {
    devices: ref<{ id: string; name: string; bus: string; protocol: string; address: string; interval: number | null }[]>([]),
    selectedDevice: ref(''),
    allDevices: ref(false),
    showForm: ref(false),
    loadError: ref(''),
    submitting: ref(false),
    pointForm: reactive({ id: '', name: '', bus: '', protocol: 'modbus', address: '' }),
  }
})

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/devices', query: {} }),
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('@/composables/devices/usePoints', () => ({
  usePoints: () => ({
    devices: state.devices,
    loadError: state.loadError,
    selectedDevice: state.selectedDevice,
    allDevices: state.allDevices,
    pointForm: state.pointForm,
    pointFormRef: ref(undefined),
    pointRules: {},
    formMode: ref('create'),
    submitting: state.submitting,
    showForm: state.showForm,
    currentBusVariant: ref(undefined),
    formDeviceName: ref('设备一'),
    currentDeviceName: ref('设备一'),
    northInterval: ref(60),
    protocolLabel: { modbus: 'Modbus' },
    loadDevices: mockLoadDevices,
    openCreate: mockOpenCreate,
    resetForm: vi.fn(),
    submitPoint: mockSubmitPoint,
    readPoint: vi.fn(),
  }),
}))

// 检查器依赖 HubShell 的挂载节点：单测里用等价壳渲染插槽
vi.mock('@/views/layout/SideInspector.vue', () => ({
  default: {
    name: 'SideInspector',
    props: { title: { type: String, required: true }, subtitle: { type: String, default: '' } },
    emits: ['close'],
    template: '<section><h3>{{ title }}</h3><slot /><footer><slot name="footer" /></footer></section>',
  },
}))

// 表单体只验证「上下文注入到位」，字段渲染由点位页自己的 spec 覆盖
vi.mock('@/views/points/dialogs/PointsFormBody.vue', async () => {
  const { pointFormContextKey } = await vi.importActual<typeof import('@/views/points/pointFormContext')>(
    '@/views/points/pointFormContext',
  )
  return {
    default: {
      name: 'PointsFormBody',
      inject: { ctx: pointFormContextKey },
      template: '<div class="point-form-stub">{{ ctx ? "POINT_FORM" : "NO_CTX" }}</div>',
    },
  }
})

vi.mock('@/utils/ui/confirm', () => ({ confirmAction: mockConfirmAction }))
vi.mock('@/utils/ui/nextStepNotification', () => ({ showNextStepNotification: mockNextStep }))

const Followup = (await import('./DevicePointsFollowup.vue')).default

// 共享 state 是模块级单例：不卸载会让上一个用例的实例继续监听 devices，重复触发 openCreate
const mounted: ReturnType<typeof mount>[] = []

function mountFollowup() {
  const wrapper = mount(Followup, { props: { deviceId: 'd1', deviceName: '设备一' } })
  mounted.push(wrapper)
  return wrapper
}

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount()
})

describe('DevicePointsFollowup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.devices.value = []
    state.selectedDevice.value = ''
    state.allDevices.value = false
    state.showForm.value = false
    state.loadError.value = ''
    state.pointForm.name = ''
    mockOpenCreate.mockImplementation(() => { state.showForm.value = true })
    mockSubmitPoint.mockImplementation(async () => {
      state.showForm.value = false
      return { id: 'p1', device: 'd1', bus: 'bus1' }
    })
    mockConfirmAction.mockResolvedValue(true)
  })

  it('目标设备在设备列表到位前就被钉死，避免 usePoints 默认选中第一台', async () => {
    mountFollowup()
    expect(state.selectedDevice.value).toBe('d1')
    expect(state.allDevices.value).toBe(false)
  })

  it('设备列表就绪后打开空白点位表单并注入表单上下文', async () => {
    const wrapper = mountFollowup()
    await flushPromises()
    expect(wrapper.find('.point-form-stub').exists()).toBe(false)

    state.devices.value = [{ id: 'd1', name: '设备一', bus: 'bus1', protocol: 'modbus', address: '1', interval: 5 }]
    await nextTick()
    expect(mockOpenCreate).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.point-form-stub').text()).toBe('POINT_FORM')
  })

  it('设备列表里没有刚保存的设备时报错，不让表单继承空总线', async () => {
    const wrapper = mountFollowup()
    state.devices.value = [{ id: 'other', name: '别的设备', bus: 'bus2', protocol: 'modbus', address: '2', interval: 5 }]
    await nextTick()
    expect(mockOpenCreate).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('设备列表中未找到刚保存的设备')
  })

  it('保存点位后不关检查器，重新打开空白表单继续配置下一个', async () => {
    const wrapper = mountFollowup()
    state.devices.value = [{ id: 'd1', name: '设备一', bus: 'bus1', protocol: 'modbus', address: '1', interval: 5 }]
    await nextTick()
    await flushPromises()

    const save = wrapper.findAll('button').find((b) => b.text().includes('保存并继续'))
    await save!.trigger('click')
    await flushPromises()

    expect(mockSubmitPoint).toHaveBeenCalledTimes(1)
    expect(mockOpenCreate).toHaveBeenCalledTimes(2)
    expect(mockNextStep).toHaveBeenCalled()
  })

  it('点位表单有未保存修改时点「完成」先确认，确认后才通知父组件关闭', async () => {
    const wrapper = mountFollowup()
    state.devices.value = [{ id: 'd1', name: '设备一', bus: 'bus1', protocol: 'modbus', address: '1', interval: 5 }]
    await nextTick()
    await flushPromises()
    state.pointForm.name = '温度'
    await nextTick()

    const done = wrapper.findAll('button').find((b) => b.text() === '完成')
    await done!.trigger('click')
    await flushPromises()
    expect(mockConfirmAction).toHaveBeenCalled()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('用户在确认框里选择继续编辑时不关闭', async () => {
    mockConfirmAction.mockResolvedValue(false)
    const wrapper = mountFollowup()
    state.devices.value = [{ id: 'd1', name: '设备一', bus: 'bus1', protocol: 'modbus', address: '1', interval: 5 }]
    await nextTick()
    await flushPromises()
    state.pointForm.name = '温度'
    await nextTick()

    const done = wrapper.findAll('button').find((b) => b.text() === '完成')
    await done!.trigger('click')
    await flushPromises()
    expect(mockConfirmAction).toHaveBeenCalled()
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('暴露 confirmClose：父组件开设备表单前可先确认点位修改', async () => {
    const wrapper = mountFollowup()
    state.devices.value = [{ id: 'd1', name: '设备一', bus: 'bus1', protocol: 'modbus', address: '1', interval: 5 }]
    await nextTick()
    await flushPromises()
    await expect((wrapper.vm as unknown as { confirmClose: () => Promise<boolean> }).confirmClose()).resolves.toBe(true)
  })
})
