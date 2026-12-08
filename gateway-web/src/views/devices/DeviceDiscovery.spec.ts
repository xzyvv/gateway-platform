import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElButton, ElInput, ElInputNumber, ElMessage } from 'element-plus'

/**
 * 设备发现会把扫描结果批量建成真实设备。错误的总线、从站地址或勾选范围都会写错现场配置，
 * 因此这里保留完整向导与 composable，只 mock 配置、扫描、建档 API 和路由副作用。
 */
const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  postConfig: vi.fn(),
  validateConfigDraft: vi.fn(),
  createDevice: vi.fn(),
  scanBus: vi.fn(),
  routerPush: vi.fn(),
  can: vi.fn(),
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  }
})
vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.routerPush }) }))
vi.mock('@/composables/auth/usePermission', () => ({ usePermission: () => ({ can: mocks.can }) }))
vi.mock('@/api/uplink/config', () => ({
  getConfig: mocks.getConfig,
  postConfig: mocks.postConfig,
  validateConfigDraft: mocks.validateConfigDraft,
}))
vi.mock('@/api/acquisition/devices', () => ({ createDevice: mocks.createDevice }))
vi.mock('@/api/protocolTools/slaveScan', async () => {
  const actual = await vi.importActual<typeof import('@/api/protocolTools/slaveScan')>('@/api/protocolTools/slaveScan')
  return { ...actual, scanBus: mocks.scanBus }
})

import DeviceDiscovery from './DeviceDiscovery.vue'
import DataTable from '@/components/DataTable.vue'
import { onboardingLink } from '@/router/links'
import type { DeviceConfig } from '@/api/types'
import type { SlaveScanResult } from '@/api/protocolTools/types'

interface FoundRow {
  uid: string
  slave_id: number
  protocol: string
  name: string
  id: string
  bus: string
}

async function settle() {
  await flushPromises()
  await nextTick()
}

async function mountPage() {
  const wrapper = mount(DeviceDiscovery)
  await settle()
  return wrapper
}

function button(wrapper: ReturnType<typeof mount>, text: string) {
  const btn = wrapper.findAll('button').find((b) => b.text().trim() === text)
  expect(btn, `找不到按钮「${text}」`).toBeTruthy()
  return btn!
}

function buttonComponent(wrapper: ReturnType<typeof mount>, text: string) {
  const btn = wrapper.findAllComponents(ElButton).find((b) => b.text().trim() === text)
  expect(btn, `找不到按钮组件「${text}」`).toBeTruthy()
  return btn!
}

async function selectBus(wrapper: ReturnType<typeof mount>) {
  await button(wrapper, '选择').trigger('click')
  await settle()
  expect(wrapper.text()).toContain('起始从站地址')
}

async function setRange(wrapper: ReturnType<typeof mount>, start: number, end: number) {
  const inputs = wrapper.findAllComponents(ElInputNumber)
  expect(inputs).toHaveLength(2)
  inputs[0]!.vm.$emit('update:modelValue', start)
  inputs[1]!.vm.$emit('update:modelValue', end)
  await settle()
}

async function prepareScan(wrapper: ReturnType<typeof mount>, start = 10, end = 12) {
  await selectBus(wrapper)
  await setRange(wrapper, start, end)
}

function foundRows(wrapper: ReturnType<typeof mount>) {
  const table = wrapper.findComponent(DataTable)
  expect(table.exists(), '扫描结果应使用表格展示').toBe(true)
  return (table.props() as unknown as { data: FoundRow[] }).data
}

