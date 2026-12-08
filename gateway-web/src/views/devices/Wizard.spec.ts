import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElInputNumber, ElSelect } from 'element-plus'
import Wizard from './Wizard.vue'
import WizardStepBus from './wizard/WizardStepBus.vue'
import WizardScanPanel from '@/components/wizard/WizardScanPanel.vue'
import DeviceForm from '@/views/devices/dialogs/DeviceForm.vue'
import PortSelect from '@/components/industrial/PortSelect.vue'
import BaudrateSelect from '@/components/industrial/BaudrateSelect.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import DurationSelect from '@/components/industrial/DurationSelect.vue'
import ModbusAddressInput from '@/components/industrial/ModbusAddressInput.vue'
import PointWorkspace from '@/views/points/PointWorkspace.vue'
import type { PointConfig } from '@/api/types'
import { useSharedDebugTarget } from '@/composables/acquisition/useDebugTargets'
import { useSharedPointTarget } from '@/composables/acquisition/useObjectSession'
import { resetProtocolCapsCache } from '@/composables/acquisition/useProtocolCaps'
import { __resetAllDirtyState, isScopeDirty } from '@/utils/storage/dirtyGuard'

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  postConfig: vi.fn(),
  validateConfigDraft: vi.fn(),
  createDevice: vi.fn(),
  updateDevice: vi.fn(),
  deleteDevice: vi.fn(),
  listDevices: vi.fn(),
  listTemplates: vi.fn(),
  saveTemplate: vi.fn(),
  listPoints: vi.fn(),
  createPoint: vi.fn(),
  updatePoint: vi.fn(),
  deletePoint: vi.fn(),
  restorePoint: vi.fn(),
  exportPoints: vi.fn(),
  getPointAddressIndex: vi.fn(),
  getTemplateExpandedCount: vi.fn(),
  batchEditPoints: vi.fn(),
  readPointNow: vi.fn(),
  fetchPointQualities: vi.fn(),
  listProtocolCapabilities: vi.fn(),
  push: vi.fn(),
  showToast: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))

// 工作台保留真实 composable 与子组件，只在 API 边界截断，确保测试覆盖真实请求组装。
// exportConfig 是 GET /api/config 的导出语义封装（内嵌的 useConfigActions 用它做初始加载），
// 与 getConfig 同一数据源，因此共用同一个 mock。
vi.mock('@/api/uplink/config', () => ({
  getConfig: (...args: unknown[]) => mocks.getConfig(...args),
  exportConfig: (...args: unknown[]) => mocks.getConfig(...args),
  postConfig: (...args: unknown[]) => mocks.postConfig(...args),
  validateConfigDraft: (...args: unknown[]) => mocks.validateConfigDraft(...args),
  reloadConfig: vi.fn(async () => ({ status: 'ok' })),
}))
// 设备段复用设备清单的 useDevices：它比旧向导实现多用到更新 / 删除接口
vi.mock('@/api/acquisition/devices', () => ({
  createDevice: (...args: unknown[]) => mocks.createDevice(...args),
  updateDevice: (...args: unknown[]) => mocks.updateDevice(...args),
  deleteDevice: (...args: unknown[]) => mocks.deleteDevice(...args),
  listDevices: (...args: unknown[]) => mocks.listDevices(...args),
}))
vi.mock('@/api/acquisition/templates', () => ({
  listTemplates: (...args: unknown[]) => mocks.listTemplates(...args),
  saveTemplate: (...args: unknown[]) => mocks.saveTemplate(...args),
}))
// 点位段复用点位页的 usePoints：它比旧向导实现多用到一批点位接口
vi.mock('@/api/acquisition/points', () => ({
  listPoints: (...args: unknown[]) => mocks.listPoints(...args),
  createPoint: (...args: unknown[]) => mocks.createPoint(...args),
  updatePoint: (...args: unknown[]) => mocks.updatePoint(...args),
  deletePoint: (...args: unknown[]) => mocks.deletePoint(...args),
  restorePoint: (...args: unknown[]) => mocks.restorePoint(...args),
  exportPoints: (...args: unknown[]) => mocks.exportPoints(...args),
  getPointAddressIndex: (...args: unknown[]) => mocks.getPointAddressIndex(...args),
  getTemplateExpandedCount: (...args: unknown[]) => mocks.getTemplateExpandedCount(...args),
  batchEditPoints: (...args: unknown[]) => mocks.batchEditPoints(...args),
  readPointNow: (...args: unknown[]) => mocks.readPointNow(...args),
}))
// 运行时点位快照与工作台无关：不拦截会真的发起 HTTP 请求
vi.mock('@/composables/data/usePointQuality', () => ({
  fetchPointQualities: (...args: unknown[]) => mocks.fetchPointQualities(...args),
}))
// 协议能力元数据：决定点位工作区是否露出寄存器扫描入口
vi.mock('@/api/acquisition/protocols', () => ({
  listProtocolCapabilities: (...args: unknown[]) => mocks.listProtocolCapabilities(...args),
}))
// 扫描面板在本文件只验证「工作区接了它的结果」：面板自身行为见 WizardScanPanel.spec.ts，
// 用桩替换可避免这里真的拉扫描历史与轮询任务
vi.mock('@/components/wizard/WizardScanPanel.vue', () => ({
  default: {
    name: 'WizardScanPanel',
    props: ['device', 'points', 'scanSupported'],
    emits: ['close', 'created'],
    template: '<div class="scan-panel-stub" />',
  },
}))
// 上行测试抽屉的内容自成一页（见 UplinkTester.spec.ts）：这里只验证工作台把它作为页内抽屉打开，
// 用桩替换可避免抽屉打开时真的拉上行模板与测试历史。
// __esModule：工作台用 defineAsyncComponent 按需加载，Vue 靠它从模块里取 default，
// 否则会把整个模块命名空间当成组件。
vi.mock('@/views/uplink/UplinkTester.vue', () => ({
  __esModule: true,
  default: {
    name: 'UplinkTester',
    props: ['embedded'],
    template: '<div class="uplink-tester-stub" />',
  },
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
// 删除确认走 ElMessageBox：单测里直接放行，聚焦「删的是哪一行」
vi.mock('@/utils/ui/confirm', () => ({
  confirmAction: async () => true,
  confirmDelete: async () => true,
}))

// 路由：脏守卫按 route.path 注册 scope；预填用例会改写 query
const routeState = vi.hoisted(() => ({
  route: { path: '/devices', query: { tab: 'quick-setup' } as Record<string, unknown> },
}))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
  useRoute: () => routeState.route,
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: {
      warning: mocks.warning,
      success: mocks.success,
      error: mocks.error,
      info: mocks.info,
    },
  }
})

