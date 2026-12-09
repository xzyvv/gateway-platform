import { request } from '../index'
import type { DeviceConfig } from '../types'

/** 设备列表 */
export function listDevices(): Promise<DeviceConfig[]> {
  return request<DeviceConfig[]>({ url: '/api/devices', method: 'GET' })
}

/** 创建设备 */
export function createDevice(device: DeviceConfig): Promise<DeviceConfig> {
  return request<DeviceConfig>({ url: '/api/devices', method: 'POST', data: device })
}

/** 更新设备 */
export function updateDevice(id: string, device: DeviceConfig): Promise<DeviceConfig> {
  return request<DeviceConfig>({ url: `/api/devices/${id}`, method: 'PUT', data: device })
}

/** 删除设备 */
export function deleteDevice(id: string): Promise<{ status: string }> {
  return request({ url: `/api/devices/${id}`, method: 'DELETE' })
}
