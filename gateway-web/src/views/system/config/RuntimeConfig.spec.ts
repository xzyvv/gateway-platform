// RuntimeConfig.vue 集成测试：使用真实 useConfigActions，只在 API 边界做 mock。
// 覆盖初始加载、总线增删与端口冲突提示，避免在测试里复制 composable/页面生产逻辑。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { confirmDiscardDirty, isScopeDirty } from '@/utils/storage/dirtyGuard'

const routeState = vi.hoisted(() => ({
  path: '/system/config',
  query: {} as Record<string, string>,
}))

const m = vi.hoisted(() => ({
  getConfig: vi.fn(),
  postConfig: vi.fn(async () => ({ status: 'ok' })),
  validateConfig: vi.fn(async () => ({ valid: true, errors: 0, warnings: 0, issues: [] })),
  reloadConfig: vi.fn(async () => ({ status: 'ok', notes: [] })),
}))

// useQueryState 与 CommParamsTab 的折叠区深链需要最小的 route/router 形状。
vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({
    replace: vi.fn(({ query }: { query: Record<string, string> }) => {
      routeState.query = { ...query }
    }),
    currentRoute: { value: routeState },
  }),
}))
vi.mock('@/utils/storage/dirtyGuard', () => ({
  registerDirtyGuard: () => ({ reset: vi.fn(), mark: vi.fn(), unregister: vi.fn() }),
  confirmDiscardDirty: vi.fn(async () => true),
  isScopeDirty: vi.fn(() => false),
}))
vi.mock('@/api/uplink/config', () => ({
  // 初始加载走 exportConfig（GET /api/config 的导出语义封装），与 getConfig 共用数据源。
  getConfig: m.getConfig,
  exportConfig: m.getConfig,
  postConfig: m.postConfig,
  validateConfigDraft: m.validateConfig,
  reloadConfig: m.reloadConfig,
  configDiff: vi.fn(async () => ({ changed_fields: [], has_changes: false })),
}))
vi.mock('@/api', () => ({ setToken: vi.fn(async () => {}) }))
vi.mock('@/api/system/status', () => ({
  getStatus: vi.fn(async () => ({ total_points: 0 })),
}))
vi.mock('@/api/system/license', () => ({
  fetchLicense: vi.fn(async () => ({
    present: false,
    tier: 'core',
    status: 'missing',
    quota: { max_points: null },
  })),
}))
vi.mock('./Wizard.vue', () => ({
  default: { name: 'Wizard', template: '<div class="wizard-content">部署向导内容</div>' },
}))
vi.mock('@/composables/uplink/useWebhook', () => ({
  useWebhook: () => ({ notify: vi.fn(async () => {}) }),
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
    ElMessageBox: { alert: vi.fn() },
  }
})

import Config from './RuntimeConfig.vue'
import { createSeedConfig } from '@/utils/config/configDefaults'
import type { BusConfig, GatewayConfig } from '@/api/types'

/** 最小合法总线配置：满足 BusConfig 全部必填字段。 */
function makeBus(port_name: string): BusConfig {
  return {
    port_name,
    baud_rate: 9600,
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    timeout_ms: 1000,
    protocol: 'modbus',
    retry_count: null,
    retry_delay_ms: 100,
    de_pin: null,
    modbus_mode: 'rtu',
    dlt645_version: '2007',
    variant: null,
    asdu_addr_len: null,
    opcua: null,
    tcp_addr: null,
    tcp_concurrent: null,
    channel_capacity: 128,
    reconnect_backoff: { seconds: [1, 2, 5, 10, 30], jitter_ratio: 0 },
  }
}

function makeGatewayConfig(
  buses: BusConfig[] = [makeBus('/dev/ttyUSB0'), makeBus('/dev/ttyUSB1')],
): GatewayConfig {
  return { ...createSeedConfig(), buses }
}

const mounted: VueWrapper[] = []

async function mountConfig(options: Parameters<typeof mount>[1] = {}) {
  const wrapper = mount(Config, {
    global: {
      stubs: ['ConfigChangePreview', 'ConfigValidateDialog'],
      ...options.global,
    },
  })
  mounted.push(wrapper)
  await flushPromises()
  await nextTick()
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  m.getConfig.mockImplementation(async () => makeGatewayConfig())
  m.postConfig.mockResolvedValue({ status: 'ok' })
  m.validateConfig.mockResolvedValue({ valid: true, errors: 0, warnings: 0, issues: [] })
  m.reloadConfig.mockResolvedValue({ status: 'ok', notes: [] })
  routeState.query = {}
  vi.mocked(isScopeDirty).mockReturnValue(false)
  vi.mocked(confirmDiscardDirty).mockResolvedValue(true)
})