const existingBus = {
  port_name: 'COM1',
  protocol: 'modbus',
  baud_rate: 9600,
  parity: 'none',
  data_bits: 8,
  stop_bits: 1,
}

const savedPoint = {
  id: '电表_A_40001',
  name: '电压',
  device_id: '电表_A',
  bus: 'COM1',
  protocol: 'modbus',
  address: '40001',
  address_num: 0,
  function_code: 4,
  slave_id: 3,
  data_type: 'f32',
  interval: 5,
} as PointConfig

let pointsState: PointConfig[] = []
const wrappers: VueWrapper[] = []

function gatewayConfig() {
  return {
    buses: [structuredClone(existingBus)],
    mqtt: {
      enabled: true,
      broker: 'mqtt://old-broker:1883',
      topic: 'old/topic',
      publish_interval: 10,
      qos: 1,
      client_id: 'keep-client',
    },
    queue: { enabled: true, capacity: 100 },
  }
}

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

function mountWizard() {
  const wrapper = mount(Wizard, { attachTo: document.body })
  wrappers.push(wrapper)
  return wrapper
}

function button(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === text)
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target!
}

/** 按 el-form-item 的标签定位表单项（设备表单与点位表单同一套做法） */
function itemByLabel(wrapper: VueWrapper, label: string) {
  const item = wrapper.findAll('.el-form-item').find((row) => {
    const el = row.find('.el-form-item__label')
    return el.exists() && el.text().includes(label)
  })
  expect(item, `应存在表单项「${label}」`).toBeTruthy()
  return item!
}

async function click(wrapper: VueWrapper, text: string) {
  await button(wrapper, text).trigger('click')
  await settle()
}

/** 点位表行内动作按钮（读一次 / 编辑 / 删除） */
async function clickRowAction(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('.row-actions button').find((item) => item.text().trim() === text)
  expect(target, `应存在行内动作「${text}」`).toBeTruthy()
  await target!.trigger('click')
  await settle()
}

/** 设备段填表单：与「设备清单」同一个表单体（名称 / 模板 / 设备地址 / 从站地址） */
async function fillDevice(wrapper: VueWrapper) {
  const form = wrapper.findComponent(DeviceForm)
  await form.get('input[placeholder="请输入设备名称"]').setValue('  电表 A  ')
  form.findComponent(ElSelect).vm.$emit('update:modelValue', '三相电表')
  await settle()
  await itemByLabel(form, '设备地址').find('input').setValue('3')
  form.findAllComponents(ElInputNumber)[0]!.vm.$emit('update:modelValue', 3)
  await settle()
}

async function createDeviceInWorkbench() {
  const wrapper = mountWizard()
  await settle()
  await fillDevice(wrapper)
  await click(wrapper, '创建设备')
  return wrapper
}

/** 点位段填单点表单：表单体由点位工作区提供，Modbus 地址走区段输入器 */
async function fillPointForm(wrapper: VueWrapper, id: string, name: string, address = '40001') {
  const step = wrapper.findComponent(PointWorkspace)
  await step.get('input[placeholder="如: temp_01"]').setValue(id)
  await step.get('input[placeholder="如: 温度传感器"]').setValue(name)
  step.findComponent(ModbusAddressInput).vm.$emit('update:modelValue', address)
  await settle()
}

beforeEach(() => {
  vi.clearAllMocks()
  // 脏标记是模块级注册表：不重置会让上一条用例的未保存状态泄漏到下一条
  __resetAllDirtyState()
  // 协议能力同样是模块级缓存：不清掉上一条的快照，本条的 mock 不会被重新请求
  resetProtocolCapsCache()
  mocks.listProtocolCapabilities.mockResolvedValue([
    { name: 'modbus', capabilities: { supports_register_scan: true } },
  ] as never)
  // 对象会话是模块级单例：同样要重置，避免上一条用例选中的目标影响下一条
  const { selectedBus, selectedDeviceId } = useSharedDebugTarget()
  selectedBus.value = ''
  selectedDeviceId.value = ''
  useSharedPointTarget().value = ''
  routeState.route = { path: '/devices', query: { tab: 'quick-setup' } }
  pointsState = []
  mocks.getConfig.mockImplementation(async () => gatewayConfig())
  mocks.postConfig.mockResolvedValue({ status: 'ok' })
  mocks.validateConfigDraft.mockResolvedValue({ valid: true, errors: 0, warnings: 0, issues: [] })
  mocks.listTemplates.mockResolvedValue([
    { name: '三相电表', protocol: 'modbus', default_interval: 5, points: [{ name: '电压' }] },
  ])
  mocks.listDevices.mockResolvedValue([])
  mocks.fetchPointQualities.mockResolvedValue([])
  mocks.getTemplateExpandedCount.mockResolvedValue({
    device_id: '电表_A',
    template: '三相电表',
    total: 0,
    expanded: true,
    error: null,
  })
  mocks.batchEditPoints.mockResolvedValue({ status: 'ok', added: 0, updated: 0, deleted: 0 })
  mocks.saveTemplate.mockResolvedValue({ status: 'ok' })
  mocks.createDevice.mockImplementation(async (payload: Record<string, unknown>) => ({ ...payload }))
  mocks.updateDevice.mockResolvedValue({ status: 'ok' })
  mocks.listPoints.mockImplementation(async () => structuredClone(pointsState))
  mocks.createPoint.mockImplementation(async (_deviceId: string, payload: PointConfig) => {
    pointsState.push(structuredClone(payload))
    return structuredClone(payload)
  })
  mocks.deletePoint.mockImplementation(async (id: string) => {
    pointsState = pointsState.filter((point) => point.id !== id)
    return { status: 'ok' }
  })
  mocks.readPointNow.mockResolvedValue({ status: 'ok', value: 230.5, quality: 'good' })
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  document.body.innerHTML = ''
})

