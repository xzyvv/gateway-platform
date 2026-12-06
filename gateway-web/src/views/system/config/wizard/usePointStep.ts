/**
 * 部署向导 · 第 3 步（配置点位）的状态与真实接口调用。
 *
 * 点位列表来自真实设备点位接口，手动补录的点位也是真实写入。
 * 这里持有点位相关的全部响应式状态，页面只把状态透传给子组件渲染。
 *
 * 典型应用场景：部署向导的第 3 步（配置点位）。
 */
import { ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { createPoint, listPoints } from '@/api/acquisition/points'
import {
  modbusAddressOf,
  parseModbusAddress,
} from '@/composables/devices/usePoints/modbusAddress'
import type { PointConfig } from '@/api/types'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import type { ManualPointForm } from './types'
import { extractErrorReason } from '@/utils/error/errorHandler'
import {
  meterDataIdError,
  meterProtocolOf,
  normalizeMeterDataId,
} from '@/utils/device/protocolPointAddress'

export function usePointStep() {
  /** 已创建设备的点位列表 */
  const points = ref<PointConfig[]>([])
  /** 点位列表加载中 */
  const loadingPoints = ref(false)
  /** 手动补录点位的表单值 */
  const manual = ref<ManualPointForm>({ name: '', address: '', dataId: '', dataType: 'i16' })
  /** 添加点位请求进行中 */
  const addingPoint = ref(false)

  /** 读取指定设备的点位列表 */
  async function loadPoints(deviceId: string | undefined) {
    if (!deviceId) return
    loadingPoints.value = true
    try {
      points.value = await listPoints(deviceId)
    } catch {
      points.value = []
    } finally {
      loadingPoints.value = false
    }
  }

  /** 手动补录一个点位（真实写入） */
  async function addPoint(
    device: { id: string; address?: string | null } | null,
    bus: { port_name: string; protocol: string; variant?: string | null } | undefined,
    slaveId: number,
  ) {
    if (!device || !bus) return
    if (!manual.value.name.trim()) {
      ElMessage.warning('请填写点位名称')
      return
    }
    const isModbus = bus.protocol.toLowerCase().startsWith('modbus')
    const meter = meterProtocolOf(bus.protocol)
    let address = manual.value.address.trim()
    let dataId: string | null = null
    let parsed: ReturnType<typeof parseModbusAddress> = null

    if (meter) {
      // 表计设备地址属于 DeviceConfig；点位 address 仅作兼容展示，不承载 DI。
      address = (device.address ?? '').trim()
      const diError = meterDataIdError(bus.protocol, manual.value.dataId, bus.variant)
      if (!address) {
        ElMessage.warning('设备通信地址缺失，请返回上一步核对设备')
        return
      }
      if (diError) {
        ElMessage.warning(diError)
        return
      }
      dataId = normalizeMeterDataId(manual.value.dataId).toUpperCase()
    } else if (!address) {
      ElMessage.warning(isModbus ? '请填写 5 位 Modbus 地址' : '请填写数据标识 / 软元件地址')
      return
    }

    if (isModbus) {
      parsed = parseModbusAddress(address)
      if (!parsed) {
        ElMessage.warning('请填写 5 位 Modbus 地址，如 40001（区段首位 + 1 基序号）')
        return
      }
      // 规范化回 5 位串：用户输入 0 号地址时会被 clamp 成 1，回显要与实际寻址一致
      address = modbusAddressOf(parsed.functionCode, parsed.addressNum)
    }
    // 同一设备可有多个 DI；仅用设备通信地址会让所有点位 ID 冲突。
    const identity = meter ? dataId! : address
    addingPoint.value = true
    try {
      await createPoint(device.id, {
        ...defaultPointConfig({
          id: `${device.id}_${identity}`,
          name: manual.value.name.trim(),
          device_id: device.id,
          bus: bus.port_name,
          protocol: bus.protocol,
          address,
          data_id: dataId,
          slave_id: isModbus ? slaveId : null,
          address_num: parsed?.addressNum ?? null,
          function_code: parsed?.functionCode ?? null,
          data_type: manual.value.dataType,
        }),
      })
      ElMessage.success('点位已添加')
      manual.value = { name: '', address: '', dataId: '', dataType: 'i16' }
      await loadPoints(device.id)
    } catch (e) {
      ElMessage.error(extractErrorReason(e, '添加点位失败'))
    } finally {
      addingPoint.value = false
    }
  }

  return {
    points,
    loadingPoints,
    manual,
    addingPoint,
    loadPoints,
    addPoint,
  }
}
