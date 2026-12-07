import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useNotificationsStore } from '@/stores/notifications'
// 纯函数测试无需 mock；现场采集测试只替换远端 API，避免真实请求。
import { buildConfigSnapshot, buildPacketsCsv, useDiagnosticExport } from './useDiagnosticExport'

const { sceneMocks, readOnceMock, listDevicesMock, listPointsBatchMock } = await vi.hoisted(async () => {
  const { ref } = await import('vue')
  const { vi } = await import('vitest')
  return {
    sceneMocks: {
      bus: ref('COM1'),
      device: ref('dev-1'),
      point: ref('p-1'),
    },
    readOnceMock: vi.fn(),
    listDevicesMock: vi.fn(),
    listPointsBatchMock: vi.fn(),
  }
})

const { buildZipMock } = vi.hoisted(() => ({
  buildZipMock: vi.fn((_entries: Array<{ name: string; data: string | Uint8Array }>, _now: Date) =>
    new Blob(['zip'])),
}))

vi.mock('@/utils/csv/zip', () => ({ buildZip: buildZipMock }))
vi.mock('@/api/system/status', () => ({
  getVersion: vi.fn(async () => undefined),
  getStatus: vi.fn(async () => undefined),
  healthReady: vi.fn(async () => undefined),
  getHealthReport: vi.fn(async () => undefined),
}))
vi.mock('@/api/system/network', () => ({ getNtpStatus: vi.fn(async () => undefined) }))
vi.mock('@/api/uplink/config', () => ({ getConfig: vi.fn(async () => undefined) }))
vi.mock('@/api/uplink/uplink', () => ({ getNorthStatus: vi.fn(async () => undefined) }))
vi.mock('@/api/acquisition/devices', () => ({ listDevices: () => listDevicesMock() }))
vi.mock('@/api/acquisition/points', () => ({
  BATCH_POINTS_MAX_DEVICES: 200,
  listPointsBatch: (ids: string[]) => listPointsBatchMock(ids),
}))
vi.mock('@/api/diagnostics/raw', () => ({
  downloadLogs: vi.fn(async () => ''),
  getStatsReport: vi.fn(async () => undefined),
}))
vi.mock('@/api/system/apiRateLimit', () => ({ getRecentLogs: vi.fn(async () => []) }))
vi.mock('@/api/protocolTools/packetCapture', () => ({ getPackets: vi.fn(async () => []) }))
vi.mock('@/composables/data/useReadPointNow', () => ({
  useReadPointNow: () => ({ readOnce: (id: string) => readOnceMock(id) }),
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showCopyable: vi.fn() }),
}))
vi.mock('@/composables/acquisition/useDebugTargets', () => ({
  useSharedDebugTarget: () => ({ selectedBus: sceneMocks.bus, selectedDeviceId: sceneMocks.device }),
}))
vi.mock('@/composables/acquisition/useObjectSession', () => ({
  useSharedPointTarget: () => sceneMocks.point,
}))
import type { GatewayConfig } from '@/api/types'
import type { Packet } from '@/api/protocolTools/types'

function pkt(over: Partial<Packet> = {}): Packet {
  return {
    id: 'pkt_1',
    time: new Date('2026-10-26T08:00:00').getTime(),
    direction: 'request',
    deviceId: 'dev1',
    deviceName: '电表1号',
    bus: 'rs485_a',
    hex: '01 03 00 00 00 02 C4 0B',
    ascii: '',
    parsed: 'func=0x03 addr=0x0000',
    ...over,
  }
}

describe('buildPacketsCsv（诊断包 packets.csv）', () => {
  it('空列表：仅 BOM + 表头', () => {
    const csv = buildPacketsCsv([])
    expect(csv.startsWith('\uFEFF')).toBe(true)
    expect(csv).toContain('id,time,direction,bus,device,hex,parsed')
    expect(csv.trimEnd().split('\n')).toHaveLength(1)
  })

  it('字段顺序与方向/总线/报文内容正确', () => {
    const csv = buildPacketsCsv([
      pkt(),
      pkt({ id: 'pkt_2', direction: 'response', hex: '01 03 04 00 64 B8 41', parsed: 'ok' }),
    ])
    const lines = csv.trimEnd().split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain('pkt_1,')
    expect(lines[1]).toContain(',request,rs485_a')
    expect(lines[1]).toContain('01 03 00 00 00 02 C4 0B')
    expect(lines[2]).toContain('pkt_2,')
    expect(lines[2]).toContain(',response')
  })

  it('含逗号/公式危险前缀的字段按 RFC4180 转义并防公式注入', () => {
    const csv = buildPacketsCsv([
      pkt({ deviceName: '电表,一号', parsed: '=cmd|/c calc' }),
    ])
    const lines = csv.trimEnd().split('\n')
    // 含逗号的字段被整体双引号包裹；公式前缀被加单引号标记为文本
    expect(lines[1]).toContain('"电表,一号"')
    expect(lines[1]).toContain("'=cmd|/c calc")
  })
})