describe('Wizard.vue — 一屏三段与总线段', () => {
  it('三段与两个附加区同屏常驻，重新读取会刷新三类网关状态', async () => {
    // 现场风险：首次部署必须明确“立即生效”；旧 5 步向导把后两段藏在「下一步」后面，
    // 设备建了但点位没配时现场连点位段都打不开。
    const wrapper = mountWizard()
    await settle()
    expect(wrapper.text()).toContain('接入工作台')
    expect(wrapper.text()).toContain('本工作台的每一段都会真实写入网关配置')
    for (const title of ['① 总线', '② 设备', '③ 点位', '附加 · 验证采集', '附加 · 上行转发（MQTT）']) {
      expect(wrapper.text()).toContain(title)
    }
    // 上行入口常驻在附加区动作条上；上行表单默认收起，不占首屏
    expect(button(wrapper, '配置上行（MQTT）')).toBeTruthy()
    expect(wrapper.find('input[placeholder="mqtt://broker.example.com:1883"]').exists()).toBe(false)
    // 不再有步骤条与「下一步 / 上一步」门控
    expect(wrapper.text()).not.toContain('下一步')
    expect(wrapper.text()).not.toContain('上一步')
    expect(mocks.listTemplates).toHaveBeenCalledTimes(1)
    expect(wrapper.findComponent(WizardStepBus).props('busPick')).toBe('COM1')

    const before = mocks.getConfig.mock.calls.length
    await click(wrapper, '重新读取网关状态')
    expect(mocks.getConfig.mock.calls.length).toBeGreaterThan(before)
    expect(mocks.listTemplates).toHaveBeenCalledTimes(2)
    expect(mocks.success).toHaveBeenCalledWith('已重新读取网关状态')
  })

  it('初始读取失败退化为空总线并提示原因，不渲染伪造的可选项', async () => {
    // 现场风险：网关离线时不能拿缓存旧总线继续部署，也不能让页面直接崩溃。
    mocks.getConfig.mockRejectedValue(new Error('gateway offline'))
    mocks.listTemplates.mockRejectedValue(new Error('template offline'))
    const wrapper = mountWizard()
    await settle()
    expect(mocks.showToast).toHaveBeenCalledWith(expect.any(Error), '加载总线配置失败')
    expect(wrapper.findComponent(WizardStepBus).props('buses')).toEqual([])
    expect(wrapper.findComponent(WizardStepBus).findComponent(ElSelect).props('disabled')).toBe(true)
    expect(wrapper.text()).toContain('暂无总线，请先新建')
    // 没选到总线时设备段只给占位提示，不阻断同屏渲染
    expect(wrapper.text()).toContain('先在上方选一条总线')
  })

  it('空端口不写配置，合法新增只追加一条总线并保留原有总线', async () => {
    // 现场风险：空端口会热重载出无效配置；新增还必须保留原有总线。
    mocks.getConfig.mockResolvedValue({ buses: [], mqtt: null })
    const wrapper = mountWizard()
    await settle()

    await click(wrapper, '新增一条总线')
    await click(wrapper, '新增并选中')
    expect(mocks.warning).toHaveBeenCalledWith('请先选择或输入串口端口')
    expect(mocks.postConfig).not.toHaveBeenCalled()

    const busStep = wrapper.findComponent(WizardStepBus)
    busStep.findComponent(PortSelect).vm.$emit('update:modelValue', 'COM3')
    busStep.findComponent(BaudrateSelect).vm.$emit('update:modelValue', 19200)
    busStep.findComponent(ProtocolSelector).vm.$emit('update:modelValue', 'modbus_rtu')
    // 保存前其他客户端已补了一条总线：本次写入必须基于最新配置追加，不能把它覆盖掉。
    mocks.getConfig.mockImplementation(async () => gatewayConfig())
    await settle()
    await click(wrapper, '新增并选中')

    expect(mocks.postConfig).toHaveBeenCalledTimes(1)
    const posted = mocks.postConfig.mock.calls[0]![0] as { buses: Array<Record<string, unknown>> }
    expect(posted.buses).toHaveLength(2)
    expect(posted.buses[0]).toMatchObject({ port_name: 'COM1', baud_rate: 9600 })
    expect(posted.buses[1]).toMatchObject({
      port_name: 'COM3',
      baud_rate: 19200,
      protocol: 'modbus_rtu',
      parity: 'none',
      data_bits: 8,
      stop_bits: 1,
      retry_count: 2,
      modbus_mode: 'rtu',
    })
    expect(mocks.success).toHaveBeenCalledWith(expect.stringContaining('已新增总线 COM3'))
  })

  it('入口预填（onb_bus / onb_slave）落到总线选择与设备表单，不占用会话键', async () => {
    // 现场风险：扫描结果「一键转配置」丢了预填，用户要重选总线与从站；
    // 预填若写裸 bus / device 会改写顶栏会话目标。
    mocks.getConfig.mockImplementation(async () => ({
      ...gatewayConfig(),
      buses: [structuredClone(existingBus), { ...structuredClone(existingBus), port_name: 'COM3' }],
    }))
    routeState.route = {
      path: '/devices',
      query: { tab: 'quick-setup', onb_bus: 'COM3', onb_slave: '7' },
    }
    const wrapper = mountWizard()
    await settle()

    expect(wrapper.findComponent(WizardStepBus).props('busPick')).toBe('COM3')
    const form = wrapper.findComponent(DeviceForm)
    expect(form.findAllComponents(ElInputNumber)[0]!.props('modelValue')).toBe(7)
  })
})

