import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, ref, reactive } from 'vue'
import { ElDropdown } from 'element-plus'
import { reportHubContentWidth } from '@/composables/core/useInspector'
import { diagnosisLink, testerLink } from '@/router/links'
import Devices from './DeviceList.vue'

const routeState = vi.hoisted(() => ({ query: {} as Record<string, string> }))

const mockLoadDevices = vi.fn()
const mockAddDevice = vi.fn()
const mockBatchCheck = vi.fn()
const mockEditDevice = vi.fn()
const mockRemoveDevice = vi.fn()
const mockSaveDevice = vi.fn()
const mockNextStep = vi.fn()
const mockRouterPush = vi.fn()
/** 检查器形态由 HubShell 上报宽度决定：默认 dialog（窄屏），用例里按需切到 inline */
const sharedShowCreate = ref(false)

// 设备搜索/分组抽屉走 useQueryState（URL 记忆），需要完整的 route/currentRoute 形状
// push 包一层延迟取值：工厂在模块导入期执行，顶层 const 尚未初始化
vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: (...args: unknown[]) => mockRouterPush(...args),
    replace: vi.fn(({ query }: { query: Record<string, string> }) => {
      routeState.query = { ...query }
    }),
    currentRoute: { value: routeState },
  }),
  useRoute: () => routeState,
}))

vi.mock('@/composables/devices/useDevices', () => ({
  useDevices: () => ({
    devices: ref([
      { id: 'd1', name: 'dianbiao1', template: 'tpl1', bus: 'bus1', protocol: 'modbus', address: '1', enabled: true, group: '', tags: [] },
      { id: 'd2', name: 'shuibiao2', template: 'tpl2', bus: 'bus2', protocol: 'dlt645', address: '2', enabled: false, group: 'jifangA', tags: ['tag1'] },
    ]),
    loading: ref(false),
    // 列表加载失败原因；默认空串（正常态）
    loadError: ref(''),
    saving: ref(false),
    testingConn: ref(false),
    showCreate: sharedShowCreate,
    showDiscover: ref(false),
    editing: ref(false),
    checking: ref(false),
    form: reactive({ id: '', name: '', template: '', bus: '', protocol: 'modbus', address: '', group: '', tags: [] }),
    rules: {},
    // 弹窗脏守卫：本 spec 不验守卫行为，给空实现即可
    formGuard: { beforeClose: (done: () => void) => done(), close: vi.fn(), confirmClose: vi.fn(async () => true), isDirty: () => false, markClean: vi.fn() },
    commsStats: ref({}),
    commsQualityType: () => 'info' as const,
    commsQualityText: () => 'unknown',
    protocolLabel: { modbus: 'Modbus', dlt645: 'DLT645', cjt188: 'CJT188' },
    protocolType: () => 'info',
    protocolOptions: [
      { value: 'modbus', label: 'Modbus' },
      { value: 'dlt645', label: 'DLT645' },
      { value: 'cjt188', label: 'CJT188' },
    ],
    protocolAddressPlaceholder: () => 'slave-id',
    rowClass: () => '',
    loadDevices: mockLoadDevices,
    batchCheck: mockBatchCheck,
    addDevice: mockAddDevice,
    editDevice: mockEditDevice,
    onDialogOpen: vi.fn(),
    testDeviceConn: vi.fn(),
    saveDevice: mockSaveDevice,
    removeDevice: mockRemoveDevice,
    onDiscoverAdd: vi.fn(),
  }),
}))

// 工厂在模块导入期执行：顶层 const 尚未初始化，必须包一层延迟取值
vi.mock('@/utils/ui/nextStepNotification', () => ({
  showNextStepNotification: (...args: unknown[]) => mockNextStep(...args),
}))

// 检查器依赖 HubShell 的挂载节点：单测里用等价壳渲染标题与插槽
vi.mock('@/views/layout/SideInspector.vue', () => ({
  default: {
    name: 'SideInspector',
    props: { title: { type: String, required: true }, subtitle: { type: String, default: '' } },
    emits: ['close'],
    template: '<section class="inspector-stub"><h3>{{ title }}</h3><slot /><footer><slot name="footer" /></footer></section>',
  },
}))

// 设备表单本体不在本用例范围：只验证保存后的衔接行为
vi.mock('./dialogs/DeviceForm.vue', () => ({
  default: { name: 'DeviceForm', template: '<div class="device-form-stub" />' },
}))

vi.mock('./dialogs/DevicePointsFollowup.vue', () => ({
  default: {
    name: 'DevicePointsFollowup',
    props: { deviceId: { type: String, required: true }, deviceName: { type: String, default: '' } },
    template: '<div class="points-followup-stub">FOLLOWUP:{{ deviceId }}:{{ deviceName }}</div>',
  },
}))

vi.mock('./DeviceGroups.vue', () => ({
  default: { name: 'DeviceGroups', template: '<div class="device-groups-content">分组内容</div>' },
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }
})

async function settle() {
  await flushPromises()
  await nextTick()
}

