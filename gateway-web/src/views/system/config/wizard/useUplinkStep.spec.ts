/**
 * 部署向导第 4 步（上行转发）的契约。
 *
 * 本步只写 MQTT 主通道，保存是「读全量配置 → 改 mqtt 分节 → 整份回写」。
 * 用例锁住：
 * - 读取时把后端 snake_case 正确映射到表单；读取失败不阻断手填；
 * - 启用状态下 Broker / 主题必填，关闭状态允许留空；
 * - 保存只改 mqtt 的 5 个字段，配置里的其它分节原样保留；
 * - 保存失败要带出后端原因并返回 false（向导据此不进入下一步）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const msg = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }))
const getConfigMock = vi.hoisted(() => vi.fn())
const postConfigMock = vi.hoisted(() => vi.fn())

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: msg }
})

vi.mock('@/api/uplink/config', () => ({
  getConfig: (...a: unknown[]) => getConfigMock(...a),
  postConfig: (...a: unknown[]) => postConfigMock(...a),
}))

import { useUplinkStep } from './useUplinkStep'

describe('useUplinkStep — 读取 MQTT 配置', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockResolvedValue({
      mqtt: {
        enabled: false,
        broker: 'mqtt://broker.local',
        topic: 'gw/uplink',
        publish_interval: 30,
        qos: 2,
      },
    })
  })

  it('把后端 mqtt 分节映射到表单（publish_interval → publishInterval）', async () => {
    const { uplinkForm, loadUplink } = useUplinkStep()
    await loadUplink()

    expect(uplinkForm.value).toEqual({
      enabled: false,
      broker: 'mqtt://broker.local',
      topic: 'gw/uplink',
      publishInterval: 30,
      qos: 2,
    })
  })

  it('配置里没有 mqtt 时保留默认表单', async () => {
    getConfigMock.mockResolvedValue({})
    const { uplinkForm, loadUplink } = useUplinkStep()
    await loadUplink()

    expect(uplinkForm.value).toEqual({
      enabled: true,
      broker: '',
      topic: '',
      publishInterval: 5,
      qos: 1,
    })
  })

  it('读取失败不阻断，保留当前表单值', async () => {
    getConfigMock.mockRejectedValue(new Error('offline'))
    const { uplinkForm, loadUplink } = useUplinkStep()
    uplinkForm.value.broker = '手填地址'

    await expect(loadUplink()).resolves.toBeUndefined()
    expect(uplinkForm.value.broker).toBe('手填地址')
  })
})

describe('useUplinkStep — 保存上行配置', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockResolvedValue({
      buses: [{ port_name: 'COM1' }],
      mqtt: { token: 'keep-me', broker: 'old' },
    })
    postConfigMock.mockResolvedValue({ status: 'ok' })
  })

  it('启用状态下 Broker 为空时拦截', async () => {
    const { uplinkForm, saveUplink } = useUplinkStep()
    uplinkForm.value = { enabled: true, broker: '  ', topic: 'gw/up', publishInterval: 5, qos: 1 }

    expect(await saveUplink()).toBe(false)
    expect(msg.warning).toHaveBeenCalledWith('请填写 MQTT Broker 地址')
    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('启用状态下主题为空时拦截', async () => {
    const { uplinkForm, saveUplink } = useUplinkStep()
    uplinkForm.value = { enabled: true, broker: 'mqtt://b', topic: '  ', publishInterval: 5, qos: 1 }

    expect(await saveUplink()).toBe(false)
    expect(msg.warning).toHaveBeenCalledWith('请填写上报主题')
    expect(postConfigMock).not.toHaveBeenCalled()
  })

  it('保存成功：只改 mqtt 的 5 个字段，其余配置分节原样保留', async () => {
    const { uplinkForm, saveUplink } = useUplinkStep()
    uplinkForm.value = {
      enabled: true,
      broker: '  mqtt://new-broker  ',
      topic: '  gw/new  ',
      publishInterval: 10,
      qos: 2,
    }

    expect(await saveUplink()).toBe(true)

    const posted = postConfigMock.mock.calls[0]![0] as {
      buses: unknown[]
      mqtt: Record<string, unknown>
    }
    expect(posted.buses).toEqual([{ port_name: 'COM1' }])
    expect(posted.mqtt).toEqual({
      token: 'keep-me',
      broker: 'mqtt://new-broker',
      topic: 'gw/new',
      enabled: true,
      publish_interval: 10,
      qos: 2,
    })
    expect(msg.success).toHaveBeenCalledWith('上行转发配置已保存')
  })

  it('关闭上行时允许 Broker / 主题留空', async () => {
    const { uplinkForm, saveUplink } = useUplinkStep()
    uplinkForm.value = { enabled: false, broker: '', topic: '', publishInterval: 5, qos: 0 }

    expect(await saveUplink()).toBe(true)
    const posted = postConfigMock.mock.calls[0]![0] as { mqtt: Record<string, unknown> }
    expect(posted.mqtt.enabled).toBe(false)
    expect(posted.mqtt.broker).toBe('')
  })

  it('保存失败时带出后端原因并返回 false', async () => {
    postConfigMock.mockRejectedValue(new Error('broker 不可达'))
    const { uplinkForm, saveUplink } = useUplinkStep()
    uplinkForm.value = { enabled: true, broker: 'mqtt://b', topic: 'gw/up', publishInterval: 5, qos: 1 }

    expect(await saveUplink()).toBe(false)
    expect(msg.error).toHaveBeenCalledWith('保存上行配置失败：broker 不可达')
  })
})