describe('Wizard.vue — 设备与点位段', () => {
  it('设备未就绪时点位段只给占位提示，不加载点位也不出现创建入口', async () => {
    // 现场风险：点位必须挂在具体设备上；没有设备时渲染空表单只会让人以为配上了。
    const wrapper = mountWizard()
    await settle()
    expect(wrapper.text()).toContain('先在「设备」段创建或选择一台设备')
    expect(wrapper.findComponent(PointWorkspace).exists()).toBe(false)
    expect(mocks.listPoints).not.toHaveBeenCalled()
    expect(wrapper.findAll('button').some((item) => item.text().trim() === '创建点位')).toBe(false)
    // 附加区同屏常驻：验证区只给占位提示，不因主流程未走完而消失
    expect(wrapper.text()).toContain('还没有可读取的点位')
  })

  it('必填项缺失时由设备表单同一套校验拦截且不发创建请求', async () => {
    // 现场风险：必填校验缺失会创建无名或无模板的废设备。
    const wrapper = mountWizard()
    await settle()
    await click(wrapper, '创建设备')
    expect(mocks.createDevice).not.toHaveBeenCalled()

    // 只补名称仍被模板 / 地址必填拦住
    await wrapper.findComponent(DeviceForm).get('input[placeholder="请输入设备名称"]').setValue('电表 A')
    await click(wrapper, '创建设备')
    expect(mocks.createDevice).not.toHaveBeenCalled()
  })

  it('创建设备失败时停留当前段、展示后端原因且不加载后续点位', async () => {
    // 现场风险：创建失败后继续会让点位写到空设备 id，形成看似完成实则无效的部署。
    // 注：网关已有同 ID 设备不属于失败——它是可复用场景，见下一条用例。
    mocks.createDevice.mockRejectedValue(new Error('设备写入失败：磁盘只读'))
    const wrapper = mountWizard()
    await settle()
    await fillDevice(wrapper)
    await click(wrapper, '创建设备')
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('设备写入失败：磁盘只读'))
    expect(mocks.listPoints).not.toHaveBeenCalled()
    expect(button(wrapper, '创建设备').attributes('disabled')).toBeUndefined()
  })

  it('保存失败但网关已有同 ID 设备时重拉真实设备并进入点位段', async () => {
    // 现场风险：刷新后重建，同 id 重复 POST 会被后端拒绝，
    // 设备其实已经建成，用户却永远配不了点位。
    mocks.createDevice.mockRejectedValue(new Error("device id '电表_A' 已存在，请换一个设备名重试"))
    // 本地列表是旧的（首次加载为空），保存失败后重拉才命中网关上的真实设备
    mocks.listDevices.mockResolvedValueOnce([]).mockResolvedValue([{
      id: '电表_A', name: '网关上的旧表', template: '三相电表', bus: 'COM1',
      protocol: 'modbus', address: '3', slave_id: 3,
    }])
    const wrapper = mountWizard()
    await settle()
    await fillDevice(wrapper)
    await click(wrapper, '创建设备')
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('沿用'))
    expect(mocks.listPoints).toHaveBeenCalledWith('电表_A')
    expect(wrapper.findComponent(PointWorkspace).exists()).toBe(true)
  })

  it('创建成功后再次点击不重复 POST：同名直接复用，避免建出第二台设备', async () => {
    // 现场风险：保存成功后表单被清空，再点一次会派生出新 ID 再建一台。
    const wrapper = await createDeviceInWorkbench()
    expect(mocks.createDevice).toHaveBeenCalledTimes(1)

    await fillDevice(wrapper)
    await click(wrapper, '创建设备')
    expect(mocks.createDevice).toHaveBeenCalledTimes(1)
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('设备已创建'))
  })

  it('保存失败且网关没有同 ID 设备时按失败处理，点位段保持占位', async () => {
    mocks.createDevice.mockRejectedValue(new Error("device id '电表_A' 已存在，请换一个设备名重试"))
    const wrapper = mountWizard()
    await settle()
    await fillDevice(wrapper)
    await click(wrapper, '创建设备')
    expect(mocks.error).toHaveBeenCalled()
    expect(wrapper.findComponent(PointWorkspace).exists()).toBe(false)
  })

  it('设备段填了内容后登记路由级脏标记：切 Hub 页签 / 跳路由会被拦', async () => {
    const wrapper = mountWizard()
    await settle()
    // 刚进入（表单还是空的）不应被判脏，否则每次切页签都弹确认
    expect(isScopeDirty('/devices')).toBe(false)

    await fillDevice(wrapper)
    expect(isScopeDirty('/devices')).toBe(true)
    wrapper.unmount()
  })

  it('保存成功后不再判脏：已写入网关的内容不算未保存', async () => {
    const wrapper = await createDeviceInWorkbench()
    expect(wrapper.findComponent(PointWorkspace).exists()).toBe(true)
    expect(isScopeDirty('/devices')).toBe(false)
    wrapper.unmount()
  })

  it('就地建模板先校验必填，失败保留表单，重试成功提交完整参数并自动选用', async () => {
    // 现场风险：保存失败若收起表单会丢失输入；成功后未自动选用则设备仍被模板必填挡住。
    const wrapper = mountWizard()
    await settle()
    await click(wrapper, '没有合适的？新建模板')
    expect(wrapper.text()).toContain('新建模板（可直接把点位一起配完）')

    await click(wrapper, '创建并选用')
    expect(mocks.warning).toHaveBeenCalledWith('请填写模板名称')
    expect(mocks.saveTemplate).not.toHaveBeenCalled()

    const form = wrapper.findComponent(DeviceForm)
    await form.findAll('.quick-tpl input')[0]!.setValue('  新电表模板  ')
    form.findComponent(ProtocolSelector).vm.$emit('update:modelValue', 'dlt645')
    form.findComponent(DurationSelect).vm.$emit('update:modelValue', 30)
    await settle()

    mocks.saveTemplate.mockRejectedValueOnce(new Error('模板目录只读'))
    await click(wrapper, '创建并选用')
    expect(mocks.error).toHaveBeenCalledWith('创建模板失败：模板目录只读')
    expect(wrapper.text()).toContain('新建模板（可直接把点位一起配完）')

    await click(wrapper, '创建并选用')
    expect(mocks.saveTemplate).toHaveBeenCalledTimes(2)
    expect(mocks.saveTemplate.mock.calls[1]![0]).toEqual({
      name: '新电表模板',
      vendor: '',
      model: '',
      protocol: 'dlt645',
      default_interval: 30,
      points: [],
    })
    expect(wrapper.text()).not.toContain('新建模板（可直接把点位一起配完）')
    expect(itemByLabel(form, '模板').find('input').element).toBeTruthy()
  })

  it('可选择已有设备直接加载其点位，不调用创建设备接口', async () => {
    const existing = {
      id: 'dev-old', name: '旧电表', bus: 'COM1', protocol: 'modbus', address: '2', slave_id: 2,
    }
    pointsState = [structuredClone(savedPoint)]
    mocks.listDevices.mockResolvedValue([existing])
    const wrapper = mountWizard()
    await settle()

    const source = wrapper.findAll('input[type="radio"]').find((input) => input.attributes('value') === 'existing')
    await source!.setValue(true)
    await settle()
    // 三段同屏后页面上有多个下拉（总线段 / 设备段）：必须按表单项定位，不能取第一个
    itemByLabel(wrapper, '已有设备').findComponent(ElSelect).vm.$emit('update:modelValue', 'dev-old')
    await settle()
    await click(wrapper, '使用该设备')

    expect(mocks.createDevice).not.toHaveBeenCalled()
    expect(mocks.listPoints).toHaveBeenCalledWith('dev-old')
    expect(wrapper.findComponent(PointWorkspace).props('deviceId')).toBe('dev-old')
    expect(wrapper.findComponent(PointWorkspace).vm.points).toHaveLength(1)
  })

  it('设备段可就地改设备：同一份表单进编辑态，PUT 后按网关最新设备刷新点位段', async () => {
    // 现场风险：设备建完才发现地址 / 总线填错时要跳到设备清单再搜回来；
    // 就地编辑必须走 updateDevice 同一份提交体，并让点位段跟着最新设备走。
    const wrapper = await createDeviceInWorkbench()
    await click(wrapper, '编辑该设备')

    const form = wrapper.findComponent(DeviceForm)
    await itemByLabel(form, '设备地址').find('input').setValue('9')
    mocks.listDevices.mockResolvedValue([{
      id: '电表_A', name: '电表 A', template: '三相电表', bus: 'COM1',
      protocol: 'modbus', address: '9', slave_id: 3,
    }])
    await click(wrapper, '保存设备修改')

    expect(mocks.updateDevice).toHaveBeenCalledTimes(1)
    const [id, payload] = mocks.updateDevice.mock.calls[0]! as [string, Record<string, unknown>]
    expect(id).toBe('电表_A')
    expect(payload).toMatchObject({
      id: '电表_A', name: '电表 A', template: '三相电表', bus: 'COM1', address: '9',
    })
    // 不会再建出第二台设备
    expect(mocks.createDevice).toHaveBeenCalledTimes(1)
    expect(wrapper.findComponent(PointWorkspace).exists()).toBe(true)
    // 编辑态结束后回到新建态
    expect(button(wrapper, '创建设备')).toBeTruthy()
  })

  it('点位表单里的「修改设备总线」直接进本页设备段的编辑态，不跳页', async () => {
    // 现场风险：原来只有一个跳设备清单的深链，工作台里配到一半就被带离现场。
    const wrapper = await createDeviceInWorkbench()
    const entry = wrapper.findAll('button').find((item) => item.text().trim() === '修改设备总线')
    expect(entry, '点位表单应给出就地入口').toBeTruthy()
    await entry!.trigger('click')
    await settle()

    expect(button(wrapper, '保存设备修改')).toBeTruthy()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('取消就地编辑回到空白新建态，不发任何写请求', async () => {
    const wrapper = await createDeviceInWorkbench()
    await click(wrapper, '编辑该设备')
    await click(wrapper, '取消')

    expect(mocks.updateDevice).not.toHaveBeenCalled()
    expect(button(wrapper, '创建设备')).toBeTruthy()
    const nameInput = wrapper.findComponent(DeviceForm).get('input[placeholder="请输入设备名称"]')
    expect((nameInput.element as HTMLInputElement).value).toBe('')
  })

  it('选中的已有设备同样可就地编辑：切到编辑态后渲染同一份表单并走 updateDevice', async () => {
    const existing = {
      id: 'dev-old', name: '旧电表', template: '三相电表', bus: 'COM1',
      protocol: 'modbus', address: '2', slave_id: 2,
    }
    mocks.listDevices.mockResolvedValue([existing])
    const wrapper = mountWizard()
    await settle()

    const source = wrapper.findAll('input[type="radio"]').find((input) => input.attributes('value') === 'existing')
    await source!.setValue(true)
    await settle()
    itemByLabel(wrapper, '已有设备').findComponent(ElSelect).vm.$emit('update:modelValue', 'dev-old')
    await settle()
    await click(wrapper, '使用该设备')
    await click(wrapper, '编辑该设备')

    const form = wrapper.findComponent(DeviceForm)
    expect(form.exists()).toBe(true)
    expect((form.get('input[placeholder="请输入设备名称"]').element as HTMLInputElement).value).toBe('旧电表')

    await click(wrapper, '保存设备修改')
    expect(mocks.updateDevice).toHaveBeenCalledWith('dev-old', expect.objectContaining({ name: '旧电表' }))
    expect(mocks.createDevice).not.toHaveBeenCalled()
  })

  it('新增点位失败显示原因并继续停留；未选设备时点「创建点位」不写网关', async () => {
    // 现场风险：新增失败也不能把本地未保存项当成已有点位。
    mocks.createPoint.mockRejectedValue(new Error('寄存器地址重复'))
    const wrapper = await createDeviceInWorkbench()

    await fillPointForm(wrapper, '电表_A_40001', '电压')
    await click(wrapper, '创建点位')
    expect(mocks.error).toHaveBeenCalledWith('创建点位失败：寄存器地址重复')
    expect(mocks.postConfig).not.toHaveBeenCalled()
  })

  it('点位段复用点位页表单：必填项由同一套校验拦截，不发创建请求', async () => {
    // 现场风险：工作台自带第二套表单时校验口径会漂移（这里缺 ID / 地址就不该写网关）。
    const wrapper = await createDeviceInWorkbench()
    await click(wrapper, '创建点位')
    expect(mocks.createPoint).not.toHaveBeenCalled()
  })

  it('点位行内编辑复用同一表单与提交体：PUT 带上完整点位，保存后回到录入态', async () => {
    // 现场风险：工作台里改点位要跳到点位管理再搜回来；就地编辑必须走同一份提交体，
    // 否则 PUT 无条件覆盖的字段（周期 / 变比 / 解码参数）会被默认值清空。
    pointsState = [structuredClone(savedPoint)]
    const wrapper = await createDeviceInWorkbench()

    await clickRowAction(wrapper, '编辑')
    expect(mocks.updatePoint).not.toHaveBeenCalled()
    expect(button(wrapper, '保存修改')).toBeTruthy()

    await click(wrapper, '保存修改')
    expect(mocks.updatePoint).toHaveBeenCalledTimes(1)
    const [id, payload] = mocks.updatePoint.mock.calls[0]! as [string, Record<string, unknown>]
    expect(id).toBe('电表_A_40001')
    expect(payload).toMatchObject({
      id: '电表_A_40001',
      device_id: '电表_A',
      bus: 'COM1',
      protocol: 'modbus',
      address: '40001',
      slave_id: 3,
      data_type: 'f32',
      interval: 5,
    })
    expect(mocks.createPoint).not.toHaveBeenCalled()
    // 保存成功后由点位工作区给出「读取验证 / 查看历史」两个下一步，不再由本页各弹一条提示
    expect(mocks.success).not.toHaveBeenCalledWith('点位「电表_A_40001」已更新')
    // 回到录入态：按钮换回「创建点位」，可继续补录
    expect(button(wrapper, '创建点位')).toBeTruthy()
  })

  it('取消编辑回到空白录入态，不发任何写请求', async () => {
    pointsState = [structuredClone(savedPoint)]
    const wrapper = await createDeviceInWorkbench()
    await clickRowAction(wrapper, '编辑')
    await click(wrapper, '取消编辑')
    expect(mocks.updatePoint).not.toHaveBeenCalled()
    expect(mocks.createPoint).not.toHaveBeenCalled()
    expect(button(wrapper, '创建点位')).toBeTruthy()
  })

  it('点位行内删除走软删除接口并刷新清单，删掉正在编辑的行时回到录入态', async () => {
    // 现场风险：删掉表单正在编辑的那一行后继续保存，会 PUT 一个已删除的点位。
    pointsState = [structuredClone(savedPoint)]
    const wrapper = await createDeviceInWorkbench()
    await clickRowAction(wrapper, '编辑')
    await clickRowAction(wrapper, '删除')

    expect(mocks.deletePoint).toHaveBeenCalledWith('电表_A_40001')
    expect(wrapper.findComponent(PointWorkspace).vm.points).toHaveLength(0)
    expect(button(wrapper, '创建点位')).toBeTruthy()
  })

  it('点位行内「读一次」走单点读取并给出当前值', async () => {
    pointsState = [structuredClone(savedPoint)]
    const wrapper = await createDeviceInWorkbench()
    await clickRowAction(wrapper, '读一次')
    expect(mocks.readPointNow).toHaveBeenCalledWith('电表_A_40001')
    // 统一呈现：数值 + 质量 + 读取时间（时间由 formatClock 现算，用正则钉住形态）
    const message = mocks.success.mock.calls.at(-1)?.[0] as string
    expect(message).toContain('点位 电表_A_40001 当前值: 230.5')
    expect(message).toContain('质量：良好')
    expect(message).toMatch(/读取于 \d{2}:\d{2}:\d{2}/)
  })

  it('工作台的选择写进对象会话：总线 / 设备 / 刚建的点位，且不写本页地址栏', async () => {
    // 现场风险：建完设备还要到「点位读写」重新选一遍目标；会话若写进本页地址栏，
    // 又会与一次性预填键（onb_bus / onb_slave）抢同一个位置。
    const { selectedBus, selectedDeviceId } = useSharedDebugTarget()
    const sessionPoint = useSharedPointTarget()
    const wrapper = await createDeviceInWorkbench()
    expect(selectedBus.value).toBe('COM1')
    expect(selectedDeviceId.value).toBe('电表_A')

    await fillPointForm(wrapper, '电表_A_40001', '电压')
    await click(wrapper, '创建点位')
    expect(sessionPoint.value).toBe('电表_A_40001')
    expect(routeState.route.query.bus).toBeUndefined()
    expect(routeState.route.query.device).toBeUndefined()
    expect(routeState.route.query.point).toBeUndefined()
  })

  it('删掉会话点位后清空会话目标，避免别页按已删除的 ID 读写', async () => {
    pointsState = [structuredClone(savedPoint)]
    const sessionPoint = useSharedPointTarget()
    const wrapper = await createDeviceInWorkbench()
    sessionPoint.value = '电表_A_40001'
    await clickRowAction(wrapper, '删除')
    expect(mocks.deletePoint).toHaveBeenCalledWith('电表_A_40001')
    expect(sessionPoint.value).toBe('')
  })

  it('扫描批量建点位后回填点位列表：全部落库报成功，缺项必须点名报失败', async () => {
    // 现场风险：批量导入接口只回整体状态，没落库的点位若不点名，用户会以为 N 个都建好了。
    const wrapper = await createDeviceInWorkbench()
    const drafts = [{ id: '电表_A_0' }, { id: '电表_A_10' }] as PointConfig[]

    await click(wrapper, '扫描地址并批量建点位')
    const panel = wrapper.findComponent(WizardScanPanel)
    expect(panel.exists(), '应打开扫描面板').toBe(true)

    pointsState = [{ id: '电表_A_0', name: '建议一' }, { id: '电表_A_10', name: '建议二' }] as PointConfig[]
    const before = mocks.listPoints.mock.calls.length
    panel.vm.$emit('created', drafts)
    await settle()
    expect(mocks.listPoints.mock.calls.length).toBeGreaterThan(before)
    expect(mocks.success).toHaveBeenCalledWith(expect.stringContaining('批量创建 2 个点位'))

    // 网关只落库了一条：另一条必须点名，不能只报成功
    pointsState = [{ id: '电表_A_0', name: '建议一' }] as PointConfig[]
    panel.vm.$emit('created', drafts)
    await settle()
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('成功 1 个，失败 1 个'))
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('电表_A_10'))
  })
})