afterEach(() => {
  mounted.forEach((wrapper) => wrapper.unmount())
  mounted.length = 0
})

describe('RuntimeConfig.vue 骨架与初始加载', () => {
  it('挂载后通过真实 composable 加载配置并渲染 tab 容器', async () => {
    const wrapper = await mountConfig()

    expect(wrapper.exists()).toBe(true)
    expect(wrapper.findComponent({ name: 'ElTabs' }).exists()).toBe(true)
    expect(m.getConfig).toHaveBeenCalledTimes(1)
  })

  it('空配置状态下不渲染总线行', async () => {
    m.getConfig.mockResolvedValueOnce(makeGatewayConfig([]))
    const wrapper = await mountConfig()

    expect(wrapper.findAll('.bus-form')).toHaveLength(0)
    expect(wrapper.findComponent({ name: 'BaudrateSelect' }).exists()).toBe(false)
  })

  it('按加载配置的总线数量渲染表单与串口值', async () => {
    const wrapper = await mountConfig()

    expect(wrapper.findAll('.bus-form')).toHaveLength(2)
    expect(wrapper.findAllComponents({ name: 'BaudrateSelect' })).toHaveLength(2)
    expect(
      wrapper.findAllComponents({ name: 'PortSelect' }).map((port) => port.props('modelValue')),
    ).toEqual(['/dev/ttyUSB0', '/dev/ttyUSB1'])
  })

  it('重新运行部署向导入口与 tool=wizard 恢复共用抽屉状态', async () => {
    const wrapper = await mountConfig({ global: { stubs: { ElDrawer: true } } })
    expect(wrapper.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(false)

    const button = wrapper.findAll('button').find((b) => b.text().includes('重新运行部署向导'))
    expect(button).toBeDefined()
    await button!.trigger('click')
    await flushPromises()

    expect(routeState.query.tool).toBe('wizard')
    expect(wrapper.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(true)
    wrapper.unmount()

    routeState.query = { tab: 'runtime-config', tool: 'wizard' }
    const restored = await mountConfig({ global: { stubs: { ElDrawer: true } } })
    expect(restored.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(true)
  })

  it('有未保存配置时取消放弃确认，不打开向导并清除 tool', async () => {
    vi.mocked(isScopeDirty).mockReturnValue(true)
    vi.mocked(confirmDiscardDirty).mockResolvedValue(false)
    const wrapper = await mountConfig({ global: { stubs: { ElDrawer: true } } })

    const button = wrapper.findAll('button').find((b) => b.text().includes('重新运行部署向导'))
    await button!.trigger('click')
    await flushPromises()

    expect(confirmDiscardDirty).toHaveBeenCalledWith('/system/config')
    expect(wrapper.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(false)
    expect(routeState.query.tool).toBeUndefined()
    expect(m.getConfig).toHaveBeenCalledTimes(1)
  })
})

describe('RuntimeConfig.vue 总线真实交互', () => {
  it('点新增总线会真实增加一行，并自动选择下一个未占用端口', async () => {
    const wrapper = await mountConfig()
    const addBtn = wrapper.findAll('button').find((button) => button.text().includes('新增总线'))
    expect(addBtn).toBeDefined()

    await addBtn!.trigger('click')

    expect(wrapper.findAll('.bus-form')).toHaveLength(3)
    expect(
      wrapper.findAllComponents({ name: 'PortSelect' }).map((port) => port.props('modelValue')),
    ).toEqual(['/dev/ttyUSB0', '/dev/ttyUSB1', '/dev/ttyUSB2'])
  })

  it('把第二条总线改为重复端口时显示行内冲突提示', async () => {
    const wrapper = await mountConfig()
    const ports = wrapper.findAllComponents({ name: 'PortSelect' })

    ports[1]!.vm.$emit('update:modelValue', '/dev/ttyUSB0')
    await nextTick()

    expect(wrapper.findAll('.el-form-item.is-error')).toHaveLength(1)
    // Element Plus 对错误提示的可见状态做 100ms 防抖，等待真实提示进入 DOM。
    await vi.waitFor(() => {
      expect(wrapper.findAll('.bus-form')[1]!.find('.el-form-item__error').text()).toBe(
        '端口 "/dev/ttyUSB0" 与第 1 条重复',
      )
    })
  })

  it('不提供恢复默认按钮', async () => {
    const wrapper = await mountConfig()

    expect(wrapper.findAll('button').some((button) => button.text().includes('恢复默认'))).toBe(false)
  })
})
