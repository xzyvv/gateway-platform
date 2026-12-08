import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick, reactive, ref } from 'vue'
import { ElButton } from 'element-plus'
import { routerKey } from 'vue-router'
import WizardStepPoints from './WizardStepPoints.vue'
import PointBatchEditDrawer from '@/views/points/batchEdit/PointBatchEditDrawer.vue'
import PointsFormBody from '@/views/points/dialogs/PointsFormBody.vue'
import DataTable from '@/components/DataTable.vue'
import { pointFormContextKey } from '@/views/points/pointFormContext'
import { listProtocolCapabilities } from '@/api/acquisition/protocols'
import { resetProtocolCapsCache } from '@/composables/acquisition/useProtocolCaps'
import type { BusConfig, PointConfig } from '@/api/types'
import type { PointForm } from '@/composables/devices/usePoints'

// 协议能力是模块级单例：只拦接口，具体门控口径仍走真实 useProtocolCaps
vi.mock('@/api/acquisition/protocols', () => ({ listProtocolCapabilities: vi.fn() }))
// 扫描面板在本文件只验证「入口显隐 + 事件接线」：面板自身的行为见 WizardScanPanel.spec.ts，
// 用桩替换可避免这里真的发起扫描/配置请求
vi.mock('./WizardScanPanel.vue', () => ({
  default: {
    name: 'WizardScanPanel',
    props: ['device', 'points', 'scanSupported'],
    emits: ['close', 'created'],
    template: `<div class="scan-panel-stub">
      <button class="stub-close" @click="$emit('close')">stub-close</button>
      <button class="stub-created" @click="$emit('created', [{ id: 'dev1_0' }])">stub-created</button>
    </div>`,
  },
}))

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
  submitting: boolean
  canAddPoint: boolean
  deviceId?: string
  formMode?: 'create' | 'edit'
}
/** 表单上下文：与向导主组件 provide 的字段一致（表单体只依赖这些） */
function provideContext() {
  const pointForm = reactive<PointForm>({
    id: '',
    name: '',
    bus: 'COM1',
    protocol: 'modbus',
    address: '',
    data_id: null,
    slave_id: 1,
    address_num: 0,
    interval: 1,
    writable: false,
    write_min: null,
    write_max: null,
    unit: '',
    scale: 1,
    offset: 0,
    ct_ratio: null,
    pt_ratio: null,
    function_code: 3,
    data_type: '',
    byte_order: '',
    register_count: null,
    formula: '',
    deadband: 0,
    on_change: false,
    alarm_high: undefined,
    alarm_low: undefined,
    aggregation_fn: '',
    aggregation_window: 60,
  })
  return {
    pointForm,
    pointRules: {},
    pointFormRef: ref(),
    formMode: ref<'create' | 'edit'>('create'),
    submitting: ref(false),
    showForm: ref(true),
    currentDeviceName: ref('电表 A'),
    formDeviceName: ref('电表 A'),
    formDeviceId: ref('dev1'),
    currentBusVariant: ref<string | null | undefined>(undefined),
    northInterval: ref(60),
    protocolLabel: {} as Record<string, string>,
    formGuard: {
      beforeClose: (done: () => void) => done(),
      close: async () => {},
      confirmClose: async () => true,
      isDirty: () => false,
      markClean: () => {},
    },
    submitPoint: async () => null,
    resetForm: () => {},
  }
}

function mountStep(overrides: Partial<PointProps> = {}) {
  return mount(WizardStepPoints, {
    props: {
      deviceName: '电表 A',
      selectedBus: modbus,
      deviceAddress: '3',
      points: [savedPoint],
      loadingPoints: false,
      submitting: false,
      canAddPoint: true,
      deviceId: 'dev1',
      ...overrides,
    },
    global: {
      provide: {
        [pointFormContextKey as symbol]: provideContext(),
        // 表单体内部仍可能用到 router：这里只提供 push 桩
        [routerKey as symbol]: { push: () => {} },
      },
    },
  })
}