describe('Devices.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    routeState.query = {}
    sharedShowCreate.value = false
    reportHubContentWidth(null)
  })

  it('renders count badge in toolbar without duplicating the page title', async () => {
    const wrapper = mount(Devices)
    await settle()
    const text = wrapper.text()
    // 页面标题由 HubShell 按页签（设备清单）渲染，卡片头只留数量与操作
    expect(text).not.toContain('设备管理')
    expect(wrapper.find('.list-toolbar').exists()).toBe(true)
    expect(text).toContain('2 台')
  })

  it('renders toolbar buttons', async () => {
    const wrapper = mount(Devices)
    await settle()
    const text = wrapper.text()
    expect(text).toContain('刷新')
    expect(text).toContain('扫描发现')
    expect(text).toContain('连通检测')
    expect(text).toContain('新增设备')
  })

  it('设备状态按三态渲染：无采集证据的设备显示「未知」而非默认在线', async () => {
    const wrapper = mount(Devices)
    await settle()
    const text = wrapper.text()
    expect(text).toContain('dianbiao1')
    expect(text).toContain('shuibiao2')
    // P0-3：mock 未构造 backoff/抓包证据 → 不能靠 enabled 推断在线，
    // 必须如实显示「未知」（在线/离线由真实采集证据决定）
    expect(text).not.toContain('在线')
    expect(text).toContain('未知')
  })

  it('clicking refresh button calls loadDevices', async () => {
    const wrapper = mount(Devices)
    await settle()
    const btn = wrapper.findAll('button').find((b) => b.text().includes('刷新'))
    expect(btn).toBeTruthy()
    await btn!.trigger('click')
    expect(mockLoadDevices).toHaveBeenCalled()
  })

  it('clicking add-device button calls addDevice', async () => {
    const wrapper = mount(Devices)
    await settle()
    const btn = wrapper.findAll('button').find((b) => b.text().includes('新增设备'))
    expect(btn).toBeTruthy()
    await btn!.trigger('click')
    expect(mockAddDevice).toHaveBeenCalled()
  })

  it('工具栏不再提供「连贯接入」：接入入口统一收口到「快速接入」页签', async () => {
    const wrapper = mount(Devices)
    await settle()

    expect(wrapper.findAll('button').some((b) => b.text().includes('连贯接入'))).toBe(false)
  })

  it('承接「去修改总线」深链（action=edit&device=xxx）：直接打开该设备的编辑表单', async () => {
    routeState.query = { action: 'edit', device: 'd2' }
    const wrapper = mount(Devices)
    await settle()

    expect(mockEditDevice).toHaveBeenCalledTimes(1)
    expect(mockEditDevice.mock.calls[0]![0]).toMatchObject({ id: 'd2' })
    wrapper.unmount()
  })

  it('深链指向不存在的设备时不打开任何表单', async () => {
    routeState.query = { action: 'edit', device: 'ghost' }
    const wrapper = mount(Devices)
    await settle()

    expect(mockEditDevice).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('宽屏保存设备后不关检查器，直接在检查器内续接点位配置', async () => {
    reportHubContentWidth(1400)
    sharedShowCreate.value = true
    // 与真实 saveDevice 一致：保存成功后关闭设备表单
    mockSaveDevice.mockImplementation(async () => {
      sharedShowCreate.value = false
      return { id: 'd1', bus: 'bus1', created: true }
    })

    const wrapper = mount(Devices)
    await settle()
    const save = wrapper.findAll('button').find((b) => b.text().includes('保存'))
    expect(save).toBeTruthy()
    await save!.trigger('click')
    await settle()

    // 检查器切到该设备的点位表单，不再只靠一条通知把人跳走
    expect(wrapper.find('.points-followup-stub').text()).toContain('FOLLOWUP:d1')
    expect(mockNextStep).not.toHaveBeenCalled()
  })

  it('行内「采集诊断」与「点位读写」都带该行总线 + 设备进入目标页，目标页无需重选', async () => {
    const wrapper = mount(Devices)
    await settle()

    // 按触发文案定位行内「更多」下拉，避免与页面上其它下拉按下了标耦合
    const more = wrapper.findAllComponents(ElDropdown).find((d) => d.text().trim() === '更多')
    expect(more).toBeTruthy()

    // 与点位清单同口径：会话键走 links 构造器，不手写 path/query
    more!.vm.$emit('command', 'diagnose')
    expect(mockRouterPush).toHaveBeenCalledWith(diagnosisLink({ device: 'd1', bus: 'bus1' }))

    more!.vm.$emit('command', 'debug')
    expect(mockRouterPush).toHaveBeenCalledWith(testerLink({ device: 'd1', bus: 'bus1' }))
  })

  it('行内「更多」菜单里确有采集诊断与点位读写入口', async () => {
    const wrapper = mount(Devices)
    await settle()

    const trigger = wrapper.findAll('button').find((b) => b.text().includes('更多'))
    expect(trigger).toBeTruthy()
    await trigger!.trigger('click')
    await settle()

    // 下拉内容 teleport 到 body：入口必须真的渲染出来，而不是只在命令分支里存在
    expect(document.body.textContent).toContain('采集诊断')
    expect(document.body.textContent).toContain('点位读写')
  })

  it('分组管理打开抽屉并写入 tool，旧深链可直接恢复', async () => {
    const wrapper = mount(Devices, { global: { stubs: { ElDrawer: true } } })
    await settle()
    expect(wrapper.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(false)

    const groupsButton = wrapper.findAll('button').find((b) => b.text().includes('分组管理'))
    await groupsButton!.trigger('click')
    await settle()

    expect(routeState.query.tool).toBe('device-groups')
    expect(wrapper.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(true)
    wrapper.unmount()

    routeState.query = { tab: 'devices', tool: 'device-groups' }
    const restored = mount(Devices, { global: { stubs: { ElDrawer: true } } })
    await settle()
    expect(restored.findComponent({ name: 'ElDrawer' }).props('modelValue')).toBe(true)
  })
})