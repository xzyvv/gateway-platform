import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import UplinkNorthStatus from './UplinkNorthStatus.vue'

const routeState = vi.hoisted(() => ({ query: {} as Record<string, string> }))
vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({
    replace: vi.fn(({ query }: { query: Record<string, string> }) => {
      routeState.query = { ...query }
    }),
    currentRoute: { value: routeState },
  }),
}))

const mockGetNorthStatus = vi.fn()
const mockGetPassthroughSessions = vi.fn()
vi.mock('@/api/uplink/uplink', () => ({
  getNorthStatus: () => mockGetNorthStatus(),
  getPassthroughSessions: () => mockGetPassthroughSessions(),
}))

// 设备端死信面板已归位到本页：这里只 stub API 边界，面板自身逻辑用真实实现
const mockListDeadLetters = vi.fn()
const mockReplayDeadLetter = vi.fn()
const mockPurgeDeadLetters = vi.fn()
const mockConfirmAction = vi.fn()
vi.mock('@/api/acquisition/deadLetter', () => ({
  listDeadLetters: (o: unknown) => mockListDeadLetters(o),
  replayDeadLetter: (id: number) => mockReplayDeadLetter(id),
  purgeDeadLetters: (olderThanMs?: number) => mockPurgeDeadLetters(olderThanMs),
}))
vi.mock('@/utils/ui/confirm', () => ({ confirmAction: (o: unknown) => mockConfirmAction(o) }))

vi.mock('@/views/uplink/QueueTriage.vue', () => ({
  default: {
    name: 'QueueTriage',
    props: { embedded: Boolean },
    template: '<div class="queue-triage-content">队列内容</div>',
  },
}))

// 断连续传（采集队列观测）自成一页，见 DataBuffering.spec.ts：
// 这里只验证它与队列处置同页，用桩替换可避免异步 chunk 在用例结束后才解析完成
vi.mock('./DataBuffering.vue', () => ({
  __esModule: true,
  default: {
    name: 'DataBuffering',
    template: '<div class="data-buffering-stub">断连续传</div>',
  },
}))

const noPassthrough = { enabled: false, sessions: [] }

const fullStatus = {
  healthy: true,
  channels: [
    {
      name: 'mqtt',
      type: 'mqtt',
      enabled: true,
      connected: true,
      queue_length: 5,
      extra: { broker: 'tcp://broker:1883', circuit_open: false },
    },
    {
      name: 'webhook',
      type: 'http',
      enabled: true,
      connected: null,
      queue_length: 0,
      extra: { url: 'https://hook/api', success_count: 10, failed_count: 2, avg_latency_ms: null },
    },
  ],
  aggregated: {
    mqtt: 1,
    http: 1,
    mqtt_connected: 1,
    http_connected: 1,
    pending_messages: 5,
    total_messages_sent: 110,
  },
  // 第 1 期冗余收口：原 `/api/north/servers` 的内容并入北向状态响应
  servers: [{ name: 'opcua', running: true }],
}

