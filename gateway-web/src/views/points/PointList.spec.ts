import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, ref, reactive } from 'vue'
import { ElDropdown } from 'element-plus'
import Points from './PointList.vue'
import { INPUT_DEBOUNCE_MS } from '@/components/FilterToolbar.vue'
import PointBatchDrawer from './batch/PointBatchDrawer.vue'
import PointBatchEditDrawer from './batchEdit/PointBatchEditDrawer.vue'
import PointTools from './PointTools.vue'
import DeviceEditDrawer from '@/views/devices/dialogs/DeviceEditDrawer.vue'
import PointImportBranch from '@/views/devices/batchImport/PointImportBranch.vue'
import { __resetTablePrefsForTests } from '@/composables/core/useTablePrefs'

const mockLoadPoints = vi.fn()
const mockLoadDevices = vi.fn()
const mockInheritFromDevice = vi.fn()
const mockOpenCreate = vi.fn()
const mockOpenEdit = vi.fn()
const mockReadPoint = vi.fn()
const mockRemovePoint = vi.fn()
const mockBatchDelete = vi.fn()
const mockDoImport = vi.fn()
const mockOnSelectionChange = vi.fn()
const mockSavePointField = vi.fn().mockResolvedValue(true)
const mockDoExportPoints = vi.fn()

// 列表加载失败原因：默认空串（无错误）；失败态用例按需置为错误文案
const loadErrorState = ref('')
const allDevicesState = ref(false)
const allDevicesIncompleteState = ref<boolean | null>(null)
const defaultRow = () => ({ id: 'p1', name: 'dianya', bus: 'bus1', protocol: 'modbus', address: '40001', slave_id: 1 })
const mergedRowsState = ref<Array<Record<string, unknown>>>([defaultRow()])
const pointsState = ref<Array<Record<string, unknown>>>([defaultRow()])
// 选中设备：决定点位数据范围（device:<id>），换设备必须清勾选
const selectedDeviceState = ref('d1')

// 选中行由 mock 的 onSelectionChange 回写，才能驱动批量条出现/消失
const selState = vi.hoisted(() => ({ rows: [] as Array<{ id: string }> }))

// 批量导入进度：由 mock 的 usePoints 返回，测试里按需改成「导入中」
const importState = vi.hoisted(() => ({
  show: false, importing: false, completed: 0, total: 0, running: false,
}))

// 单点表单：mock 每次调用都会新建 ref，这里固定成一份，便于用例打开表单并断言关闭
const formState = vi.hoisted(() => ({
  showForm: null as { value: boolean } | null,
  submitPoint: vi.fn(),
  resetForm: vi.fn(),
}))

// useQueryState 依赖 route.query 与 router.currentRoute：筛选条件记忆走 URL
const routerState = vi.hoisted(() => ({
  route: { query: {} as Record<string, string>, path: '/points' },
  replace: vi.fn(),
  push: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerState.push, replace: routerState.replace, currentRoute: { value: routerState.route } }),
  useRoute: () => routerState.route,
}))

