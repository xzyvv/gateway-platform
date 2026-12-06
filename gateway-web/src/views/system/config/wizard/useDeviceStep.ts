/**
 * 部署向导 · 第 2 步（新增设备）的状态与真实接口调用。
 *
 * 设备创建是真实写入：模板必选，成功后拿到设备 id，后续点位步依赖它。
 * 这里持有设备与模板相关的全部响应式状态，页面只把状态透传给子组件渲染。
 *
 * 典型应用场景：部署向导的第 2 步（新增设备）与「就地新建模板」对话框。
 */
import { ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { createDevice, listDevices } from '@/api/acquisition/devices'
import { listTemplates, saveTemplate, type DeviceTemplate } from '@/api/acquisition/templates'
import type { DeviceConfig } from '@/api/types'
import type { DeviceFormModel, NewTemplateForm } from './types'
import { extractErrorReason } from '@/utils/error/errorHandler'

export function useDeviceStep() {
  /** 网关模板库 */
  const templates = ref<DeviceTemplate[]>([])
  /** 已有设备：选择后直接加载其点位，不重复建设备 */
  const devices = ref<DeviceConfig[]>([])
  /** 设备表单值（来源 / 已有设备 / name / slaveId / template） */
  const deviceForm = ref<DeviceFormModel>({
    source: 'create', existingId: '', name: '', slaveId: 1, address: '', template: '',
  })
  /** 已创建设备（点位步依赖它的 id 与地址） */
  const createdDevice = ref<DeviceConfig | null>(null)

  /** 是否展示「新建模板」对话框 */
  const showNewTemplate = ref(false)
  /** 新建模板请求进行中 */
  const savingTemplate = ref(false)
  /** 新建模板的表单值 */
  const newTemplate = ref<NewTemplateForm>({ name: '', protocol: 'modbus', interval: 5 })

  /** 读取模板库；拿不到不阻断，可在第 2 步就地新建模板 */
  async function loadTemplates() {
    try {
      templates.value = await listTemplates()
    } catch {
      // 模板列表拿不到不阻断：可在第 2 步就地新建模板
      templates.value = []
    }
  }

  async function loadDevices() {
    try {
      devices.value = await listDevices()
    } catch {
      devices.value = []
    }
  }

  /** 选择已有设备：同步名称/地址供顶部核对，不修改网关配置。 */
  function chooseExistingDevice(id: string): DeviceConfig | null {
    const device = devices.value.find((item) => item.id === id) ?? null
    createdDevice.value = device
    if (device) {
      deviceForm.value.existingId = device.id
      deviceForm.value.name = device.name
      deviceForm.value.slaveId = device.slave_id ?? (Number(device.address) || 1)
      deviceForm.value.address = device.address ?? ''
      deviceForm.value.template = device.template ?? ''
    }
    return device
  }

  /** 生成设备 id：总线名 + 从站地址归一化后的组合 */
  function makeDeviceId(portName: string, address: string): string {
    const portSlug = portName.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    const addrSlug = address.replace(/[^a-zA-Z0-9]+/g, '_')
    return `${portSlug || 'bus'}_${addrSlug || 'dev'}`
  }

  /** 建设备；成功返回 true */
  async function createDev(bus: { port_name: string; protocol: string } | undefined): Promise<boolean> {
    if (deviceForm.value.source === 'existing') {
      const existing = chooseExistingDevice(deviceForm.value.existingId ?? '')
      if (!existing) {
        ElMessage.warning('请选择一台已有设备')
        return false
      }
      return true
    }
    if (!bus) {
      ElMessage.warning('请先选择总线')
      return false
    }
    const name = deviceForm.value.name.trim()
    if (!name) {
      ElMessage.warning('请填写设备名称')
      return false
    }
    if (!deviceForm.value.template) {
      ElMessage.warning('请选择设备模板：网关要求每台设备绑定模板')
      return false
    }
    const isModbus = bus.protocol.toLowerCase().startsWith('modbus')
    const address = (isModbus ? String(deviceForm.value.slaveId) : deviceForm.value.address?.trim()) || ''
    if (!address) {
      ElMessage.warning('请填写设备地址（表号 / 通信地址）')
      return false
    }
    const payload: DeviceConfig = {
      id: makeDeviceId(bus.port_name, address),
      name,
      template: deviceForm.value.template,
      bus: bus.port_name,
      protocol: bus.protocol,
      address,
      slave_id: isModbus ? deviceForm.value.slaveId : null,
      address_map: null,
      interval: 1,
    }
    // 幂等：创建成功后回退再前进，createdDevice 仍在内存中。
    // 同 id 直接复用，否则重复 POST 会被后端 DUPLICATE_ID 拒绝，用户永远进不了第 3 步。
    const created = createdDevice.value
    if (created && created.id === payload.id) {
      if (created.name !== payload.name || created.template !== payload.template) {
        ElMessage.warning('设备已创建，名称或模板的修改请到「设备管理」中编辑')
      }
      return true
    }
    try {
      createdDevice.value = await createDevice(payload)
      if (!createdDevice.value?.id) createdDevice.value = payload
      ElMessage.success(`已创建设备 ${name}`)
      return true
    } catch (e) {
      const reason = extractErrorReason(e, '创建设备失败')
      // 页面刷新后本地 createdDevice 已丢失，但网关上可能已有同 id 设备。
      // 后端报「已存在」时复用该设备继续，而不是把用户卡在第 2 步。
      if (reason.includes('已存在')) {
        createdDevice.value = payload
        ElMessage.warning('网关中已存在该设备，沿用现有设备继续')
        return true
      }
      ElMessage.error(reason)
      return false
    }
  }

  /** 打开「新建模板」对话框并清空表单 */
  function openNewTemplate() {
    newTemplate.value = { name: '', protocol: 'modbus', interval: 5 }
    showNewTemplate.value = true
  }

  /** 新建设备模板；成功后自动选中该模板 */
  async function saveNewTemplate() {
    const name = newTemplate.value.name.trim()
    if (!name) {
      ElMessage.warning('请填写模板名称')
      return
    }
    if (templates.value.some((t) => t.name === name)) {
      ElMessage.warning(`模板「${name}」已存在，直接在上方选择它即可`)
      return
    }
    savingTemplate.value = true
    try {
      await saveTemplate({
        name,
        // F-01：显式提交 vendor/model（后端已加 serde(default) 兜底，但显式更直观）
        vendor: '',
        model: '',
        protocol: newTemplate.value.protocol,
        default_interval: newTemplate.value.interval,
        points: [],
      })
      await loadTemplates()
      deviceForm.value.template = name
      showNewTemplate.value = false
      ElMessage.success(`已创建模板「${name}」并自动选用，点位可到「点位管理」补充`)
    } catch (e) {
      ElMessage.error(extractErrorReason(e, '创建模板失败'))
    } finally {
      savingTemplate.value = false
    }
  }

  return {
    templates,
    devices,
    deviceForm,
    createdDevice,
    showNewTemplate,
    savingTemplate,
    newTemplate,
    loadTemplates,
    loadDevices,
    chooseExistingDevice,
    createDev,
    openNewTemplate,
    saveNewTemplate,
  }
}
