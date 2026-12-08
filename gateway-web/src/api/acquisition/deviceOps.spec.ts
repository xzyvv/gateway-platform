import { describe, it, expect, vi, beforeEach } from 'vitest'

// request 经 vi.hoisted 提前声明，供 vi.mock 工厂引用（工厂会被提升到 import 之前）
const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }))
vi.mock('../index', () => ({ request: requestMock }))

import {
  listGroupsView,
  createGroupView,
  updateGroupView,
  deleteGroup,
  addDeviceToGroup,
  removeDeviceFromGroup,
  presetColors,
} from './deviceOps'
import type { DeviceGroup } from '../generated/index'

interface RequestConfig {
  url: string
  method: string
  data?: unknown
}

function firstCallConfig(): RequestConfig {
  return requestMock.mock.calls[0]![0] as RequestConfig
}

function groupRow(patch: Partial<DeviceGroup> = {}): DeviceGroup {
  return {
    id: 'g1',
    name: '一组',
    description: '描述',
    color: '#6366f1',
    device_ids: ['dev-1'],
    created_at: 1700000000000n,
    ...patch,
  }
}

describe('deviceOps 设备运维契约：分组', () => {
  // 重置 mock 必须用花括号块：mockReset() 的返回值就是 mock 本身，箭头简写会把它
  // 交给 Vitest 5 当作 beforeEach 的「清理回调」，用例结束后再调一次 mock，
  // 残留的 mockRejectedValue 会在清理阶段抛出未处理的 rejection，把用例判红。
  beforeEach(() => {
    requestMock.mockReset()
  })

  // 锁定列表契约：分组集合走 GET /api/device-groups（不是 /api/devices/groups）
  it('分组列表走 GET /api/device-groups，并转换为 camelCase 视图', async () => {
    requestMock.mockResolvedValue([groupRow()])

    const rows = await listGroupsView()

    const cfg = firstCallConfig()
    expect(cfg.method).toBe('GET')
    expect(cfg.url).toBe('/api/device-groups')
    // snake_case → camelCase + bigint 时间戳 → number
    expect(rows[0]).toEqual({
      id: 'g1',
      name: '一组',
      description: '描述',
      color: '#6366f1',
      deviceIds: ['dev-1'],
      createdAt: 1700000000000,
    })
  })

  // 锁定创建契约：POST 同路径，请求体原样透传（含可选 id）
  it('创建分组走 POST /api/device-groups，请求体原样透传', async () => {
    requestMock.mockResolvedValue(groupRow())

    await createGroupView({ id: 'g1', name: '一组', description: '描述', color: '#6366f1', device_ids: ['dev-1'] })

    const cfg = firstCallConfig()
    expect(cfg.method).toBe('POST')
    expect(cfg.url).toBe('/api/device-groups')
    expect(cfg.data).toEqual({
      id: 'g1',
      name: '一组',
      description: '描述',
      color: '#6366f1',
      device_ids: ['dev-1'],
    })
  })

  // 锁定更新契约：PUT /api/device-groups/:id，请求体不含 id（id 只走路径）
  it('更新分组走 PUT /api/device-groups/:id，请求体不含 id', async () => {
    requestMock.mockResolvedValue(groupRow({ name: '新组名' }))

    await updateGroupView('g1', { name: '新组名', description: '描述', color: '#67c23a', device_ids: [] })

    const cfg = firstCallConfig()
    expect(cfg.method).toBe('PUT')
    expect(cfg.url).toBe('/api/device-groups/g1')
    expect(cfg.data).toEqual({ name: '新组名', description: '描述', color: '#67c23a', device_ids: [] })
    expect((cfg.data as Record<string, unknown>).id).toBeUndefined()
  })

  // 锁定 id 编码契约：含特殊字符的分组 id 必须 URL 编码，避免拼出非法路径
  it('分组 id 做 URL 编码', async () => {
    requestMock.mockResolvedValue(groupRow())

    await updateGroupView('a/b', { name: 'x', description: '', color: '#000', device_ids: [] })

    expect(firstCallConfig().url).toBe('/api/device-groups/a%2Fb')
  })

  // 锁定删除契约：DELETE /api/device-groups/:id
  it('删除分组走 DELETE /api/device-groups/:id', async () => {
    requestMock.mockResolvedValue(undefined)

    await deleteGroup('g1')

    const cfg = firstCallConfig()
    expect(cfg.method).toBe('DELETE')
    expect(cfg.url).toBe('/api/device-groups/g1')
  })

  // 锁定成员增删契约：POST .../devices 带 { device_id }；DELETE .../devices/:did 不带 body
  it('添加/移除分组成员：POST 与 DELETE 的路径与请求体形状', async () => {
    requestMock.mockResolvedValue(undefined)

    await addDeviceToGroup('g1', 'dev-1')
    let cfg = firstCallConfig()
    expect(cfg.method).toBe('POST')
    expect(cfg.url).toBe('/api/device-groups/g1/devices')
    expect(cfg.data).toEqual({ device_id: 'dev-1' })

    requestMock.mockReset()
    requestMock.mockResolvedValue(undefined)
    await removeDeviceFromGroup('g1', 'dev-1')
    cfg = firstCallConfig()
    expect(cfg.method).toBe('DELETE')
    expect(cfg.url).toBe('/api/device-groups/g1/devices/dev-1')
    expect(cfg.data).toBeUndefined()
  })
})

describe('deviceOps 常量', () => {
  it('预置颜色非空且格式正确', () => {
    expect(presetColors.length).toBeGreaterThan(0)
    presetColors.forEach((c) => expect(c).toMatch(/^#[0-9a-fA-F]{6}$/))
  })
})