describe('collect 当前现场上下文', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    window.history.replaceState({}, '', '/system?tab=overview&sub=attention')
    sceneMocks.bus.value = 'COM9'
    sceneMocks.device.value = 'dev-9'
    sceneMocks.point.value = 'p-9'
    buildZipMock.mockClear()
    listDevicesMock.mockReset().mockResolvedValue([])
    listPointsBatchMock.mockReset().mockResolvedValue({ items: [], missingDeviceIds: [] })
    readOnceMock.mockReset().mockResolvedValue({
      ok: false,
      raw: null,
      latencyMs: 0,
      error: 'unexpected read',
    })
  })

  it('采集完整 URL、共享会话目标与最近通知（含 traceId/来源页）', async () => {
    const notifications = useNotificationsStore()
    notifications.push('error', '采集超时', {
      title: '设备通信失败',
      traceId: 'trace-123',
      silent: true,
    })

    const { __collectForTests } = useDiagnosticExport()
    const input = await __collectForTests()

    expect(input.scene).toMatchObject({
      url: '/system?tab=overview&sub=attention',
      session: { bus: 'COM9', device: 'dev-9', point: 'p-9' },
    })
    expect(input.scene?.notifications?.[0]).toMatchObject({
      type: 'error',
      title: '设备通信失败',
      message: '采集超时',
      traceId: 'trace-123',
      from: '/system?tab=***&sub=***',
    })
  })

  it('诊断包始终包含 notifications.json，且与 HTML 同源脱敏', async () => {
    window.history.replaceState({}, '', '/system?tab=overview&token=secret')
    const notifications = useNotificationsStore()
    notifications.error('token=do-not-export', {
      silent: true,
      traceId: 'trace-bundle',
    })
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const { exportBundle } = useDiagnosticExport()
    await exportBundle()

    expect(buildZipMock).toHaveBeenCalledTimes(1)
    const entries = buildZipMock.mock.calls[0]![0]
    const noticeFile = entries.find((entry) => entry.name === 'notifications.json')
    expect(noticeFile).toBeTruthy()
    expect(typeof noticeFile!.data).toBe('string')
    const payload = JSON.parse(noticeFile!.data as string)
    expect(payload.schema).toBe('gateway-notifications/v1')
    expect(payload.items[0]).toMatchObject({
      traceId: 'trace-bundle',
      from: '/system?tab=***&token=***',
    })
    expect(noticeFile!.data).not.toContain('do-not-export')
    expect(noticeFile!.data).not.toContain('secret')
    expect(entries.find((entry) => entry.name === 'meta.json')!.data)
      .toContain('"notifications"')

    createObjectURL.mockRestore()
    revokeObjectURL.mockRestore()
    click.mockRestore()
  })

  it('FE-R4：一次批量查询为每台设备选取首点，不再逐设备请求点位', async () => {
    listDevicesMock.mockResolvedValue([
      { id: 'dev-1', name: '电表1' },
      { id: 'dev-2', name: '电表2' },
    ])
    listPointsBatchMock.mockResolvedValue({
      items: [
        { id: 'p1', device_id: 'dev-1' },
        { id: 'p2', device_id: 'dev-1' },
        { id: 'p3', device_id: 'dev-2' },
      ],
      missingDeviceIds: [],
    })
    readOnceMock.mockImplementation(async (id: string) => ({
      ok: true,
      raw: 1,
      latencyMs: id === 'p1' ? 12 : 20,
      pointId: id,
    }))

    const input = await useDiagnosticExport().__collectForTests()

    expect(listPointsBatchMock).toHaveBeenCalledTimes(1)
    expect(listPointsBatchMock).toHaveBeenCalledWith(['dev-1', 'dev-2'])
    expect(readOnceMock.mock.calls.map(([id]) => id).sort()).toEqual(['p1', 'p3'])
    expect(input.deviceChecks).toMatchObject([
      { id: 'dev-1', status: 'online', latency: 12 },
      { id: 'dev-2', status: 'online', latency: 20 },
    ])
    expect(input.deviceProbe).toEqual({ devicesListAvailable: true, error: undefined })
  })

  it('FE-R1：空点位、点位 API 失败、传输失败和协议失败分别归类，不伪装成离线', async () => {
    listDevicesMock.mockResolvedValue([
      { id: 'empty', name: '无点位设备' },
      { id: 'points-api', name: '点位接口失败' },
      { id: 'transport', name: '传输失败' },
      { id: 'protocol', name: '协议失败' },
    ])
    listPointsBatchMock.mockResolvedValue({
      items: [
        { id: 'tp', device_id: 'transport' },
        { id: 'pp', device_id: 'protocol' },
      ],
      missingDeviceIds: ['points-api'],
    })
    readOnceMock.mockImplementation(async (id: string) => {
      if (id === 'tp') return { ok: false, raw: null, latencyMs: 3, error: '网络请求失败' }
      return { ok: false, raw: { quality: 'bad' }, latencyMs: 25, error: 'Timeout' }
    })

    const input = await useDiagnosticExport().__collectForTests()
    const byId = Object.fromEntries((input.deviceChecks ?? []).map((d) => [d.id, d]))

    expect(byId.empty).toMatchObject({ status: 'no_readable_point' })
    expect(byId['points-api']).toMatchObject({ status: 'probe_unavailable', error: '设备不存在或已被删除，无法获取点位' })
    expect(byId.transport).toMatchObject({ status: 'probe_unavailable', error: '网络请求失败' })
    expect(byId.protocol).toMatchObject({ status: 'read_failed', error: 'Timeout' })
    expect(input.deviceProbe).toMatchObject({
      devicesListAvailable: true,
      error: '1 台设备的点位清单未能完整获取',
    })
  })

  it('点位批次请求失败时只影响该批设备，并保留具体错误', async () => {
    listDevicesMock.mockResolvedValue([{ id: 'dev-1', name: '电表1' }])
    listPointsBatchMock.mockRejectedValue(new Error('点位服务 500'))

    const input = await useDiagnosticExport().__collectForTests()

    expect(input.deviceChecks?.[0]).toMatchObject({
      id: 'dev-1',
      status: 'probe_unavailable',
      error: '点位服务 500',
    })
    expect(readOnceMock).not.toHaveBeenCalled()
    expect(input.deviceProbe?.error).toContain('1 台设备的点位清单未能完整获取')
  })

  it('单台读点抛异常只影响该设备，不中止整份诊断', async () => {
    listDevicesMock.mockResolvedValue([
      { id: 'bad', name: '异常设备' },
      { id: 'good', name: '正常设备' },
    ])
    listPointsBatchMock.mockResolvedValue({
      items: [
        { id: 'bp', device_id: 'bad' },
        { id: 'gp', device_id: 'good' },
      ],
      missingDeviceIds: [],
    })
    readOnceMock.mockImplementation(async (id: string) => {
      if (id === 'bp') throw new Error('unexpected rejection')
      return { ok: true, raw: 1, latencyMs: 5 }
    })

    const input = await useDiagnosticExport().__collectForTests()
    const byId = Object.fromEntries((input.deviceChecks ?? []).map((d) => [d.id, d]))
    expect(byId.bad).toMatchObject({ status: 'probe_unavailable', error: 'unexpected rejection' })
    expect(byId.good).toMatchObject({ status: 'online' })
  })

  it('设备清单加载失败时明确未探测，不生成“0 台设备/全部离线”的结论', async () => {
    listDevicesMock.mockRejectedValue(new Error('设备清单 403'))

    const input = await useDiagnosticExport().__collectForTests()

    expect(input.deviceChecks).toEqual([])
    expect(input.deviceProbe).toMatchObject({
      devicesListAvailable: false,
      error: '设备清单 403',
    })
    expect(listPointsBatchMock).not.toHaveBeenCalled()
    expect(readOnceMock).not.toHaveBeenCalled()
  })
})

