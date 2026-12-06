/**
 * 部署向导第 2 步（新增设备）的契约。
 *
 * 设备创建是真实写入，且后续点位步依赖返回的设备 id。用例锁住：
 * - 模板必选、名称必填、总线必选三道前置校验都不能少；
 * - 设备 id 由「总线名 + 从站地址」归一化生成，现场据此对号；
 * - 后端未回传 id 时用本地 payload 兜底，避免后续步骤拿到空 id；
 * - 就地新建模板成功后自动选中，重名不重复创建。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const msg = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }))
const createDeviceMock = vi.hoisted(() => vi.fn())
const listDevicesMock = vi.hoisted(() => vi.fn())
const listTemplatesMock = vi.hoisted(() => vi.fn())
const saveTemplateMock = vi.hoisted(() => vi.fn())

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})

vi.mock('@/api/acquisition/devices', () => ({
  createDevice: (...a: unknown[]) => createDeviceMock(...a),
  listDevices: (...a: unknown[]) => listDevicesMock(...a),
}))

vi.mock('@/api/acquisition/templates', () => ({
  listTemplates: (...a: unknown[]) => listTemplatesMock(...a),
  saveTemplate: (...a: unknown[]) => saveTemplateMock(...a),
}))

import { useDeviceStep } from './useDeviceStep'

const bus = { port_name: 'COM-1', protocol: 'modbus_rtu' }

function okDevice(patch: Record<string, unknown> = {}) {
  return { id: 'COM_1_3', name: '电表 A', ...patch }
}

describe('useDeviceStep — 模板加载', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listTemplatesMock.mockResolvedValue([{ name: '三相电表', points: [] }])
  })

  it('读取模板库', async () => {
    const { templates, loadTemplates } = useDeviceStep()
    await loadTemplates()

    expect(templates.value).toHaveLength(1)
    expect(templates.value[0]!.name).toBe('三相电表')
  })

  it('模板库读取失败不阻断，退化为空列表', async () => {
    listTemplatesMock.mockRejectedValue(new Error('boom'))
    const { templates, loadTemplates } = useDeviceStep()
    await loadTemplates()

    expect(templates.value).toEqual([])
  })
})

describe('useDeviceStep — 创建设备', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listTemplatesMock.mockResolvedValue([])
    createDeviceMock.mockResolvedValue(okDevice())
  })

  it('未选择总线时只提示，不写接口', async () => {
    const { deviceForm, createDev } = useDeviceStep()
    deviceForm.value = { name: '电表 A', slaveId: 3, template: '三相电表' }

    expect(await createDev(undefined)).toBe(false)
    expect(msg.warning).toHaveBeenCalledWith('请先选择总线')
    expect(createDeviceMock).not.toHaveBeenCalled()
  })

  it('设备名称为空时拦截', async () => {
    const { deviceForm, createDev } = useDeviceStep()
    deviceForm.value = { name: '   ', slaveId: 1, template: '三相电表' }

    expect(await createDev(bus)).toBe(false)
    expect(msg.warning).toHaveBeenCalledWith('请填写设备名称')
    expect(createDeviceMock).not.toHaveBeenCalled()
  })

  it('未选择模板时拦截（网关要求每台设备绑定模板）', async () => {
    const { deviceForm, createDev } = useDeviceStep()
    deviceForm.value = { name: '电表 A', slaveId: 1, template: '' }

    expect(await createDev(bus)).toBe(false)
    expect(msg.warning).toHaveBeenCalledWith('请选择设备模板：网关要求每台设备绑定模板')
    expect(createDeviceMock).not.toHaveBeenCalled()
  })

  it('成功时生成归一化 id 并提交完整设备配置', async () => {
    const { deviceForm, createDev, createdDevice } = useDeviceStep()
    deviceForm.value = { name: '  电表 A  ', slaveId: 3, template: '三相电表' }

    expect(await createDev(bus)).toBe(true)

    const payload = createDeviceMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({
      id: 'COM_1_3',
      name: '电表 A',
      template: '三相电表',
      bus: 'COM-1',
      protocol: 'modbus_rtu',
      address: '3',
      slave_id: 3,
      interval: 1,
    })
    expect(createdDevice.value).toEqual(okDevice())
    expect(msg.success).toHaveBeenCalledWith('已创建设备 电表 A')
  })

  it('非 Modbus 使用文本设备地址，不再强转成从站数字', async () => {
    const { deviceForm, createDev } = useDeviceStep()
    deviceForm.value = {
      name: 'DLT 电表', slaveId: 1, address: ' 000012345678 ', template: 'DLT645-2007',
    }
    expect(await createDev({ port_name: 'COM2', protocol: 'dlt645' })).toBe(true)
    expect(createDeviceMock.mock.calls[0]![0]).toMatchObject({
      address: '000012345678', slave_id: null, protocol: 'dlt645',
    })
  })

  it('选择已有设备只同步状态，不调用 createDevice', async () => {
    listDevicesMock.mockResolvedValue([{
      id: 'old-dev', name: '旧表', bus: 'COM9', protocol: 'cjt188', address: 'A1', slave_id: null,
    }])
    const { deviceForm, loadDevices, chooseExistingDevice } = useDeviceStep()
    await loadDevices()
    const selected = chooseExistingDevice('old-dev')
    expect(selected).toMatchObject({ id: 'old-dev' })
    expect(deviceForm.value).toMatchObject({ existingId: 'old-dev', address: 'A1' })
    expect(createDeviceMock).not.toHaveBeenCalled()
  })

  it('后端未回传 id 时用本地 payload 兜底，保证后续步骤有 id', async () => {
    createDeviceMock.mockResolvedValue(null)
    const { deviceForm, createDev, createdDevice } = useDeviceStep()
    deviceForm.value = { name: '电表 A', slaveId: 3, template: '三相电表' }

    expect(await createDev(bus)).toBe(true)
    expect(createdDevice.value?.id).toBe('COM_1_3')
    expect(createdDevice.value?.name).toBe('电表 A')
  })

  it('接口失败时带出后端原因并返回 false', async () => {
    createDeviceMock.mockRejectedValue(new Error('id 冲突'))
    const { deviceForm, createDev } = useDeviceStep()
    deviceForm.value = { name: '电表 A', slaveId: 3, template: '三相电表' }

    expect(await createDev(bus)).toBe(false)
    expect(msg.error).toHaveBeenCalledWith('id 冲突')
  })

  it('创建成功后回退再前进不重复 POST：同 id 直接复用，避免后端 DUPLICATE_ID 卡死向导', async () => {
    const { deviceForm, createDev, createdDevice } = useDeviceStep()
    deviceForm.value = { name: '电表 A', slaveId: 3, template: '三相电表' }

    expect(await createDev(bus)).toBe(true)
    expect(await createDev(bus)).toBe(true)

    expect(createDeviceMock).toHaveBeenCalledTimes(1)
    expect(createdDevice.value?.id).toBe('COM_1_3')
  })

  it('刷新后本地状态丢失、后端报「已存在」时复用该设备继续，而不是卡在第 2 步', async () => {
    createDeviceMock.mockRejectedValue(new Error("device id 'COM_1_3' 已存在，请换一个设备名重试"))
    const { deviceForm, createDev, createdDevice } = useDeviceStep()
    deviceForm.value = { name: '电表 A', slaveId: 3, template: '三相电表' }

    expect(await createDev(bus)).toBe(true)
    expect(createdDevice.value).toMatchObject({ id: 'COM_1_3', name: '电表 A', template: '三相电表' })
    expect(msg.error).not.toHaveBeenCalled()
  })
})

describe('useDeviceStep — 就地新建模板', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listTemplatesMock.mockResolvedValue([])
    saveTemplateMock.mockResolvedValue({ status: 'ok' })
  })

  it('打开对话框时重置表单', async () => {
    const { newTemplate, showNewTemplate, openNewTemplate } = useDeviceStep()
    newTemplate.value = { name: '旧值', protocol: 'dlt645', interval: 60 }
    showNewTemplate.value = false

    openNewTemplate()

    expect(showNewTemplate.value).toBe(true)
    expect(newTemplate.value).toEqual({ name: '', protocol: 'modbus', interval: 5 })
  })

  it('模板名为空时拦截', async () => {
    const { newTemplate, saveNewTemplate } = useDeviceStep()
    newTemplate.value = { name: '  ', protocol: 'modbus', interval: 5 }

    await saveNewTemplate()

    expect(msg.warning).toHaveBeenCalledWith('请填写模板名称')
    expect(saveTemplateMock).not.toHaveBeenCalled()
  })

  it('同名模板已存在时不重复创建', async () => {
    listTemplatesMock.mockResolvedValue([{ name: '三相电表', points: [] }])
    const { newTemplate, loadTemplates, saveNewTemplate } = useDeviceStep()
    // 重名判断依赖已在内存里的模板库，先加载再建
    await loadTemplates()
    newTemplate.value = { name: '三相电表', protocol: 'modbus', interval: 5 }

    await saveNewTemplate()

    expect(String(msg.warning.mock.calls[0]![0])).toContain('已存在')
    expect(saveTemplateMock).not.toHaveBeenCalled()
  })

  it('创建成功后自动选中该模板并关闭对话框', async () => {
    const { newTemplate, deviceForm, showNewTemplate, savingTemplate, saveNewTemplate } = useDeviceStep()
    showNewTemplate.value = true
    newTemplate.value = { name: '新模板', protocol: 'dlt645', interval: 30 }

    await saveNewTemplate()

    expect(saveTemplateMock).toHaveBeenCalledWith({
      name: '新模板',
      vendor: '',
      model: '',
      protocol: 'dlt645',
      default_interval: 30,
      points: [],
    })
    expect(deviceForm.value.template).toBe('新模板')
    expect(showNewTemplate.value).toBe(false)
    expect(savingTemplate.value).toBe(false)
    expect(msg.success).toHaveBeenCalled()
  })

  it('创建失败时提示原因并复位 saving', async () => {
    saveTemplateMock.mockRejectedValue(new Error('磁盘只读'))
    const { newTemplate, savingTemplate, saveNewTemplate } = useDeviceStep()
    newTemplate.value = { name: '新模板', protocol: 'modbus', interval: 5 }

    await saveNewTemplate()

    expect(msg.error).toHaveBeenCalledWith('创建模板失败：磁盘只读')
    expect(savingTemplate.value).toBe(false)
  })
})