describe('DeviceDiscovery 设备发现', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getConfig.mockReset().mockResolvedValue({
      buses: [{ port_name: 'COM1', protocol: 'modbus', baud_rate: 9600, parity: 'none' }],
    })
    mocks.postConfig.mockReset().mockResolvedValue({ status: 'ok' })
    mocks.validateConfigDraft
      .mockReset()
      .mockResolvedValue({ valid: true, errors: 0, warnings: 0, issues: [] })
    mocks.createDevice.mockReset().mockResolvedValue({})
    mocks.scanBus.mockReset().mockResolvedValue([])
    mocks.can.mockReset().mockReturnValue(true)
  })

  it('按所选总线和起止范围扫描，扫描中显示加载态，结果仅保留有响应从站', async () => {
    let resolveScan!: (rows: SlaveScanResult[]) => void
    mocks.scanBus.mockImplementationOnce(() => new Promise<SlaveScanResult[]>((resolve) => {
      resolveScan = resolve
    }))
    const wrapper = await mountPage()
    await prepareScan(wrapper)
    expect(wrapper.text()).toContain('3 个从站地址将被扫描')

    await button(wrapper, '开始扫描').trigger('click')
    await nextTick()
    expect(mocks.scanBus).toHaveBeenCalledWith('COM1', 10, 12)
    // 扫描可能持续较久，按钮必须立即进入加载态，避免操作员重复下发扫描。
    expect(buttonComponent(wrapper, '开始扫描').props('loading')).toBe(true)
    expect(wrapper.text()).not.toContain('扫描完成：')

    resolveScan([
      { slaveId: 10, responded: true },
      { slaveId: 11, responded: false },
      { slaveId: 12, responded: true },
    ])
    await settle()

    expect(wrapper.text()).toContain('扫描完成：共扫描 3 个地址，发现 2 台设备')
    expect(foundRows(wrapper)).toEqual([
      { uid: 'COM1_10_0', slave_id: 10, protocol: 'modbus', name: 'COM1_slave_10', id: '', bus: 'COM1' },
      { uid: 'COM1_12_1', slave_id: 12, protocol: 'modbus', name: 'COM1_slave_12', id: '', bus: 'COM1' },
    ])
    const renderedNames = wrapper.findAllComponents(ElInput)
      .filter((input) => input.props('placeholder') === '输入设备名称')
      .map((input) => input.props('modelValue'))
    expect(renderedNames).toEqual(['COM1_slave_10', 'COM1_slave_12'])
    expect(ElMessage.success).toHaveBeenCalledWith('扫描完成：发现 2 台设备')
  })

  it('只导入选中设备，行内名称 / ID 与总线从站参数完整进入创建请求', async () => {
    mocks.scanBus.mockResolvedValueOnce([
      { slaveId: 10, responded: true },
      { slaveId: 11, responded: true },
      { slaveId: 12, responded: true },
    ])
    const wrapper = await mountPage()
    await prepareScan(wrapper)
    await button(wrapper, '开始扫描').trigger('click')
    await settle()

    const rows = wrapper.findAll('.el-table__body tr')
    expect(rows).toHaveLength(3)
    // 通过真实复选框选前两台，第三台即使出现在扫描结果里也不能被建档。
    await rows[0]!.find('.el-checkbox__original').setValue(true)
    await rows[1]!.find('.el-checkbox__original').setValue(true)
    const nameInputs = wrapper.findAllComponents(ElInput)
      .filter((input) => input.props('placeholder') === '输入设备名称')
    const idInputs = wrapper.findAllComponents(ElInput)
      .filter((input) => input.props('placeholder') === '设备 ID（留空自动生成）')
    nameInputs[0]!.vm.$emit('update:modelValue', '一号电表')
    idInputs[0]!.vm.$emit('update:modelValue', 'meter-1')
    await settle()

    await button(wrapper, '下一步').trigger('click')
    await settle()
    expect(wrapper.text()).toContain('将导入 2 台设备到配置中')
    await button(wrapper, '确认导入').trigger('click')
    await settle()

    expect(mocks.createDevice).toHaveBeenCalledTimes(2)
    const payloads = mocks.createDevice.mock.calls.map((call) => call[0] as DeviceConfig)
    expect(payloads[0]).toEqual({
      id: 'meter-1', name: '一号电表', template: '', bus: 'COM1',
      protocol: 'modbus', address: '10', slave_id: 10,
    })
    expect(payloads[1]).toEqual({
      id: 'COM1_slave_11', name: 'COM1_slave_11', template: '', bus: 'COM1',
      protocol: 'modbus', address: '11', slave_id: 11,
    })
    expect(payloads.some((device) => device.slave_id === 12)).toBe(false)
    expect(wrapper.text()).toContain('成功导入 2 台设备')
    expect(ElMessage.success).toHaveBeenCalledWith('导入完成：成功 2 台')
  })

  it('扫描失败显示总线语境与后端原因，并停留在范围页允许重试', async () => {
    mocks.scanBus.mockRejectedValueOnce(new Error('bus busy'))
    const wrapper = await mountPage()
    await prepareScan(wrapper)
    await button(wrapper, '开始扫描').trigger('click')
    await settle()

    expect(ElMessage.error).toHaveBeenCalledWith(expect.stringContaining('扫描失败，请检查总线连接'))
    expect(ElMessage.error).toHaveBeenCalledWith(expect.stringContaining('bus busy'))
    expect(buttonComponent(wrapper, '开始扫描').props('loading')).toBe(false)
    expect(wrapper.text()).toContain('起始从站地址')
    expect(wrapper.text()).not.toContain('扫描完成：')
    expect(mocks.createDevice).not.toHaveBeenCalled()
  })

  it('扫描无响应设备时给出检查建议，不能进入空设备导入', async () => {
    mocks.scanBus.mockResolvedValueOnce([{ slaveId: 10, responded: false }])
    const wrapper = await mountPage()
    await prepareScan(wrapper, 10, 10)
    await button(wrapper, '开始扫描').trigger('click')
    await settle()

    expect(wrapper.text()).toContain('扫描完成：共扫描 1 个地址，发现 0 台设备')
    expect(wrapper.text()).toContain('未发现任何设备，请检查总线连接或扫描范围')
    expect(wrapper.findAll('button').some((b) => b.text().trim() === '下一步')).toBe(false)
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
    expect(mocks.createDevice).not.toHaveBeenCalled()
  })

  it('发现结果可一键带进接入工作台接着配点位，预填走一次性键且不等于建档', async () => {
    // 现场风险：原来只能批量导入建出空设备，点位还得自己去设备清单里找那台设备再配；
    // 预填必须走 onb_* 一次性键，不能占用会话键 bus / device。
    mocks.scanBus.mockResolvedValueOnce([{ slaveId: 10, responded: true }])
    const wrapper = await mountPage()
    await prepareScan(wrapper, 10, 10)
    await button(wrapper, '开始扫描').trigger('click')
    await settle()

    await button(wrapper, '去配点位').trigger('click')
    await settle()

    expect(mocks.routerPush).toHaveBeenCalledWith(
      onboardingLink({ bus: 'COM1', slaveId: 10, name: 'COM1_slave_10' }),
    )
    // 只是带参数过去，设备仍由工作台那一份表单创建
    expect(mocks.createDevice).not.toHaveBeenCalled()
  })

  it('没有 device.write 时不给「去配点位」入口的可用态，避免点了才知道没权限', async () => {
    mocks.can.mockReturnValue(false)
    mocks.scanBus.mockResolvedValueOnce([{ slaveId: 10, responded: true }])
    const wrapper = await mountPage()
    await prepareScan(wrapper, 10, 10)
    await button(wrapper, '开始扫描').trigger('click')
    await settle()

    const entry = button(wrapper, '去配点位')
    expect(entry.attributes('disabled')).toBeDefined()
    await entry.trigger('click')
    await settle()
    expect(mocks.routerPush).not.toHaveBeenCalled()
  })
})