describe('buildConfigSnapshot（诊断包 config.snapshot.json）', () => {
  function cfg(): GatewayConfig {
    return {
      schema_version: 1,
      buses: [{ port_name: 'rs485_a', protocol: 'modbus', tcp_addr: null, timeout_ms: 1000 }],
      devices: [{ id: 'dev1', name: '电表1号', bus: 'rs485_a' }],
      mqtt: { broker: 'tcp://10.0.0.1:1883', username: 'gw', password: 'p@ssw0rd' },
      webhook: { url: 'https://example.com/hook', secret: 'whsec_123' },
    } as unknown as GatewayConfig
  }

  it('结构完整保留（排障需要看配置本身）', () => {
    const snap = buildConfigSnapshot(cfg())
    expect(snap.buses?.[0]?.port_name).toBe('rs485_a')
    expect(snap.devices?.[0]?.name).toBe('电表1号')
  })

  it('凭据字段替换为 ***，不得随诊断包外泄', () => {
    const snap = buildConfigSnapshot(cfg())
    const mqtt = (snap as unknown as Record<string, Record<string, unknown>>).mqtt
    const webhook = (snap as unknown as Record<string, Record<string, unknown>>).webhook
    expect(mqtt?.password).toBe('***')
    expect(webhook?.secret).toBe('***')
    // 非敏感字段保持可见
    expect(mqtt?.broker).toBe('tcp://10.0.0.1:1883')
    expect(webhook?.url).toBe('https://example.com/hook')
  })

  it('深拷贝：脱敏不污染页面内存中的原配置', () => {
    const original = cfg()
    buildConfigSnapshot(original)
    const mqtt = (original as unknown as Record<string, Record<string, unknown>>).mqtt
    expect(mqtt?.password).toBe('p@ssw0rd')
  })
})
