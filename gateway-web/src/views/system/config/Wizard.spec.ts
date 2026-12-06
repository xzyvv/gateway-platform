import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElInputNumber, ElSelect } from 'element-plus'
import Wizard from './Wizard.vue'
import WizardStepBus from './wizard/WizardStepBus.vue'
import WizardStepDevice from './wizard/WizardStepDevice.vue'
import WizardStepPoints from './wizard/WizardStepPoints.vue'
import WizardStepUplink from './wizard/WizardStepUplink.vue'
import WizardNewTemplateDialog from './wizard/WizardNewTemplateDialog.vue'
import PortSelect from '@/components/industrial/PortSelect.vue'
import BaudrateSelect from '@/components/industrial/BaudrateSelect.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import DurationSelect from '@/components/industrial/DurationSelect.vue'
import type { PointConfig } from '@/api/types'

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  postConfig: vi.fn(),
  createDevice: vi.fn(),
  listDevices: vi.fn(),
  listTemplates: vi.fn(),
  saveTemplate: vi.fn(),
  listPoints: vi.fn(),
  createPoint: vi.fn(),
  batchEditPoints: vi.fn(),
  readPointNow: vi.fn(),
  push: vi.fn(),
  showToast: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))

// 主向导保留真实 composable 与子组件，只在 API 边界截断，确保测试覆盖真实请求组装。
vi.mock('@/api/uplink/config', () => ({
  getConfig: (...args: unknown[]) => mocks.getConfig(...args),
  postConfig: (...args: unknown[]) => mocks.postConfig(...args),
}))
vi.mock('@/api/acquisition/devices', () => ({
  createDevice: (...args: unknown[]) => mocks.createDevice(...args),
  listDevices: (...args: unknown[]) => mocks.listDevices(...args),
}))
vi.mock('@/api/acquisition/templates', () => ({
  listTemplates: (...args: unknown[]) => mocks.listTemplates(...args),
  saveTemplate: (...args: unknown[]) => mocks.saveTemplate(...args),
}))
vi.mock('@/api/acquisition/points', () => ({
  listPoints: (...args: unknown[]) => mocks.listPoints(...args),
  createPoint: (...args: unknown[]) => mocks.createPoint(...args),
  batchEditPoints: (...args: unknown[]) => mocks.batchEditPoints(...args),
  readPointNow: (...args: unknown[]) => mocks.readPointNow(...args),
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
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
  protocol: 'modbus_rtu',
  baud_rate: 9600,
  parity: 'none',
  data_bits: 8,
  stop_bits: 1,
}

const savedPoint = {
  id: 'COM1_3_40001',
  name: '电压',
  device_id: 'COM1_3',
  bus: 'COM1',
  protocol: 'modbus_rtu',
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

function bodyButton(text: string): HTMLButtonElement {
  const target = Array.from(document.body.querySelectorAll('button')).find((item) => item.textContent?.trim() === text)
  expect(target, `弹窗应存在按钮「${text}」`).toBeTruthy()
  return target!
}

async function click(wrapper: VueWrapper, text: string) {
  await button(wrapper, text).trigger('click')
  await settle()
}

async function reachDeviceStep() {
  const wrapper = mountWizard()
  await settle()
  await click(wrapper, '下一步')
  expect(wrapper.text()).toContain('步骤 2: 新增设备')
  return wrapper
}

async function fillDevice(wrapper: VueWrapper) {
  const step = wrapper.findComponent(WizardStepDevice)
  await step.get('input[placeholder="如：1 号电表"]').setValue('  电表 A  ')
  step.findComponent(ElInputNumber).vm.$emit('update:modelValue', 3)
  step.findComponent(ElSelect).vm.$emit('update:modelValue', '三相电表')
  await settle()
}

async function reachPointsStep() {
  const wrapper = await reachDeviceStep()
  await fillDevice(wrapper)
  await click(wrapper, '下一步')
  expect(wrapper.text()).toContain('步骤 3: 配置点位')
  return wrapper
}

async function reachUplinkStep() {
  pointsState = [structuredClone(savedPoint)]
  const wrapper = await reachPointsStep()
  await click(wrapper, '下一步')
  expect(wrapper.text()).toContain('步骤 4: 配置上行转发')
  return wrapper
}

async function reachVerifyStep() {
  const wrapper = await reachUplinkStep()
  await click(wrapper, '下一步')
  expect(wrapper.text()).toContain('步骤 5: 验证采集')
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  pointsState = []
  mocks.getConfig.mockImplementation(async () => gatewayConfig())
  mocks.postConfig.mockResolvedValue({ status: 'ok' })
  mocks.listTemplates.mockResolvedValue([
    { name: '三相电表', protocol: 'modbus_rtu', default_interval: 5, points: [{ name: '电压' }] },
  ])
  mocks.listDevices.mockResolvedValue([])
  mocks.batchEditPoints.mockResolvedValue({ status: 'ok', added: 0, updated: 0, deleted: 0 })
  mocks.saveTemplate.mockResolvedValue({ status: 'ok' })
  mocks.createDevice.mockImplementation(async (payload: Record<string, unknown>) => ({ ...payload }))
  mocks.listPoints.mockImplementation(async () => structuredClone(pointsState))
  mocks.createPoint.mockImplementation(async (_deviceId: string, payload: PointConfig) => {
    pointsState.push(structuredClone(payload))
    return structuredClone(payload)
  })
  mocks.readPointNow.mockResolvedValue({ status: 'ok', value: 230.5, quality: 'good' })
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  document.body.innerHTML = ''
})

describe('Wizard.vue — 加载与总线步骤', () => {
  it('初始展示真实写入警示和五步流程，重新读取会刷新三类网关状态', async () => {
    // 现场风险：首次部署必须明确“立即生效”，刷新漏掉任一状态都会基于旧配置写入。
    const wrapper = mountWizard()
    await settle()
    expect(wrapper.text()).toContain('部署向导')
    expect(wrapper.text()).toContain('本向导的每一步都会真实写入网关配置')
    for (const title of ['配置通信总线', '新增设备', '配置点位', '配置上行转发', '验证采集']) {
      expect(wrapper.text()).toContain(title)
    }
    expect(mocks.getConfig).toHaveBeenCalledTimes(2)
    expect(mocks.listTemplates).toHaveBeenCalledTimes(1)
    expect(wrapper.findComponent(WizardStepBus).props('busPick')).toBe('COM1')

    await click(wrapper, '重新读取网关状态')
    expect(mocks.getConfig).toHaveBeenCalledTimes(4)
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
  })

  it('未选总线与新建未完成均不能前进；空端口不写配置，合法新增只追加一条总线', async () => {
    // 现场风险：空端口或越过未完成表单会热重载出无效配置；新增还必须保留原有总线。
    mocks.getConfig.mockResolvedValue({ buses: [], mqtt: null })
    const wrapper = mountWizard()
    await settle()
    await click(wrapper, '下一步')
    expect(mocks.warning).toHaveBeenCalledWith('请选择一条总线')
    expect(wrapper.text()).toContain('步骤 1: 配置通信总线')

    await click(wrapper, '新增一条总线')
    await click(wrapper, '下一步')
    expect(mocks.warning).toHaveBeenCalledWith('请先完成新增总线')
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
    expect(mocks.success).toHaveBeenCalledWith('已新增总线 COM3')
  })
})

describe('Wizard.vue — 设备、模板与点位步骤', () => {
  it('上一步保留总线选择；设备名称和模板缺失时逐级拦截且不发创建请求', async () => {
    // 现场风险：后退不应丢失已选总线，必填校验缺失会创建无名或无模板的废设备。
    const wrapper = await reachDeviceStep()
    await click(wrapper, '上一步')
    expect(wrapper.text()).toContain('步骤 1: 配置通信总线')
    expect(wrapper.findComponent(WizardStepBus).props('busPick')).toBe('COM1')
    await click(wrapper, '下一步')

    await click(wrapper, '下一步')
    expect(mocks.warning).toHaveBeenCalledWith('请填写设备名称')
    const deviceStep = wrapper.findComponent(WizardStepDevice)
    await deviceStep.get('input[placeholder="如：1 号电表"]').setValue('电表 A')
    await click(wrapper, '下一步')
    expect(mocks.warning).toHaveBeenCalledWith('请选择设备模板：网关要求每台设备绑定模板')
    expect(mocks.createDevice).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('步骤 2: 新增设备')
  })

  it('创建设备失败时停留当前步、展示后端原因且不加载后续点位', async () => {
    // 现场风险：创建失败后继续会让点位写到空设备 id，形成看似完成实则无效的部署。
    // 注：「设备 id 已存在」不属于失败——它是可复用场景，见下一条用例。
    mocks.createDevice.mockRejectedValue(new Error('设备写入失败：磁盘只读'))
    const wrapper = await reachDeviceStep()
    await fillDevice(wrapper)
    await click(wrapper, '下一步')
    expect(mocks.error).toHaveBeenCalledWith('设备写入失败：磁盘只读')
    expect(mocks.listPoints).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('步骤 2: 新增设备')
    expect(button(wrapper, '下一步').attributes('disabled')).toBeUndefined()
  })

  it('设备 id 已存在时复用现有设备进入点位步，不再把用户卡在第 2 步', async () => {
    // 现场风险：回退再前进或刷新后重建，同 id 重复 POST 会被后端 DUPLICATE_ID 拒绝，
    // 设备其实已经建成，用户却永远进不了点位配置。
    mocks.createDevice.mockRejectedValue(new Error("device id 'COM_1_3' 已存在，请换一个设备名重试"))
    const wrapper = await reachDeviceStep()
    await fillDevice(wrapper)
    await click(wrapper, '下一步')
    expect(mocks.error).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('步骤 3: 配置点位')
  })

  it('就地建模板先校验必填，失败保留弹窗，重试成功提交完整参数并自动选用', async () => {
    // 现场风险：保存失败若关窗会丢失输入；成功后未自动选用则下一步仍被模板必填挡住。
    const wrapper = await reachDeviceStep()
    await click(wrapper, '没有合适的？新建模板')
    const dialog = wrapper.findComponent(WizardNewTemplateDialog)
    expect(dialog.props('modelValue')).toBe(true)

    bodyButton('创建并选用').click()
    await settle()
    expect(mocks.warning).toHaveBeenCalledWith('请填写模板名称')
    expect(mocks.saveTemplate).not.toHaveBeenCalled()

    const input = document.body.querySelector('input[placeholder="如：三相电表"]') as HTMLInputElement
    input.value = '  新电表模板  '
    input.dispatchEvent(new Event('input', { bubbles: true }))
    dialog.findComponent(ProtocolSelector).vm.$emit('update:modelValue', 'dlt645')
    dialog.findComponent(DurationSelect).vm.$emit('update:modelValue', 30)
    await settle()

    mocks.saveTemplate.mockRejectedValueOnce(new Error('模板目录只读'))
    bodyButton('创建并选用').click()
    await settle()
    expect(mocks.error).toHaveBeenCalledWith('创建模板失败：模板目录只读')
    expect(dialog.props('modelValue')).toBe(true)

    bodyButton('创建并选用').click()
    await settle()
    expect(mocks.saveTemplate).toHaveBeenCalledTimes(2)
    expect(mocks.saveTemplate.mock.calls[1]![0]).toEqual({
      name: '新电表模板',
      vendor: '',
      model: '',
      protocol: 'dlt645',
      default_interval: 30,
      points: [],
    })
    expect(dialog.props('modelValue')).toBe(false)
    expect(wrapper.findComponent(WizardStepDevice).props('deviceForm')).toMatchObject({ template: '新电表模板' })
  })

  it('可选择已有设备直接加载其点位，不调用创建设备接口', async () => {
    const existing = {
      id: 'dev-old', name: '旧电表', bus: 'COM1', protocol: 'modbus_rtu', address: '2', slave_id: 2,
    }
    pointsState = [structuredClone(savedPoint)]
    mocks.listDevices.mockResolvedValue([existing])
    const wrapper = await reachDeviceStep()

    const deviceStep = wrapper.findComponent(WizardStepDevice)
    const source = deviceStep.findAll('input[type="radio"]').find((input) => input.attributes('value') === 'existing')
    await source!.setValue(true)
    await settle()
    deviceStep.findComponent(ElSelect).vm.$emit('update:modelValue', 'dev-old')
    await settle()
    await click(wrapper, '下一步')

    expect(mocks.createDevice).not.toHaveBeenCalled()
    expect(mocks.listPoints).toHaveBeenCalledWith('dev-old')
    expect(wrapper.text()).toContain('步骤 3: 配置点位')
    expect(wrapper.findComponent(WizardStepPoints).props('deviceId')).toBe('dev-old')
    expect(wrapper.findComponent(WizardStepPoints).props('points')).toHaveLength(1)
  })

  it('没有点位禁止进入上行；新增点位失败显示原因并继续停留', async () => {
    // 现场风险：零点位进入验证只能假成功；新增失败也不能把本地未保存项当成已有点位。
    mocks.createPoint.mockRejectedValue(new Error('寄存器地址重复'))
    const wrapper = await reachPointsStep()
    await click(wrapper, '下一步')
    expect(mocks.warning).toHaveBeenCalledWith('请至少添加一个点位，否则无法验证采集')
    expect(wrapper.text()).toContain('步骤 3: 配置点位')

    const pointStep = wrapper.findComponent(WizardStepPoints)
    await pointStep.get('input[placeholder="如：电压"]').setValue('电压')
    await pointStep.get('input[placeholder="40001"]').setValue('40001')
    await click(wrapper, '添加点位')
    expect(mocks.error).toHaveBeenCalledWith('添加点位失败：寄存器地址重复')
    expect(wrapper.text()).toContain('步骤 3: 配置点位')
    expect(mocks.postConfig).not.toHaveBeenCalled()
  })
})

describe('Wizard.vue — 上行、验证与完整成功链路', () => {
  it('Broker 和主题逐级必填；保存失败提示原因且不进入验证步', async () => {
    // 现场风险：上行保存失败仍前进会让用户以为数据已上报，实际网关没有新配置。
    const wrapper = await reachUplinkStep()
    const step = wrapper.findComponent(WizardStepUplink)
    await step.get('input[placeholder="mqtt://127.0.0.1:1883"]').setValue('   ')
    await click(wrapper, '下一步')
    expect(mocks.warning).toHaveBeenCalledWith('请填写 MQTT Broker 地址')
    expect(mocks.postConfig).not.toHaveBeenCalled()

    await step.get('input[placeholder="mqtt://127.0.0.1:1883"]').setValue('mqtt://new-broker:1883')
    await step.get('input[placeholder="如：gateway/data"]').setValue('   ')
    await click(wrapper, '下一步')
    expect(mocks.warning).toHaveBeenCalledWith('请填写上报主题')
    expect(mocks.postConfig).not.toHaveBeenCalled()

    await step.get('input[placeholder="如：gateway/data"]').setValue('factory/gw1')
    mocks.postConfig.mockRejectedValue(new Error('配置热重载失败'))
    await click(wrapper, '下一步')
    expect(mocks.error).toHaveBeenCalledWith('保存上行配置失败：配置热重载失败')
    expect(wrapper.text()).toContain('步骤 4: 配置上行转发')
  })

  it('全部点位读取失败时展示失败明细并禁止完成跳转', async () => {
    // 现场风险：采集完全失败仍允许完成，是首次部署最容易造成“上线后无数据”的假成功。
    mocks.readPointNow.mockResolvedValue({ status: 'error', error: '从站无响应' })
    const wrapper = await reachVerifyStep()
    await click(wrapper, '执行采集测试')
    expect(mocks.readPointNow).toHaveBeenCalledWith('COM1_3_40001')
    expect(wrapper.text()).toContain('成功 0 个，失败 1 个')
    expect(wrapper.text()).toContain('从站无响应')
    const finish = button(wrapper, '完成')
    expect(finish.attributes('disabled')).toBeDefined()
    ;(finish.element as HTMLButtonElement).click()
    await settle()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('完整链路提交设备、点位和 MQTT 的正确参数，验证成功后才允许完成', async () => {
    // 现场风险：这是首次建站主链路，必须防止任一步参数断链、保存后未推进或验证前提前放行。
    const wrapper = await reachDeviceStep()
    await fillDevice(wrapper)
    await click(wrapper, '下一步')

    expect(mocks.createDevice).toHaveBeenCalledWith(expect.objectContaining({
      id: 'COM1_3',
      name: '电表 A',
      template: '三相电表',
      bus: 'COM1',
      protocol: 'modbus_rtu',
      address: '3',
      slave_id: 3,
      interval: 1,
    }))
    expect(mocks.listPoints).toHaveBeenCalledWith('COM1_3')

    const pointStep = wrapper.findComponent(WizardStepPoints)
    await pointStep.get('input[placeholder="如：电压"]').setValue('  电压  ')
    await pointStep.get('input[placeholder="40001"]').setValue('40001')
    pointStep.findComponent(ElSelect).vm.$emit('update:modelValue', 'f32')
    await settle()
    await click(wrapper, '添加点位')

    expect(mocks.createPoint).toHaveBeenCalledTimes(1)
    expect(mocks.createPoint.mock.calls[0]![0]).toBe('COM1_3')
    expect(mocks.createPoint.mock.calls[0]![1]).toMatchObject({
      id: 'COM1_3_40001',
      name: '电压',
      device_id: 'COM1_3',
      bus: 'COM1',
      protocol: 'modbus_rtu',
      address: '40001',
      address_num: 0,
      function_code: 4,
      slave_id: 3,
      data_type: 'f32',
    })
    await click(wrapper, '下一步')

    const uplink = wrapper.findComponent(WizardStepUplink)
    await uplink.get('input[placeholder="mqtt://127.0.0.1:1883"]').setValue('  mqtts://iot.example:8883  ')
    await uplink.get('input[placeholder="如：gateway/data"]').setValue('  factory/gw1  ')
    uplink.findComponent(ElInputNumber).vm.$emit('update:modelValue', 20)
    await settle()
    await click(wrapper, '下一步')

    const posted = mocks.postConfig.mock.calls[0]![0] as {
      buses: unknown[]
      queue: unknown
      mqtt: Record<string, unknown>
    }
    expect(posted.buses).toEqual([existingBus])
    expect(posted.queue).toEqual({ enabled: true, capacity: 100 })
    expect(posted.mqtt).toEqual({
      enabled: true,
      broker: 'mqtts://iot.example:8883',
      topic: 'factory/gw1',
      publish_interval: 20,
      qos: 1,
      client_id: 'keep-client',
    })

    expect(wrapper.text()).toContain('步骤 5: 验证采集')
    expect(button(wrapper, '完成').attributes('disabled')).toBeDefined()
    await click(wrapper, '执行采集测试')
    expect(mocks.readPointNow).toHaveBeenCalledWith('COM1_3_40001')
    expect(wrapper.text()).toContain('1 个点位全部读取成功')
    expect(button(wrapper, '完成').attributes('disabled')).toBeUndefined()
    await click(wrapper, '完成')
    expect(mocks.success).toHaveBeenCalledWith('接入流程完成：设备与点位已就绪，可到设备清单继续观察采集状态')
    expect(mocks.push).toHaveBeenCalledWith('/devices?tab=devices')
  })
})
