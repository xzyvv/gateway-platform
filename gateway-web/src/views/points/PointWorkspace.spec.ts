import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import PointWorkspace from './PointWorkspace.vue'
import PointBatchDrawer from './batch/PointBatchDrawer.vue'
import DataTable from '@/components/DataTable.vue'
import { resetProtocolCapsCache } from '@/composables/acquisition/useProtocolCaps'
import type { DeviceConfig, PointConfig } from '@/api/types'

const mocks = vi.hoisted(() => ({
  listDevices: vi.fn(),
  listPoints: vi.fn(),
  createPoint: vi.fn(),
  updatePoint: vi.fn(),
  deletePoint: vi.fn(),
  restorePoint: vi.fn(),
  exportPoints: vi.fn(),
  getPointAddressIndex: vi.fn(),
  batchEditPoints: vi.fn(),
  readPointNow: vi.fn(),
  fetchPointQualities: vi.fn(),
  getConfig: vi.fn(),
  listProtocolCapabilities: vi.fn(),
  confirmAction: vi.fn(async () => true),
  confirmDelete: vi.fn(async () => true),
  nextStep: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  errorAction: vi.fn(),
  can: vi.fn((_perm?: string) => true),
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/devices', query: {} }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/api/acquisition/devices', () => ({
  listDevices: (...args: unknown[]) => mocks.listDevices(...args),
}))
vi.mock('@/api/acquisition/points', () => ({
  listPoints: (...args: unknown[]) => mocks.listPoints(...args),
  createPoint: (...args: unknown[]) => mocks.createPoint(...args),
  updatePoint: (...args: unknown[]) => mocks.updatePoint(...args),
  deletePoint: (...args: unknown[]) => mocks.deletePoint(...args),
  restorePoint: (...args: unknown[]) => mocks.restorePoint(...args),
  exportPoints: (...args: unknown[]) => mocks.exportPoints(...args),
  getPointAddressIndex: (...args: unknown[]) => mocks.getPointAddressIndex(...args),
  batchEditPoints: (...args: unknown[]) => mocks.batchEditPoints(...args),
  readPointNow: (...args: unknown[]) => mocks.readPointNow(...args),
}))
vi.mock('@/composables/data/usePointQuality', () => ({
  fetchPointQualities: (...args: unknown[]) => mocks.fetchPointQualities(...args),
}))
vi.mock('@/api/uplink/config', () => ({
  getConfig: (...args: unknown[]) => mocks.getConfig(...args),
}))
vi.mock('@/api/acquisition/protocols', () => ({
  listProtocolCapabilities: (...args: unknown[]) => mocks.listProtocolCapabilities(...args),
}))
vi.mock('@/utils/ui/confirm', () => ({
  confirmAction: () => mocks.confirmAction(),
  confirmDelete: () => mocks.confirmDelete(),
}))
vi.mock('@/utils/ui/nextStepNotification', () => ({
  showNextStepNotification: (...args: unknown[]) => mocks.nextStep(...args),
}))
vi.mock('@/utils/ui/feedbackMessage', () => ({
  ElMessage: {
    success: (...args: unknown[]) => mocks.success(...args),
    warning: (...args: unknown[]) => mocks.warning(...args),
    error: (...args: unknown[]) => mocks.error(...args),
    info: (...args: unknown[]) => mocks.info(...args),
    errorAction: (...args: unknown[]) => mocks.errorAction(...args),
  },
}))
vi.mock('@/composables/auth/usePermission', () => ({
  usePermission: () => ({ can: mocks.can }),
}))
// 扫描面板与批量面板体量较大且各自有 spec：
// 这里只验证「入口显隐 + 事件接线 + 传参」，不在本文件重测它们内部行为
vi.mock('./batch/PointBatchDrawer.vue', () => ({
  default: {
    name: 'PointBatchDrawer',
    props: ['modelValue', 'initialSegment', 'points', 'devices', 'selectedDevice', 'selectedDeviceName'],
    emits: ['update:modelValue', 'submitted', 'imported', 'repaired'],
    template: '<div class="batch-hub-stub" />',
  },
}))
vi.mock('@/components/wizard/WizardScanPanel.vue', () => ({
  default: {
    name: 'WizardScanPanel',
    props: ['device', 'points', 'scanSupported'],
    emits: ['close', 'created'],
    template: '<div class="scan-panel-stub" />',
  },
}))

const device: DeviceConfig = {
  id: 'dev1',
  name: '电表 A',
  bus: 'COM1',
  protocol: 'modbus',
  address: '3',
  slave_id: 3,
  template: '三相电表',
  address_map: null,
  interval: 5,
} as unknown as DeviceConfig

const otherDevice = { ...device, id: 'dev2', name: '旧电表', bus: 'COM2' } as unknown as DeviceConfig

const savedPoint = {
  id: 'dev1_40001',
  name: '电压',
  device_id: 'dev1',
  bus: 'COM1',
  protocol: 'modbus',
  address: '40001',
  address_num: 0,
  function_code: 4,
  slave_id: 3,
  data_type: 'f32',
  interval: 5,
} as unknown as PointConfig

const wrappers: VueWrapper[] = []

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

function mountWorkspace(props: Record<string, unknown> = {}) {
  const wrapper = mount(PointWorkspace, {
    props: { deviceId: 'dev1', deviceName: '电表 A', ...props },
    attachTo: document.body,
  })
  wrappers.push(wrapper)
  return wrapper
}

/** 弹窗 / 抽屉内容 teleport 到 body：统一按文档树找按钮 */
function buttons(text: string): HTMLElement[] {
  return Array.from(document.body.querySelectorAll('button'))
    .filter((el) => el.textContent?.trim() === text)
}

function input(placeholder: string): HTMLInputElement {
  const el = document.body.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)
  if (!el) throw new Error(`未找到输入框：${placeholder}`)
  return el
}

function hasInput(placeholder: string): boolean {
  return !!document.body.querySelector(`input[placeholder="${placeholder}"]`)
}

/** 与 VTU 的 setValue 同口径：写值后派发 input 事件 */
async function setInput(placeholder: string, value: string): Promise<void> {
  const el = input(placeholder)
  el.value = value
  el.dispatchEvent(new Event('input'))
  await nextTick()
}

beforeEach(() => {
  vi.clearAllMocks()
  resetProtocolCapsCache()
  mocks.can.mockImplementation(() => true)
  mocks.listDevices.mockResolvedValue([otherDevice, device])
  mocks.listPoints.mockResolvedValue([])
  mocks.fetchPointQualities.mockResolvedValue([])
  mocks.getConfig.mockResolvedValue({ buses: [], mqtt: { enabled: true, publish_interval: 60 } })
  mocks.exportPoints.mockResolvedValue({ points: [], total: 0 })
  mocks.getPointAddressIndex.mockResolvedValue({ points: [], total: 0 })
  mocks.listProtocolCapabilities.mockResolvedValue([
    { name: 'modbus', capabilities: { supports_register_scan: true } },
  ] as never)
  mocks.createPoint.mockImplementation(async (_id: string, payload: PointConfig) => payload)
  mocks.updatePoint.mockImplementation(async (_id: string, payload: PointConfig) => payload)
  mocks.readPointNow.mockResolvedValue({ status: 'ok', value: 230.5, quality: 'good' })
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  // 弹窗 / 抽屉内容挂在 body 上：逐条清理，避免上一条用例的 DOM 影响下一条
  document.body.innerHTML = ''
})

describe('PointWorkspace — 目标设备与就绪判定', () => {
  it('宿主传入设备列表并关闭自带清单时，不再自拉设备/点位（打开表单不额外发请求）', async () => {
    const wrapper = mountWorkspace({ devices: [device], mode: 'form-only' })
    await settle()

    expect(mocks.listDevices).not.toHaveBeenCalled()
    expect(mocks.listPoints).not.toHaveBeenCalled()
    // 表单照常就绪，并继承宿主设备（总线 / 协议来自 device 列表）
    expect((wrapper.vm as unknown as { ready: boolean }).ready).toBe(true)
  })

  it('按目标设备拉点位并打开空白表单，不会被默认选中的第一台设备带偏', async () => {
    // 现场风险：usePoints 挂载时会默认选中第一台设备，表单会继承到别的设备的总线与协议。
    mountWorkspace()
    await settle()

    expect(mocks.listPoints).toHaveBeenCalledWith('dev1')
    expect(hasInput('如: temp_01')).toBe(true)
    // 总线与协议继承自目标设备
    const busInherited = Array.from(document.body.querySelectorAll('input'))
      .some((item) => item.value === 'COM1')
    expect(busInherited, '表单应继承目标设备的总线').toBe(true)
  })

  it('目标设备不在列表且宿主没给快照时报错，不让表单继承空总线', async () => {
    mocks.listDevices.mockResolvedValue([otherDevice])
    const wrapper = mountWorkspace()
    await settle()

    expect(wrapper.text()).toContain('设备列表中未找到设备')
    expect(hasInput('如: temp_01')).toBe(false)
  })

  it('宿主给了刚建好的设备快照时以快照补齐列表，仍能进入录入态', async () => {
    // 现场风险：设备刚保存时列表接口还没返回它，直接判错会让用户永远配不了点位。
    mocks.listDevices.mockResolvedValue([otherDevice])
    const wrapper = mountWorkspace({ device })
    await settle()

    expect(wrapper.text()).not.toContain('设备列表中未找到设备')
    expect(hasInput('如: temp_01')).toBe(true)
  })
})

describe('PointWorkspace — 已有点位与行内动作', () => {
  it('展示已有点位并提供读一次 / 编辑 / 删除', async () => {
    mocks.listPoints.mockResolvedValue([savedPoint])
    const wrapper = mountWorkspace()
    await settle()

    const table = wrapper.findComponent(DataTable)
    expect(table.props('data' as never)).toEqual([savedPoint])
    for (const text of ['读一次', '编辑', '删除']) {
      expect(buttons(text).length, `应存在行内动作「${text}」`).toBeGreaterThan(0)
    }

    buttons('读一次')[0]!.click()
    await settle()
    expect(mocks.readPointNow).toHaveBeenCalledWith('dev1_40001')
  })

  it('行内编辑把该行灌进同一个表单体，主按钮换成「保存修改」', async () => {
    mocks.listPoints.mockResolvedValue([savedPoint])
    mountWorkspace()
    await settle()

    buttons('编辑')[0]!.click()
    await settle()
    expect(buttons('保存修改').length).toBe(1)
    expect(buttons('取消编辑').length).toBe(1)

    buttons('取消编辑')[0]!.click()
    await settle()
    expect(buttons('创建点位').length).toBe(1)
    expect(mocks.updatePoint).not.toHaveBeenCalled()
  })

  it('行内删除走软删除并重拉清单', async () => {
    mocks.listPoints.mockResolvedValue([savedPoint])
    mountWorkspace()
    await settle()

    buttons('删除')[0]!.click()
    await settle()
    expect(mocks.deletePoint).toHaveBeenCalledWith('dev1_40001')
  })
})

describe('PointWorkspace — 能力入口', () => {
  it('建点态只露一个「批量」入口，编辑态收起避免误以为在批量建点', async () => {
    mocks.listPoints.mockResolvedValue([savedPoint])
    mountWorkspace()
    await settle()

    // R10：粘贴 / 序列 / CSV / 克隆 / 查找替换 / 偏移 / 表计修复收敛为单一入口，
    // 入口只按「批量」一个按钮出现，不再散成四五个按钮
    expect(buttons('批量').length).toBe(1)
    expect(buttons('批量粘贴 / 表格录入').length).toBe(0)
    expect(buttons('从其他设备复制点位').length).toBe(0)
    expect(buttons('导入点位').length).toBe(0)

    buttons('编辑')[0]!.click()
    await settle()
    expect(buttons('批量').length).toBe(0)
  })

  it('批量面板带上目标设备与已有点位，提交 / 导入 / 修复后重拉清单', async () => {
    mocks.listPoints.mockResolvedValue([savedPoint])
    const wrapper = mountWorkspace()
    await settle()

    buttons('批量')[0]!.click()
    await settle()
    const hub = wrapper.findComponent(PointBatchDrawer)
    expect(hub.props('modelValue')).toBe(true)
    expect(hub.props('selectedDevice')).toBe('dev1')
    expect(hub.props('points')).toEqual([savedPoint])

    mocks.listPoints.mockClear()
    await hub.vm.$emit('submitted')
    await settle()
    expect(mocks.listPoints).toHaveBeenCalled()
  })

  it('协议支持寄存器扫描时露出入口，不支持 / 元数据失败时只说明原因', async () => {
    mountWorkspace()
    await settle()
    expect(buttons('扫描地址并批量建点位').length).toBe(1)

    resetProtocolCapsCache()
    mocks.listProtocolCapabilities.mockResolvedValue([
      { name: 'modbus', capabilities: { supports_register_scan: false } },
    ] as never)
    const unsupported = mountWorkspace()
    await settle()
    expect(buttons('扫描地址并批量建点位').length).toBe(0)
    expect(unsupported.text()).toContain('不支持寄存器扫描')

    resetProtocolCapsCache()
    mocks.listProtocolCapabilities.mockRejectedValue(new Error('network down'))
    const failed = mountWorkspace()
    await settle()
    expect(buttons('扫描地址并批量建点位').length).toBe(0)
    expect(failed.text()).toContain('协议能力元数据加载失败')
  })

  it('扫描批量建点位后按网关实际结果反馈：缺项必须点名', async () => {
    const wrapper = mountWorkspace()
    await settle()
    buttons('扫描地址并批量建点位')[0]!.click()
    await settle()

    const panel = wrapper.findComponent({ name: 'WizardScanPanel' })
    const drafts = [{ id: 'dev1_0' }, { id: 'dev1_10' }] as PointConfig[]
    mocks.listPoints.mockResolvedValue([
      { id: 'dev1_0' }, { id: 'dev1_10' },
    ] as unknown as PointConfig[])
    panel.vm.$emit('created', drafts)
    await settle()
    expect(mocks.success).toHaveBeenCalledWith(expect.stringContaining('批量创建 2 个点位'))

    mocks.listPoints.mockResolvedValue([{ id: 'dev1_0' }] as unknown as PointConfig[])
    panel.vm.$emit('created', drafts)
    await settle()
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('成功 1 个，失败 1 个'))
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('dev1_10'))
  })

  it('宿主已有同级入口时关掉工作区自带的清单与能力入口（点位清单形态）', async () => {
    mocks.listPoints.mockResolvedValue([savedPoint])
    const wrapper = mountWorkspace({ mode: 'form-only' })
    await settle()

    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
    expect(buttons('批量粘贴 / 表格录入').length).toBe(0)
    expect(hasInput('如: temp_01')).toBe(true)
  })
})

