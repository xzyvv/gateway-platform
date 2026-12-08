/**
 * 设备分组 API
 *
 * 路由：
 * - GET    /api/device-groups                  -> listGroups
 * - POST   /api/device-groups                  -> createGroup
 * - PUT    /api/device-groups/:id              -> updateGroup
 * - DELETE /api/device-groups/:id              -> deleteGroup
 * - POST   /api/device-groups/:id/devices      -> addDeviceToGroup
 * - DELETE /api/device-groups/:id/devices/:did -> removeDeviceFromGroup
 *
 * 设备健康评分 / 设备影子 / 资产台账的前端入口已下线（批次 D4），
 * 对应端点仍保留在后端 API 面（`/api/devices/health`、`/api/devices/shadows`、
 * `/api/devices/:id/asset`），前端不再封装。
 *
 * 后端实现：[../../../gateway-api/src/web/api/api_device_ops/]
 * 类型 [./generated/DeviceGroup] 由 ts-rs 生成。
 */
import { request } from '../index'
import type { DeviceGroup } from '../generated/index'

export type { DeviceGroup }

// ============================================================================
// 分组（持久化在 GatewayConfig.device_groups）
// ============================================================================

export interface GroupPayload {
  /** 仅 create 需要；update 不传 */
  id?: string
  name: string
  description: string
  color: string
  device_ids: string[]
}

// render 层统一用下面的 *View 适配函数；raw 版仅在文件内部使用，不对外导出
function listGroups(): Promise<DeviceGroup[]> {
  return request<DeviceGroup[]>({ url: '/api/device-groups', method: 'GET' })
}

function createGroup(payload: GroupPayload): Promise<DeviceGroup> {
  return request<DeviceGroup>({ url: '/api/device-groups', method: 'POST', data: payload })
}

function updateGroup(id: string, payload: Omit<GroupPayload, 'id'>): Promise<DeviceGroup> {
  return request<DeviceGroup>({
    url: `/api/device-groups/${encodeURIComponent(id)}`,
    method: 'PUT',
    data: payload,
  })
}

export function deleteGroup(id: string): Promise<void> {
  return request<void>({ url: `/api/device-groups/${encodeURIComponent(id)}`, method: 'DELETE' })
}

export function addDeviceToGroup(groupId: string, deviceId: string): Promise<void> {
  return request<void>({
    url: `/api/device-groups/${encodeURIComponent(groupId)}/devices`,
    method: 'POST',
    data: { device_id: deviceId },
  })
}

export function removeDeviceFromGroup(groupId: string, deviceId: string): Promise<void> {
  return request<void>({
    url: `/api/device-groups/${encodeURIComponent(groupId)}/devices/${encodeURIComponent(deviceId)}`,
    method: 'DELETE',
  })
}

// ==== VIEW-FRIENDLY 适配层 ====
// 后端 ts-rs 把 u64/i64 映射为 bigint，且字段名为 snake_case。
// View 历史用 camelCase + number 时间戳，这里统一适配，减少 view 改动。

export interface DeviceGroupView {
  id: string
  name: string
  description: string
  color: string
  deviceIds: string[]
  createdAt: number
}

function toGroupView(g: DeviceGroup): DeviceGroupView {
  return {
    id: g.id,
    name: g.name,
    description: g.description,
    color: g.color,
    deviceIds: g.device_ids,
    createdAt: Number(g.created_at),
  }
}

export function listGroupsView(): Promise<DeviceGroupView[]> {
  return listGroups().then((arr) => arr.map(toGroupView))
}

export function createGroupView(payload: GroupPayload): Promise<DeviceGroupView> {
  return createGroup(payload).then(toGroupView)
}

export function updateGroupView(id: string, payload: Omit<GroupPayload, 'id'>): Promise<DeviceGroupView> {
  return updateGroup(id, payload).then(toGroupView)
}

export const presetColors = [
  '#6366f1', '#67c23a', '#e6a23c', '#f56c6c', '#909399',
  '#9c27b0', '#00bcd4', '#ff5722', '#795548', '#3f51b5',
]