vi.mock('@/composables/devices/usePoints', async (importOriginal) => ({
  // 保留真实导出：pointsScopeOf 是视图判断「是否换数据范围」的依据，不能在测试里另造一份口径
  ...(await importOriginal<typeof import('@/composables/devices/usePoints')>()),
  usePoints: () => {
    const selection = ref(selState.rows)
    formState.showForm = formState.showForm ?? ref(false)
    return {
    devices: ref([
      { id: 'd1', name: 'dianbiao1', bus: 'bus1', protocol: 'modbus' },
      { id: 'd2', name: 'shuibiao2', bus: 'bus2', protocol: 'dlt645' },
    ]),
    points: pointsState,
    // 清单表格实际数据源 = 配置点位 + 模板展开点位；跨设备用例可替换此快照
    mergedPoints: mergedRowsState,
    allDevices: allDevicesState,
    allDevicesIncomplete: allDevicesIncompleteState,
    loading: ref(false),
    // 失败态：默认无错误；需要断言失败分支的用例再改这个 ref
    loadError: loadErrorState,
    selectedDevice: selectedDeviceState,
    currentDeviceName: ref('dianbiao1'),
    selection,
    pointForm: reactive({ id: '', name: '', bus: '', protocol: 'modbus', address: '', slave_id: 1, address_num: 0 }),
    pointFormRef: ref(null),
    pointRules: {},
    formMode: ref('create' as 'create' | 'edit'),
    submitting: ref(false),
    showForm: formState.showForm,
    showImport: ref(importState.show),
    importText: ref(''),
    importing: ref(importState.importing),
    importProgress: reactive({
      completed: importState.completed,
      total: importState.total,
      running: importState.running,
    }),
    showCopy: ref(false),
    exportingPoints: ref(false),
    doExportPoints: mockDoExportPoints,
    protocolLabel: { modbus: 'Modbus', dlt645: 'DLT645', cjt188: 'CJT188' },
    protocolType: () => 'info',
    protocolOptions: [
      { value: 'modbus', label: 'Modbus' },
      { value: 'dlt645', label: 'DLT645' },
    ],
    onSelectionChange: (rows: Array<{ id: string }>) => {
      selection.value = rows
      mockOnSelectionChange(rows)
    },
    loadDevices: mockLoadDevices,
    loadPoints: mockLoadPoints,
    readPoint: mockReadPoint,
    removePoint: mockRemovePoint,
    batchDelete: mockBatchDelete,
    doImport: mockDoImport,
    openCreate: mockOpenCreate,
    openEdit: mockOpenEdit,
    resetForm: formState.resetForm,
    submitPoint: formState.submitPoint,
    inheritFromDevice: mockInheritFromDevice,
    formDeviceId: ref('d1'),
    formDeviceName: ref('dianbiao1'),
    toggleWritable: vi.fn().mockResolvedValue(true),
    savePointField: mockSavePointField,
    }
  },
}))

// 采集质量快照：默认无记录（列显示「暂无数据」）；需要断言质量列/筛选时按需替换
const backoffState = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  load: vi.fn(),
}))

vi.mock('@/composables/data/usePointBackoff', async (importOriginal) => {
  const { ref } = await import('vue')
  const actual = await importOriginal<typeof import('@/composables/data/usePointBackoff')>()
  return {
    // isPointAbnormal 等口径必须是真实实现，否则筛选测试验证的是桩的口径
    ...actual,
    usePointBackoff: () => ({
      points: ref(backoffState.rows),
      loading: ref(false),
      error: ref(''),
      stats: ref({ total: backoffState.rows.length, backingOff: 0, failing: 0, normal: 0 }),
      load: backoffState.load,
    }),
  }
})

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }
})

// 设备抽屉自带一套 useDevices（会真打设备/模板/配置接口）：本页只验证接线，用桩替换
vi.mock('@/views/devices/dialogs/DeviceEditDrawer.vue', () => ({
  default: {
    name: 'DeviceEditDrawer',
    props: ['modelValue', 'deviceId'],
    emits: ['update:modelValue', 'saved'],
    template: '<div class="device-edit-drawer-stub" />',
  },
}))

async function settle() {
  await flushPromises()
  await nextTick()
}

/** 文本筛选输入有防抖窗口：等窗口过去再断言（时长取自组件导出，不写死） */
async function settleAfterTyping() {
  await new Promise((resolve) => setTimeout(resolve, INPUT_DEBOUNCE_MS))
  await settle()
}