describe('PointWorkspace — 权限、保存与守卫', () => {
  it('没有点位写权限时只展示已有点位，不渲染录入表单与写入口', async () => {
    mocks.can.mockImplementation((perm?: string) => perm !== 'point.write')
    mocks.listPoints.mockResolvedValue([savedPoint])
    const wrapper = mountWorkspace()
    await settle()

    expect(wrapper.text()).toContain('当前凭证没有点位写权限')
    expect(hasInput('如: temp_01')).toBe(false)
    expect(buttons('批量粘贴 / 表格录入').length).toBe(0)
    expect(buttons('删除').length).toBe(0)
  })

  it('保存成功后回到空白表单继续录入，并上抛 saved / points-changed', async () => {
    const wrapper = mountWorkspace()
    await settle()

    await setInput('如: temp_01', 'dev1_40001')
    await setInput('如: 温度传感器', '电压')
    buttons('创建点位')[0]!.click()
    await settle()

    expect(mocks.createPoint).toHaveBeenCalledTimes(1)
    expect(mocks.createPoint.mock.calls[0]![0]).toBe('dev1')
    expect(wrapper.emitted('saved')).toHaveLength(1)
    expect(wrapper.emitted('points-changed')).toHaveLength(1)
    expect(mocks.nextStep).toHaveBeenCalled()
    // 继续录入：按钮仍是「创建点位」，表单回到空白
    expect(buttons('创建点位').length).toBe(1)
  })

  it('必填项由同一套校验拦截，不发创建请求', async () => {
    mountWorkspace()
    await settle()

    buttons('创建点位')[0]!.click()
    await settle()
    expect(mocks.createPoint).not.toHaveBeenCalled()
  })

  it('宿主选择保存后不继续录入时（点位清单形态）只上抛事件', async () => {
    const wrapper = mountWorkspace({ shell: 'surface', continueAfterSave: false })
    await settle()

    await setInput('如: temp_01', 'dev1_40001')
    await setInput('如: 温度传感器', '电压')
    buttons('创建')[0]!.click()
    await settle()

    expect(mocks.createPoint).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('points-changed')).toHaveLength(1)
  })

  it('有未保存修改时 confirmClose 先确认，用户不同意就不放行', async () => {
    const wrapper = mountWorkspace()
    await settle()

    await setInput('如: 温度传感器', '电压')
    const vm = wrapper.vm as unknown as { confirmClose: () => Promise<boolean> }
    await expect(vm.confirmClose()).resolves.toBe(true)
    expect(mocks.confirmAction).toHaveBeenCalled()

    // 上一次确认已把当前内容当作新基线：必须再次改动才会重新询问
    await setInput('如: 温度传感器', '电压2')
    mocks.confirmAction.mockResolvedValueOnce(false)
    await expect(vm.confirmClose()).resolves.toBe(false)
  })

  it('surface 形态给出本场景按钮文案，次按钮确认后上抛 close', async () => {
    const wrapper = mountWorkspace({
      shell: 'surface',
      title: '配置点位 · 电表 A',
      submitLabel: '保存并继续',
      closeLabel: '完成',
    })
    await settle()

    expect(buttons('保存并继续').length).toBe(1)
    buttons('完成')[0]!.click()
    await settle()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