describe('Wizard.vue — 上行入口、验证与完整成功链路', () => {
  it('上行表单内嵌但不自带第二套实现：默认收起，点「配置上行（MQTT）」在本页展开而不跳页', async () => {
    // 现场风险：工作台与运行参数各存一份 MQTT 表单时，两套口径会漂移，
    // 现场按工作台填完以为已生效，实际网关跑的是另一份。
    const wrapper = mountWizard()
    await settle()
    // 默认收起：既不渲染表单，也不发任何写请求
    expect(wrapper.find('input[placeholder="mqtt://broker.example.com:1883"]').exists()).toBe(false)

    await click(wrapper, '配置上行（MQTT）')
    expect(mocks.push).not.toHaveBeenCalled()
    // 展开后渲染的是运行参数同一份 MqttConfigTab（同一 placeholder 与同一批字段）
    expect(wrapper.find('input[placeholder="mqtt://broker.example.com:1883"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('上报策略')
    // 只展开不保存：不得顺手写网关
    expect(mocks.postConfig).not.toHaveBeenCalled()
  })

  it('内嵌上行保存走同一套校验与确认，且不会覆盖工作台刚建的总线 / 设备 / 点位', async () => {
    // 现场风险：保存是整份配置 POST。本页挂载时读到的快照里还没有刚建的设备与点位，
    // 直接提交会把它们覆盖回旧值——必须先对齐网关最新配置再提交。
    const wrapper = await createDeviceInWorkbench()
    await click(wrapper, '配置上行（MQTT）')
    await wrapper.find('input[placeholder="mqtt://broker.example.com:1883"]').setValue('mqtt://new-broker:1883')
    await settle()

    mocks.getConfig.mockImplementation(async () => ({
      ...gatewayConfig(),
      devices: [{ id: '电表_A', name: '电表 A', bus: 'COM1', protocol: 'modbus', address: '3', slave_id: 3 }],
      points: [structuredClone(savedPoint)],
    }))
    // 提交体是响应式对象，保存成功后 useConfigActions 会重新读取配置把它改回去，
    // 因此必须在提交那一刻留一份快照再断言
    let posted: { mqtt: { broker: string }; devices: unknown[]; points: unknown[] } | null = null
    mocks.postConfig.mockImplementation(async (cfg: typeof posted) => {
      posted = JSON.parse(JSON.stringify(cfg))
      return { status: 'ok' }
    })
    await click(wrapper, '保存并应用')

    expect(mocks.validateConfigDraft).toHaveBeenCalled()
    expect(mocks.postConfig).toHaveBeenCalledTimes(1)
    expect(posted!.mqtt.broker).toBe('mqtt://new-broker:1883')
    expect(posted!.devices).toHaveLength(1)
    expect(posted!.points).toHaveLength(1)
    expect(mocks.success).toHaveBeenCalledWith('配置已保存并热重载')
  })

  it('读取网关最新配置失败时取消保存，不拿旧快照覆盖网关', async () => {
    const wrapper = mountWizard()
    await settle()
    await click(wrapper, '配置上行（MQTT）')
    mocks.getConfig.mockRejectedValue(new Error('gateway offline'))
    await click(wrapper, '保存并应用')

    expect(mocks.postConfig).not.toHaveBeenCalled()
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('读取网关最新配置失败'))
  })

  it('设备级字节序整批统一在本页就地做：选择只预览影响范围，二次确认后立即写入网关', async () => {
    // 现场风险：整批字节序若只在运行参数一处可写，配完点位还得跳页；两处可写又会互相覆盖。
    const wrapper = await createDeviceInWorkbench()
    mocks.getConfig.mockResolvedValue({
      ...gatewayConfig(),
      devices: [{ id: '电表_A', name: '电表 A', bus: 'COM1', protocol: 'modbus', address: '3', slave_id: 3 }],
      points: [
        structuredClone(savedPoint),
        { ...structuredClone(savedPoint), id: '电表_A_40002', byte_order: 'DCBA' },
      ],
    })
    mocks.getTemplateExpandedCount.mockResolvedValue({
      device_id: '电表_A',
      template: '三相电表',
      total: 3,
      expanded: true,
      error: null,
    })

    const bar = wrapper.find('.byte-order-bar')
    expect(bar.exists()).toBe(true)
    bar.findComponent(ElSelect).vm.$emit('change', 'CDAB')
    await settle()

    // 选择阶段只预览，不写网关；模板展开数量走只读端点，不塞进持久化配置
    expect(wrapper.text()).toContain('将影响显式 2 个点位 + 模板展开 3 个')
    expect(wrapper.text()).toContain('其中 1 个已单独设置字节序（会被覆盖）')
    expect(mocks.getTemplateExpandedCount).toHaveBeenCalledWith('电表_A')
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    expect(mocks.updateDevice).not.toHaveBeenCalled()

    await click(wrapper, '应用到该设备全部点位')
    // ① 显式点位逐条写自己的 byte_order
    const payload = mocks.batchEditPoints.mock.calls[0]![0] as {
      add: unknown[]
      update: PointConfig[]
      delete: unknown[]
    }
    expect(payload.add).toEqual([])
    expect(payload.delete).toEqual([])
    expect(payload.update.map((p) => p.byte_order)).toEqual(['CDAB', 'CDAB'])
    // ② 模板展开点位走设备级 byte_order（不物化进 config.points）
    expect(mocks.updateDevice).toHaveBeenCalledTimes(1)
    const [deviceId, devicePayload] = mocks.updateDevice.mock.calls[0]! as [string, Record<string, unknown>]
    expect(deviceId).toBe('电表_A')
    expect(devicePayload).toMatchObject({ id: '电表_A', byte_order: 'CDAB' })
    // 不再跳到「运行参数 › 通信参数」：本页就是唯一可写入口
    expect(mocks.push).not.toHaveBeenCalledWith({
      name: 'ConfigHub',
      query: { tab: 'runtime-config', sub: 'comm-params' },
    })
  })

  it('只有模板展开点位时也能整批统一：显式点位为空不阻断应用', async () => {
    // 现场风险：纯模板设备（点位全靠展开）在旧实现里按钮恒灰，用户以为功能不可用。
    const wrapper = await createDeviceInWorkbench()
    mocks.getConfig.mockResolvedValue({ ...gatewayConfig(), points: [] })
    mocks.getTemplateExpandedCount.mockResolvedValue({
      device_id: '电表_A',
      template: '三相电表',
      total: 4,
      expanded: true,
      error: null,
    })

    const bar = wrapper.find('.byte-order-bar')
    bar.findComponent(ElSelect).vm.$emit('change', 'DCBA')
    await settle()
    expect(wrapper.text()).toContain('将影响显式 0 个点位 + 模板展开 4 个')

    const apply = button(wrapper, '应用到该设备全部点位')
    expect(apply.attributes('disabled')).toBeUndefined()
    await click(wrapper, '应用到该设备全部点位')

    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    expect(mocks.updateDevice).toHaveBeenCalledTimes(1)
    expect(mocks.updateDevice.mock.calls[0]![1]).toMatchObject({ byte_order: 'DCBA' })
  })

  it('模板展开数量读取失败时仍给显式口径并点名原因，且不发任何写请求', async () => {
    // 现场风险：模板坏了不该让整段预览失效，也不该让人以为「没有展开点位」。
    const wrapper = await createDeviceInWorkbench()
    mocks.getConfig.mockResolvedValue({
      ...gatewayConfig(),
      points: [structuredClone(savedPoint)],
    })
    mocks.getTemplateExpandedCount.mockRejectedValue(new Error('设备 电表_A 不存在'))

    const bar = wrapper.find('.byte-order-bar')
    bar.findComponent(ElSelect).vm.$emit('change', 'ABCD')
    await settle()

    expect(wrapper.text()).toContain('将影响显式 1 个点位')
    expect(wrapper.text()).toContain('模板展开点位数量读取失败')
    expect(wrapper.text()).toContain('设备 电表_A 不存在')
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    expect(mocks.updateDevice).not.toHaveBeenCalled()
  })

  it('两类写入失败分别提示：设备级字段与批量点位互不掩盖', async () => {
    // 现场风险：两路写入合成一条报错，现场无法判断「哪一半没生效」。
    const wrapper = await createDeviceInWorkbench()
    mocks.getConfig.mockResolvedValue({
      ...gatewayConfig(),
      points: [structuredClone(savedPoint)],
    })
    mocks.getTemplateExpandedCount.mockResolvedValue({
      device_id: '电表_A',
      template: '三相电表',
      total: 2,
      expanded: true,
      error: null,
    })

    const bar = wrapper.find('.byte-order-bar')
    bar.findComponent(ElSelect).vm.$emit('change', 'BADC')
    await settle()

    mocks.updateDevice.mockRejectedValue(new Error('设备写入失败：磁盘只读'))
    mocks.batchEditPoints.mockRejectedValue(new Error('批量写入失败：配额超限'))
    await click(wrapper, '应用到该设备全部点位')

    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('设备级字节序写入失败'))
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('设备写入失败：磁盘只读'))
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('显式点位字节序批量写入失败'))
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('批量写入失败：配额超限'))
    // 两路都失败时不得报成功
    expect(mocks.success).not.toHaveBeenCalledWith(expect.stringContaining('字节序统一为'))
  })

  it('全部点位读取失败时展示失败明细并禁止完成跳转', async () => {
    // 现场风险：采集完全失败仍允许完成，是首次部署最容易造成“上线后无数据”的假成功。
    mocks.readPointNow.mockResolvedValue({ status: 'error', error: '从站无响应' })
    pointsState = [structuredClone(savedPoint)]
    const wrapper = await createDeviceInWorkbench()
    await click(wrapper, '执行采集测试')
    expect(mocks.readPointNow).toHaveBeenCalledWith('电表_A_40001')
    expect(wrapper.text()).toContain('成功 0 个，失败 1 个')
    expect(wrapper.text()).toContain('从站无响应')
    const finish = button(wrapper, '完成')
    expect(finish.attributes('disabled')).toBeDefined()
    ;(finish.element as HTMLButtonElement).click()
    await settle()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('完整链路提交设备和点位的正确参数，验证成功后才允许完成', async () => {
    // 现场风险：这是首次建站主链路，必须防止任一段参数断链、保存后未生效或验证前提前放行。
    const wrapper = await createDeviceInWorkbench()

    expect(mocks.createDevice).toHaveBeenCalledWith(expect.objectContaining({
      id: '电表_A',
      name: '电表 A',
      template: '三相电表',
      bus: 'COM1',
      protocol: 'modbus',
      address: '3',
      slave_id: 3,
      // 采集周期留空 = 用模板默认，不能写死 1 秒
      interval: null,
    }))
    expect(mocks.listPoints).toHaveBeenCalledWith('电表_A')

    await fillPointForm(wrapper, '电表_A_40001', '  电压  ')
    await click(wrapper, '创建点位')

    expect(mocks.createPoint).toHaveBeenCalledTimes(1)
    expect(mocks.createPoint.mock.calls[0]![0]).toBe('电表_A')
    expect(mocks.createPoint.mock.calls[0]![1]).toMatchObject({
      id: '电表_A_40001',
      name: '  电压  ',
      device_id: '电表_A',
      bus: 'COM1',
      protocol: 'modbus',
      address: '40001',
      address_num: 0,
      function_code: 4,
      slave_id: 3,
    })
    // 工作台不再写 MQTT 分节：整份配置不会被这里顺手改掉
    expect(mocks.postConfig).not.toHaveBeenCalled()

    expect(button(wrapper, '完成').attributes('disabled')).toBeDefined()
    await click(wrapper, '执行采集测试')
    expect(mocks.readPointNow).toHaveBeenCalledWith('电表_A_40001')
    expect(wrapper.text()).toContain('1 个点位全部读取成功')
    expect(button(wrapper, '完成').attributes('disabled')).toBeUndefined()
    await click(wrapper, '完成')
    // 完成后不直接跳走：本页给出任务链的下一步（配上行 / 验证转发），
    // 否则用户会以为整条建站链路已经走完，上行没配就以为数据已经通了。
    expect(mocks.success).toHaveBeenCalledWith('接入已完成：下方是下一步（配置上行 / 验证转发）')
    expect(mocks.push).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('接入已完成')
    expect(button(wrapper, '验证转发')).toBeTruthy()

    await click(wrapper, '验证转发')
    // 验证转发同样是页内抽屉：不再跳到「上行转发」Hub
    expect(mocks.push).not.toHaveBeenCalled()
    expect(document.body.querySelector('.uplink-tester-stub')).toBeTruthy()

    await click(wrapper, '回到设备清单')
    expect(mocks.push).toHaveBeenCalledWith({ name: 'DeviceHub', query: { tab: 'devices' } })
  })
})