describe('UplinkNorthStatus.vue — C1 北向服务统一状态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    routeState.query = {}
    mockGetPassthroughSessions.mockResolvedValue(noPassthrough)
    mockListDeadLetters.mockResolvedValue({ protocol: 'http', total: 0, items: [] })
    mockReplayDeadLetter.mockResolvedValue({ id: 1, outbox_id: 88, requeued: true })
    mockPurgeDeadLetters.mockResolvedValue({ deleted: 0 })
    mockConfirmAction.mockResolvedValue(true)
  })

  it('渲染 aggregated 概览统计卡片', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    const text = wrapper.text()
    // 通道总数 = mqtt+http = 2
    expect(text).toContain('上行通道总数')
    expect(text).toContain('2')
    // 已连接 = 1 (mqtt)
    expect(text).toContain('已连接')
    // 队列积压 = 5
    expect(text).toContain('消息队列积压')
    // 上行消息总数 = 110
    expect(text).toContain('上行消息总数')
    expect(text).toContain('110')
  })

  it('通道待发量按后端阈值标红（不写死 100）', async () => {
    mockGetNorthStatus.mockResolvedValue({
      ...fullStatus,
      channels: [
        { ...fullStatus.channels[0], queue_length: 10_000 },
        { ...fullStatus.channels[1], queue_length: 50 },
      ],
      aggregated: {
        ...fullStatus.aggregated,
        pending_messages: 10_050,
        queue_thresholds: { warning: 10_000, error: 100_000 },
      },
    })
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    // 只有达到 10,000 预警线的 mqtt 通道被标红
    expect(wrapper.findAll('.queue-warn')).toHaveLength(1)
  })

  it('队列异常时显示前往积压处置，并直接打开已有排障抽屉', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus, {
      global: { stubs: { QueueTriage: { template: '<div />' } } },
    })
    await flushPromises()

    const action = wrapper.findAll('button').find((b) => b.text().includes('前往积压处置'))
    expect(action).toBeTruthy()
    const drawer = wrapper.findComponent({ name: 'ElDrawer' })
    expect(drawer.props('modelValue')).toBe(false)
    await action!.trigger('click')
    await nextTick()
    expect(drawer.props('modelValue')).toBe(true)
  })

  it('MQTT 通道展示 broker 与断路器状态', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('tcp://broker:1883')
    expect(text).toContain('断路器')
    expect(text).toContain('正常')
  })

  it('Webhook 通道展示成功/失败计数与平均延迟', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    const text = wrapper.text()
    // 成功/失败计数
    expect(text).toContain('10')
    expect(text).toContain('2')
    // avg_latency_ms 为 null 时显示 '-'
    expect(text).toContain('平均延迟')
  })

  it('MQTT 已连接时状态列显示「已连接」标签', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    // 主表用状态列表达连接态（已停用 / 已连接 / 未连接 / 无连接态）
    expect(wrapper.findAll('.el-tag').some((tag) => tag.text() === '已连接')).toBe(true)
  })

  it('API 失败时组件仍可渲染', async () => {
    mockGetNorthStatus.mockRejectedValue(new Error('fail'))
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    expect(wrapper.exists()).toBe(true)
  })

  it('通道存在 last_error 时展示最近错误文本', async () => {
    const withError = {
      ...fullStatus,
      channels: [
        { ...fullStatus.channels[0], connected: false, extra: { broker: 'tcp://broker:1883', circuit_open: true, last_error: 'connection refused' } },
      ],
    }
    mockGetNorthStatus.mockResolvedValue(withError)
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('最近错误')
    expect(text).toContain('connection refused')
  })

  it('扇出丢帧数大于 0 时展示告警，为 0 时不展示', async () => {
    mockGetNorthStatus.mockResolvedValue({
      ...fullStatus,
      aggregated: { ...fullStatus.aggregated, lagged_dropped_batches: 7 },
    })
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()
    expect(wrapper.text()).toContain('上行扇出累计丢帧 7 批次')

    mockGetNorthStatus.mockResolvedValue({ ...fullStatus, aggregated: { ...fullStatus.aggregated, lagged_dropped_batches: 0 } })
    const clean = mount(UplinkNorthStatus)
    await flushPromises()
    expect(clean.text()).not.toContain('上行扇出累计丢帧')
  })

  it('C2 统一结论：已启用通道全部未连接时显示「上行中断」', async () => {
    mockGetNorthStatus.mockResolvedValue({
      ...fullStatus,
      channels: [{ ...fullStatus.channels[0], connected: false, extra: { broker: 'tcp://broker:1883' } }],
    })
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('上行中断')
    expect(text).toContain('所有已启用的上行通道均未连接')
  })

  it('C2 统一结论：透传会话纳入北向健康视图', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    mockGetPassthroughSessions.mockResolvedValue({
      enabled: true,
      sessions: [{ id: 's1', bus: 'bus1', started_at: 1767225600, timeout_ms: 60000 }],
    })
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('透传会话')
    expect(text).toContain('1 个活动会话')
    expect(text).toContain('bus1')
    expect(text).toContain('60000 ms')
  })

  it('C2 统一结论：透传未启用时给出启用指引', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()

    expect(wrapper.text()).toContain('透传模式未启用')
  })

  it('积压区入口打开队列排障抽屉并写入 tool，旧深链可直接恢复', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus, { global: { stubs: { ElDrawer: true } } })
    await flushPromises()
    expect(wrapper.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(false)

    const button = wrapper.findAll('button').find((b) => b.text().includes('队列排障 / 排空'))
    await button!.trigger('click')
    await nextTick()
    await flushPromises()

    expect(routeState.query.tool).toBe('queue-triage')
    expect(wrapper.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(true)
    wrapper.unmount()

    routeState.query = { tab: 'north-status', tool: 'queue-triage' }
    const restored = mount(UplinkNorthStatus, { global: { stubs: { ElDrawer: true } } })
    await flushPromises()
    expect(restored.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(true)
  })

  it('设备端死信面板展示真实未送达数据，支持重投与确认后清理', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    mockListDeadLetters.mockResolvedValue({
      protocol: 'http',
      total: 2,
      items: [{
        id: 7,
        protocol: 'http',
        data_id: 101,
        topic: 'http://x',
        payload_len: 512,
        payload_preview: '{"a":1}',
        qos: 1,
        created_at: 1700000000000,
        failed_at: 1700000000000,
        attempt_count: 5,
        reason: 'http_404',
        replayed_at: null,
      }],
    })
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('设备端死信（未送达数据）')
    expect(text).toContain('2 条')
    expect(text).toContain('http_404')
    expect(text).toContain('{"a":1}')
    expect(mockListDeadLetters).toHaveBeenCalledWith({ limit: 50, offset: 0 })

    const replayBtn = wrapper.findAll('button').find((b) => b.text() === '重投')
    expect(replayBtn).toBeTruthy()
    await replayBtn!.trigger('click')
    await flushPromises()
    expect(mockReplayDeadLetter).toHaveBeenCalledWith(7)

    const purgeBtn = wrapper.findAll('button').find((b) => b.text().includes('清理'))
    await purgeBtn!.trigger('click')
    await flushPromises()
    expect(mockConfirmAction).toHaveBeenCalledTimes(1)
    expect(mockPurgeDeadLetters).toHaveBeenCalledTimes(1)
  })

  it('设备端死信为空时显示「无未送达数据」', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()
    await flushPromises()
    expect(wrapper.text()).toContain('无未送达数据')
  })

  it('死信库 503 时显示「无法确认」，不能渲染成 0 条', async () => {
    mockGetNorthStatus.mockResolvedValue(fullStatus)
    mockListDeadLetters.mockRejectedValue({ response: { status: 503 } })
    const wrapper = mount(UplinkNorthStatus)
    await flushPromises()
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('死信库不可用，无法确认是否存在未送达数据')
    expect(text).toContain('状态未知')
    // 关键：503 不能退化成空表/0 条
    expect(text).not.toContain('无未送达数据')
  })
})