function createButton(wrapper: VueWrapper) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === '创建点位')
  expect(target, '应存在创建点位按钮').toBeTruthy()
  return target!
}

async function settle() {
  await flushPromises()
  await nextTick()
}

/** 协议能力元数据：默认声明支持寄存器扫描 */
function mockCaps(supportsRegisterScan: boolean) {
  vi.mocked(listProtocolCapabilities).mockResolvedValue([
    {
      name: 'modbus_rtu',
      capabilities: {
        supports_write: true,
        supports_batch_read: true,
        supports_scan_slaves: true,
        supports_diag: true,
        supports_frame_extract: true,
        supports_register_scan: supportsRegisterScan,
        supports_auto_detect: false,
        supports_write_multi: false,
      },
    },
  ] as never)
}

beforeEach(() => {
  // 协议能力是模块级单例：不清掉上一条用例的快照，本用例的 mock 不会被重新请求
  resetProtocolCapsCache()
  vi.clearAllMocks()
  mockCaps(true)
})

describe('WizardStepPoints.vue', () => {
  it('加载中只显示明确进度，不用旧表格或空表单误导操作', () => {
    // 现场风险：加载期间继续提交可能基于旧设备状态建点，必须隐藏录入区。
    const wrapper = mountStep({ loadingPoints: true })
    expect(wrapper.text()).toContain('正在加载该设备的点位…')
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
    expect(wrapper.findComponent(PointsFormBody).exists()).toBe(false)
    expect(wrapper.findAll('button').filter((item) => item.text().includes('创建点位'))).toHaveLength(0)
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

  it('空点位时提示至少建一个点位，并保留统一表单体与创建按钮', () => {
    // 现场风险：新设备往往没有配置点位，空列表不能把唯一补录入口一起隐藏。
    const wrapper = mountStep({ points: [] })
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
    expect(wrapper.text()).toContain('该设备还没有配置点位')
    expect(wrapper.findComponent(PointsFormBody).exists()).toBe(true)
    expect(createButton(wrapper).attributes('disabled')).toBeUndefined()
  })

  it('单点录入复用点位页表单体，点击创建上抛事件并防重复提交', async () => {
    // 现场风险：向导自带第二套表单会让字段与校验分叉，必须确认这里渲染的是同一个表单体。
    const wrapper = mountStep({ points: [] })
    expect(wrapper.findComponent(PointsFormBody).exists()).toBe(true)
    expect(wrapper.find('input[placeholder="如: temp_01"]').exists()).toBe(true)

    await createButton(wrapper).trigger('click')
    expect(wrapper.emitted('add-point')).toHaveLength(1)
    await wrapper.setProps({ submitting: true })
    const componentButton = wrapper.findAllComponents(ElButton).find((item) => item.text().includes('创建点位'))!
    expect(componentButton.props('loading')).toBe(true)
    expect(createButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('没有点位写权限时只展示已有点位，不渲染录入表单', () => {
    const wrapper = mountStep({ canAddPoint: false })
    expect(wrapper.text()).toContain('当前凭证没有点位写权限')
    expect(wrapper.findComponent(PointsFormBody).exists()).toBe(false)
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

  it('已有点位行内提供读一次 / 编辑 / 删除，只上抛事件不在本组件发请求', async () => {
    // 现场风险：工作台里改一个点位要跳到点位管理再搜回来；行内动作必须复用点位页那套实现。
    const wrapper = mountStep()
    await settle()
    for (const [text, event] of [['读一次', 'read-point'], ['编辑', 'edit-point'], ['删除', 'remove-point']] as const) {
      const target = wrapper.findAll('.row-actions button').find((item) => item.text().trim() === text)
      expect(target, `应存在行内动作「${text}」`).toBeTruthy()
      await target!.trigger('click')
      expect(wrapper.emitted(event)).toHaveLength(1)
      expect(wrapper.emitted(event)![0]![0]).toEqual(savedPoint)
    }
  })

  it('没有点位写权限时行内只留「读一次」', async () => {
    const wrapper = mountStep({ canAddPoint: false })
    await settle()
    const labels = wrapper.findAll('.row-actions button').map((item) => item.text().trim())
    expect(labels).toEqual(['读一次'])
  })

  it('编辑态把提交按钮换成「保存修改」并给出取消入口，批量入口让位', async () => {
    // 现场风险：编辑行时仍显示「创建点位」会让用户以为在新建，重复提交出第二个点位。
    const wrapper = mountStep({ formMode: 'edit' })
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '创建点位')).toBe(false)
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '批量粘贴 / 表格录入')).toBe(false)

    const save = wrapper.findAll('button').find((item) => item.text().trim() === '保存修改')
    expect(save).toBeTruthy()
    await save!.trigger('click')
    expect(wrapper.emitted('add-point')).toHaveLength(1)

    const cancel = wrapper.findAll('button').find((item) => item.text().trim() === '取消编辑')
    expect(cancel).toBeTruthy()
    await cancel!.trigger('click')
    expect(wrapper.emitted('cancel-edit')).toHaveLength(1)
  })

  it('协议支持寄存器扫描时露出扫描入口，点击后打开面板并把当前设备与已有点位交给它', async () => {
    // 现场风险：找寄存器地址是建站最耗时的一步，入口藏起来等于把人赶回「采集调试」页。
    const wrapper = mountStep()
    await settle()
    const entry = wrapper.findAll('button').find((item) => item.text().trim() === '扫描地址并批量建点位')
    expect(entry, '应存在扫描入口').toBeTruthy()
    expect(wrapper.find('.scan-panel-stub').exists()).toBe(false)

    await entry!.trigger('click')
    await nextTick()
    const panel = wrapper.findComponent({ name: 'WizardScanPanel' })
    expect(panel.exists()).toBe(true)
    expect(panel.props('device')).toMatchObject({ id: 'dev1', protocol: 'modbus_rtu' })
    expect(panel.props('points')).toEqual([savedPoint])
    expect(panel.props('scanSupported')).toBe(true)
  })

  it('协议不支持寄存器扫描时不露出入口，只说明原因', async () => {
    // 现场风险：给所有协议硬开入口，用户点下去必然失败，只会怀疑设备坏了。
    mockCaps(false)
    const wrapper = mountStep()
    await settle()
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '扫描地址并批量建点位')).toBe(false)
    expect(wrapper.text()).toContain('不支持寄存器扫描')
    expect(wrapper.find('.scan-panel-stub').exists()).toBe(false)
  })

  it('能力元数据加载失败时按不支持处理，不露出入口', async () => {
    vi.mocked(listProtocolCapabilities).mockRejectedValue(new Error('network down'))
    const wrapper = mountStep()
    await settle()
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '扫描地址并批量建点位')).toBe(false)
    expect(wrapper.text()).toContain('协议能力元数据加载失败')
  })

  it('没有点位写权限时不露出扫描入口', async () => {
    // 现场风险：批量建点位是写操作，无权限还给入口只会吃 403。
    const wrapper = mountStep({ canAddPoint: false })
    await settle()
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '扫描地址并批量建点位')).toBe(false)
  })

  it('面板收起与批量建点位结果都上抛给主组件，由主组件回填点位列表', async () => {
    const wrapper = mountStep()
    await settle()
    const entry = wrapper.findAll('button').find((item) => item.text().trim() === '扫描地址并批量建点位')!
    await entry.trigger('click')
    await nextTick()

    await wrapper.find('.stub-created').trigger('click')
    expect(wrapper.emitted('scan-created')).toHaveLength(1)
    expect(wrapper.emitted('scan-created')![0]![0]).toEqual([{ id: 'dev1_0' }])

    await wrapper.find('.stub-close').trigger('click')
    await nextTick()
    expect(wrapper.find('.scan-panel-stub').exists()).toBe(false)
  })
})