describe('Points.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    selState.rows = []
    loadErrorState.value = ''
    allDevicesState.value = false
    allDevicesIncompleteState.value = null
    mergedRowsState.value = [defaultRow()]
    pointsState.value = [defaultRow()]
    selectedDeviceState.value = 'd1'
    Object.assign(importState, { show: false, importing: false, completed: 0, total: 0, running: false })
    localStorage.clear()
    // 表格偏好是模块级单例，不重置会让上一条用例的隐藏列/密度泄漏到下一条
    __resetTablePrefsForTests()
    routerState.route = { query: {}, path: '/points' }
    backoffState.rows = []
    if (formState.showForm) formState.showForm.value = false
  })

  it('单点表单：提交接到 submitPoint，取消走未保存守卫并重置表单', async () => {
    // 壳层统一后 footer 只剩一份：窄屏弹窗与宽屏检查器走同一组按钮，
    // 提交/取消/关闭重置的接线断掉会静默失效（按钮点得动但没反应）。
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    // 表单本体现在是点位工作区：先点「新增点位」把它挂出来
    Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('新增点位'))!.click()
    await settle()
    // 表单开关由 mock 的 usePoints 提供：再打开表单壳
    formState.showForm!.value = true
    await settle()
    const buttons = Array.from(document.body.querySelectorAll('button'))
    const submit = buttons.find((b) => b.textContent?.trim() === '创建')!
    const cancel = buttons.find((b) => b.textContent?.trim() === '取消')!
    expect(submit, '应能找到提交按钮').toBeTruthy()
    expect(cancel, '应能找到取消按钮').toBeTruthy()

    submit.click()
    await settle()
    expect(formState.submitPoint).toHaveBeenCalledTimes(1)

    cancel.click()
    await settle()
    expect(formState.showForm!.value).toBe(false)
    expect(formState.resetForm).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('点位表单里的「修改设备总线」在本页开设备抽屉，保存后重刷继承字段', async () => {
    // 现场风险：原来只有一个跳设备清单的深链，用户要记住设备名再搜一遍；
    // 抽屉打开后保存成功必须重刷表单继承字段，否则表单还显示旧总线。
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('新增点位'))!.click()
    await settle()
    formState.showForm!.value = true
    await settle()

    const entry = Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === '修改设备总线')
    expect(entry, '点位表单应给出就地入口').toBeTruthy()
    entry!.click()
    await settle()

    const drawer = wrapper.findComponent(DeviceEditDrawer)
    expect(drawer.exists(), '应在本页打开设备抽屉').toBe(true)
    expect(drawer.props('deviceId')).toBe('d1')

    drawer.vm.$emit('saved', 'd1')
    await settle()
    expect(mockLoadDevices).toHaveBeenCalled()
    expect(mockInheritFromDevice).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('「新建设备」统一打开接入工作台（设备 Hub › 快速接入），不再就地弹设备表单', async () => {    // 现场风险：设备不在下拉里时用户要跳去设备页再回来，链路断在这里；
    // 三处「就地建设备」入口已统一到工作台，避免又出现第二套设备创建口径。
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    const entry = wrapper.findAll('button').find((b) => b.text().includes('新建设备'))
    expect(entry, '工具栏应有「新建设备」入口').toBeTruthy()
    await entry!.trigger('click')
    await settle()

    expect(routerState.push).toHaveBeenCalledWith({
      name: 'DeviceHub',
      query: { tab: 'quick-setup' },
    })
    wrapper.unmount()
  })

  it('renders count badge in toolbar without duplicating the page title', async () => {
    const wrapper = mount(Points)
    await settle()
    const text = wrapper.text()
    // 页面标题由 HubShell 按页签（点位清单）渲染，卡片头只留数量与操作
    expect(text).not.toContain('点位管理')
    expect(wrapper.find('.list-toolbar').exists()).toBe(true)
    expect(text).toContain('1 个')
  })

  it('renders toolbar buttons with clear hierarchy', async () => {
    const wrapper = mount(Points)
    await settle()
    const text = wrapper.text()
    // 主操作直接露出，刷新降为图标按钮（文案挂在 aria-label 上）
    expect(wrapper.find('button[aria-label="刷新"]').exists()).toBe(true)
    expect(text).toContain('新增点位')
    // R10：粘贴 / 序列 / CSV / 克隆 / 查找替换 / 偏移 / 表计修复收敛为单一「批量」入口
    expect(text).toContain('批量')
    expect(text).not.toContain('批量导入')
    expect(text).not.toContain('JSON 批量导入')
    expect(text).toContain('更多')
    // 低频操作收进"更多"，不再和主操作争夺注意力
    expect(text).not.toContain('批量生成')
    expect(text).not.toContain('复制到其他设备')
  })

  it('展开更多操作后只剩地址换算与虚拟点位，批量能力不再散落在下拉里', async () => {
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    const more = wrapper.findAll('button').find((b) => b.text().trim() === '更多')
    await more!.trigger('click')
    await settle()
    const bodyText = document.body.textContent || ''
    expect(bodyText).toContain('地址换算')
    expect(bodyText).toContain('虚拟点位 / 公式派生')
    expect(bodyText).not.toContain('复制到其他设备')
    expect(bodyText).not.toContain('批量生成')
    wrapper.unmount()
  })

  /**
   * 防静默失效守护：弹窗/抽屉组件曾因不在 src/components/ 下、又没显式 import，
   * 被 unplugin-vue-components 漏掉，按钮点得动但弹窗永不出现。这里挂真实组件
   * （不再用 stubs 掩盖），断言入口确实把面板打开了。
   */
  it('更多操作 → 地址换算，独立抽屉真正打开', async () => {
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    // 页面上有多个下拉（批量导出 / 更多操作），按触发文案定位，避免下标耦合
    const more = wrapper.findAllComponents(ElDropdown).find((d) => d.text().trim() === '更多')
    more!.vm.$emit('command', 'addr-calculator')
    await settle()
    const tools = wrapper.findComponent(PointTools)
    expect(tools.exists()).toBe(true)
    expect(document.body.textContent || '').toContain('地址换算')
    wrapper.unmount()
  })

  it('工具栏「批量」按钮打开统一批量面板（默认粘贴段），内嵌表格以生成模式真正打开', async () => {
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    const entry = wrapper.findAll('button').find((b) => b.text().trim() === '批量')
    expect(entry, '工具栏应只留一个「批量」入口').toBeTruthy()
    await entry!.trigger('click')
    await settle()

    const hub = wrapper.findComponent(PointBatchDrawer)
    expect(hub.exists()).toBe(true)
    expect(hub.props('modelValue')).toBe(true)
    expect(hub.props('initialSegment')).toBe('paste')

    const drawer = wrapper.findComponent(PointBatchEditDrawer)
    expect(drawer.exists()).toBe(true)
    expect(drawer.props('mode')).toBe('generate')
    expect(drawer.props('embedded')).toBe(true)
    wrapper.unmount()
  })

  it('导出面板默认范围为当前设备，确认后把范围与 id 集合传给导出逻辑', async () => {
    const wrapper = mount(Points)
    await settle()
    const exportButton = wrapper.findAll('button').find((b) => b.text().includes('导出'))
    expect(exportButton, '工具栏应有导出按钮').toBeTruthy()
    await exportButton!.trigger('click')
    await settle()

    // 面板 teleport 到 body，wrapper 内找不到确认按钮；按专属 class 在 document 中定位
    const confirmButton = document.querySelector<HTMLButtonElement>('.export-confirm')
    expect(confirmButton, '弹出面板应有确认导出按钮').toBeTruthy()
    confirmButton!.click()
    await settle()

    expect(mockDoExportPoints).toHaveBeenCalledWith('csv-basic', {
      scope: 'device',
      ids: ['p1'],
    })
    document.body.innerHTML = ''
  })

  it('全部设备视图按设备名/设备 ID 跨设备检索，导出使用全部命中的显式点位', async () => {
    allDevicesState.value = true
    allDevicesIncompleteState.value = false
    const rows = [
      { ...defaultRow(), id: 'p1', deviceId: 'd1', _deviceName: '一号表' },
      { ...defaultRow(), id: 'p2', deviceId: 'd2', _deviceName: '二号表', name: 'shuiya' },
    ]
    mergedRowsState.value = rows
    pointsState.value = rows
    const wrapper = mount(Points)
    await settle()

    const input = wrapper.get('input[aria-label="搜索点位"]')
    await input.setValue('二号表')
    await settleAfterTyping()
    expect(wrapper.text()).toContain('p2')
    expect(wrapper.text()).not.toContain('dianya')

    await input.setValue('d1')
    await settleAfterTyping()
    expect(wrapper.text()).toContain('p1')
    expect(wrapper.text()).not.toContain('shuiya')

    await input.setValue('')
    await settleAfterTyping()
    const exportButton = wrapper.findAll('button').find((b) => b.text().includes('导出'))!
    await exportButton.trigger('click')
    await settle()
    // 范围选项使用真实 radio：直接点击“当前筛选结果”对应文案所在 label。
    const filteredLabel = Array.from(document.querySelectorAll('label')).find((el) => el.textContent?.includes('当前筛选结果'))
    expect(filteredLabel, '应有当前筛选导出选项').toBeTruthy()
    filteredLabel!.click()
    await settle()
    document.querySelector<HTMLButtonElement>('.export-confirm')!.click()
    await settle()

    expect(mockDoExportPoints).toHaveBeenCalledWith('csv-basic', { scope: 'filtered', ids: ['p1', 'p2'] })
    document.body.innerHTML = ''
    wrapper.unmount()
  })

  it('全部设备快照不完整时禁用当前筛选导出，避免部分结果冒充全量', async () => {
    allDevicesState.value = true
    allDevicesIncompleteState.value = true
    const wrapper = mount(Points)
    await settle()
    expect(wrapper.text()).toContain('全部设备数据不完整')

    const exportButton = wrapper.findAll('button').find((b) => b.text().includes('导出'))!
    await exportButton.trigger('click')
    await settle()
    const filteredLabel = Array.from(document.querySelectorAll('label')).find((el) => el.textContent?.includes('当前筛选结果'))
    filteredLabel!.click()
    await settle()
    const confirm = document.querySelector<HTMLButtonElement>('.export-confirm')!
    expect(confirm.disabled).toBe(true)
    document.body.innerHTML = ''
    wrapper.unmount()
  })

  it('双击名称单元格就地修改并提交，无需打开弹窗', async () => {
    const wrapper = mount(Points)
    await settle()

    const row = wrapper.findAll('.el-table__body tr')[0]!
    // 按内容定位名称列：列顺序/窄屏隐藏列会变，硬编码下标（旧：td[3]）易失效
    const nameCell = row.findAll('td').find((td) => td.text().includes('dianya'))!
    expect(nameCell, '应能定位到名称单元格').toBeTruthy()

    await nameCell.get('.iec-view').trigger('dblclick')
    await nextTick()
    const input = nameCell.get('input')
    await input.setValue('dianya2')
    await input.trigger('keydown', { key: 'Enter' })
    await settle()

    expect(mockSavePointField).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1' }),
      { name: 'dianya2' },
    )
    expect(mockOpenEdit).not.toHaveBeenCalled()
  })

  it('行操作只露编辑，读取/删除收进更多菜单', async () => {
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    const row = wrapper.findAll('.el-table__body tr')[0]!
    expect(row.text()).toContain('编辑')
    expect(row.text()).toContain('更多')
    // 不再平铺 3 个同权重按钮
    expect(row.text()).not.toContain('删除')

    const more = row.findAll('button').find((b) => b.text().includes('更多'))
    await more!.trigger('click')
    await settle()
    expect(document.body.textContent).toContain('读取当前值')
    expect(document.body.textContent).toContain('删除点位')
    wrapper.unmount()
  })

  it('点位表展示变比列，现场可直接核对 CT/PT', async () => {
    const wrapper = mount(Points)
    await settle()
    expect(wrapper.find('.el-table__header').text()).toContain('变比')
    wrapper.unmount()
  })

  it('通信质量列：展示后端退避快照里的质量与连续失败次数', async () => {
    // 现场风险：读不到数时只能跳到退避监控页逐个对点位 ID，排查链路断在清单外。
    backoffState.rows = [
      {
        pointId: 'p1', deviceId: 'd1', quality: 'bad', consecutive_failures: 3, backing_off: true,
        base_interval_ms: 1000, current_interval_ms: 4000, last_good_ts: 0,
      },
    ]
    const wrapper = mount(Points)
    await settle()

    expect(wrapper.find('.el-table__header').text()).toContain('通信质量')
    const row = wrapper.findAll('.el-table__body tr')[0]!
    expect(row.text()).toContain('坏值')
    expect(row.text()).toContain('连续失败 3 次')
    wrapper.unmount()
  })

  it('「只看异常」筛选：只留退避快照里异常的点位', async () => {
    mergedRowsState.value = [
      { ...defaultRow(), id: 'p1', name: 'dianya' },
      { ...defaultRow(), id: 'p2', name: 'dianliu' },
    ]
    pointsState.value = mergedRowsState.value
    backoffState.rows = [
      {
        pointId: 'p1', deviceId: 'd1', quality: 'bad', consecutive_failures: 2, backing_off: false,
        base_interval_ms: 1000, current_interval_ms: 1000, last_good_ts: 0,
      },
      {
        pointId: 'p2', deviceId: 'd1', quality: 'good', consecutive_failures: 0, backing_off: false,
        base_interval_ms: 1000, current_interval_ms: 1000, last_good_ts: 1,
      },
    ]
    routerState.route = { query: { quality: 'abnormal' }, path: '/points' }
    const wrapper = mount(Points)
    await settle()

    expect(wrapper.text()).toContain('dianya')
    expect(wrapper.text()).not.toContain('dianliu')
    wrapper.unmount()
  })

  it('renders point table with point id and name', async () => {
    const wrapper = mount(Points)
    await settle()
    const text = wrapper.text()
    expect(text).toContain('p1')
    expect(text).toContain('dianya')
  })

  it('clicking refresh button calls loadPoints', async () => {
    const wrapper = mount(Points)
    await settle()
    const btn = wrapper.find('button[aria-label="刷新"]')
    expect(btn.exists()).toBe(true)
    await btn.trigger('click')
    expect(mockLoadPoints).toHaveBeenCalled()
  })

  it('clicking add-point button calls openCreate', async () => {
    const wrapper = mount(Points)
    await settle()
    const btn = wrapper.findAll('button').find((b) => b.text().includes('新增点位'))
    expect(btn).toBeTruthy()
    await btn!.trigger('click')
    // 表单在点位工作区里：先把工作区挂出来再打开空白表单
    await settle()
    expect(mockOpenCreate).toHaveBeenCalled()
  })

  it('关键词搜索按 ID/名称过滤，无命中时给出明确空态', async () => {
    const wrapper = mount(Points)
    await settle()

    await wrapper.get('input[aria-label="搜索点位"]').setValue('dianya')
    await settleAfterTyping()
    expect(wrapper.text()).toContain('p1')

    await wrapper.get('input[aria-label="搜索点位"]').setValue('不存在的点位')
    await settleAfterTyping()
    // 空态必须说明「是搜索没命中」，而不是笼统的「该设备暂无点位」
    expect(wrapper.text()).toContain('没有符合当前筛选条件的点位')

    await wrapper.get('input[aria-label="搜索点位"]').setValue('')
    await settleAfterTyping()
    expect(wrapper.text()).toContain('dianya')
  })

  it('有数据时渲染分页并展示命中总数', async () => {
    const wrapper = mount(Points)
    await settle()

    expect(wrapper.find('.table-pager').exists()).toBe(true)
    expect(wrapper.find('.el-pagination').exists()).toBe(true)
    expect(wrapper.find('.table-pager').text()).toContain('1')
  })

  it('从 URL 还原设备与关键词（刷新/切页后筛选不丢）', async () => {
    routerState.route = { query: { fdevice: 'd2', kw: 'p1' }, path: '/points' }
    const wrapper = mount(Points)
    await settle()

    expect((wrapper.get('input[aria-label="搜索点位"]').element as HTMLInputElement).value).toBe('p1')
    // 设备下拉停在 URL 指定设备，而不是被 composable 的默认选中覆盖
    expect(wrapper.text()).toContain('shuibiao2')
    expect(mockLoadPoints).toHaveBeenCalled()
  })

  it('恢复本地表格偏好：隐藏列不渲染、紧凑密度生效', async () => {
    // 偏好已拆分为两个来源（见 useTablePrefs）：列显隐按表记忆，密度全站共享
    localStorage.setItem('gateway.table-prefs.cols.points', JSON.stringify(['bus']))
    localStorage.setItem('gateway.table-prefs.density', 'compact')
    __resetTablePrefsForTests()
    const wrapper = mount(Points)
    await settle()

    const headers = wrapper.findAll('.el-table__header th').map((th) => th.text())
    expect(headers).toContain('点位 ID')
    expect(headers).not.toContain('总线')
    expect(wrapper.find('.el-table--small').exists()).toBe(true)
  })

  it('表格显示设置提供列显隐与密度切换入口', async () => {
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()
    await wrapper.find('button[aria-label="表格显示设置"]').trigger('click')
    await settle()

    const body = document.body.textContent || ''
    expect(body).toContain('显示列')
    expect(body).toContain('行密度')
    expect(body).toContain('紧凑')
    wrapper.unmount()
  })

  it('搜索框在已选设备时可用', async () => {
    const wrapper = mount(Points)
    await settle()
    expect(wrapper.get('input[aria-label="搜索点位"]').attributes('disabled')).toBeUndefined()
  })

  it('未选中时不渲染批量条，工具栏也不出现灰色禁用的批量按钮', async () => {
    const wrapper = mount(Points)
    await settle()
    expect(wrapper.find('.selection-bar').exists()).toBe(false)
    // 批量动作只在有勾选时才出现，避免常驻 disabled 按钮占位
    expect(wrapper.text()).not.toContain('批量删除')
    expect(wrapper.text()).not.toContain('批量修改')
  })

  it('勾选后出现批量条，显示已选数量与批量动作', async () => {
    const wrapper = mount(Points)
    await settle()

    await wrapper.findAll('.el-checkbox__original')[1]!.setValue(true)
    await settle()

    const bar = wrapper.find('.selection-bar')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('已选')
    expect(bar.text()).toContain('1')
    expect(bar.text()).toContain('批量删除')
    expect(bar.text()).toContain('批量修改')
    // 单页时不显示跨页提示
    expect(bar.text()).not.toContain('可跨页勾选')
  })

  it('同范围刷新保留跨页勾选（行对象换成新快照），换设备范围才清空', async () => {
    const wrapper = mount(Points)
    await settle()
    await wrapper.findAll('.el-checkbox__original')[1]!.setValue(true)
    await settle()
    expect(wrapper.find('.selection-bar').text()).toContain('已选')

    // 保存单个点位后自动重拉：范围没变，勾选必须留着，否则跨页批量操作要重选一遍
    const refreshed = [{ ...defaultRow(), name: 'dianya-已改名' }]
    pointsState.value = refreshed
    mergedRowsState.value = refreshed
    await settle()
    expect(wrapper.find('.selection-bar').exists()).toBe(true)
    // 行对象必须换成新快照：批量操作不能作用在过期数据上
    expect(mockOnSelectionChange).toHaveBeenLastCalledWith([expect.objectContaining({ name: 'dianya-已改名' })])

    // 换设备 = 换数据范围：旧 id 在新范围里没有意义，必须清空
    selectedDeviceState.value = 'd2'
    pointsState.value = [{ ...defaultRow(), id: 'p9' }]
    mergedRowsState.value = [{ ...defaultRow(), id: 'p9' }]
    await settle()
    expect(wrapper.find('.selection-bar').exists()).toBe(false)
    expect(mockOnSelectionChange).toHaveBeenLastCalledWith([])
  })

  it('点击批量删除调用 batchDelete', async () => {
    const wrapper = mount(Points)
    await settle()
    await wrapper.findAll('.el-checkbox__original')[1]!.setValue(true)
    await settle()

    const btn = wrapper.find('.selection-bar').findAll('button').find((b) => b.text().includes('批量删除'))
    expect(btn).toBeTruthy()
    await btn!.trigger('click')
    expect(mockBatchDelete).toHaveBeenCalledTimes(1)
  })

  it('取消选择清空勾选并收起批量条', async () => {
    const wrapper = mount(Points)
    await settle()
    await wrapper.findAll('.el-checkbox__original')[1]!.setValue(true)
    await settle()
    expect(wrapper.find('.selection-bar').exists()).toBe(true)

    const clear = wrapper.find('.selection-bar').findAll('button').find((b) => b.text().includes('取消选择'))
    await clear!.trigger('click')
    await settle()

    expect(wrapper.find('.selection-bar').exists()).toBe(false)
    expect(mockOnSelectionChange).toHaveBeenLastCalledWith([])
  })

  it('批量面板的 CSV 段在点位清单抽屉内打开复用的导入组件，不再跳离当前清单', async () => {
    // R10：导入不再是独立抽屉，?tool=csv 直达批量面板的 CSV 段
    routerState.route = { query: { tool: 'csv' }, path: '/points' }
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()

    const hub = wrapper.findComponent(PointBatchDrawer)
    expect(hub.props('modelValue')).toBe(true)
    const branch = wrapper.findComponent(PointImportBranch)
    expect(branch.exists()).toBe(true)
    expect(branch.props('embedded')).toBe(true)
    expect(routerState.push).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('旧深链 ?tool=point-clone 落到批量面板的克隆段，不再另开工具抽屉', async () => {
    routerState.route = { query: { tool: 'point-clone' }, path: '/points' }
    const wrapper = mount(Points, { attachTo: document.body })
    await settle()

    const hub = wrapper.findComponent(PointBatchDrawer)
    expect(hub.props('modelValue')).toBe(true)
    expect(hub.props('initialSegment')).toBe('point-clone')
    expect(wrapper.findComponent(PointTools).exists()).toBe(false)
    wrapper.unmount()
  })

  it('批量修改打开统一表格，并把勾选行传入更新模式', async () => {
    const wrapper = mount(Points)
    await settle()
    await wrapper.findAll('.el-checkbox__original')[1]!.setValue(true)
    await settle()

    const btn = wrapper.find('.selection-bar').findAll('button').find((b) => b.text().includes('批量修改'))
    await btn!.trigger('click')
    await settle()

    const drawer = wrapper.findComponent(PointBatchEditDrawer)
    expect(drawer.exists()).toBe(true)
    expect(drawer.props('modelValue')).toBe(true)
    expect(drawer.props('mode')).toBe('edit')
    expect(drawer.props('selection')).toHaveLength(1)
  })
})