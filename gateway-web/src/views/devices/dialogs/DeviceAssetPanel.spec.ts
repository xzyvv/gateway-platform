import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import DeviceAssetPanel from './DeviceAssetPanel.vue'

// vi.mock 工厂会被提升到文件顶部，直接引用顶层 const 会在初始化前触发 TDZ。
// vi.hoisted 把 mock 引用提升到 mock 注册之前。
const {
  mockGetAssetView,
  mockUpsertAssetView,
  mockError,
  mockSuccess,
} = vi.hoisted(() => ({
  mockGetAssetView: vi.fn(),
  mockUpsertAssetView: vi.fn(),
  mockError: vi.fn(),
  mockSuccess: vi.fn(),
}))

vi.mock('@/api/acquisition/deviceOps', () => ({
  getAssetView: (...args: unknown[]) => mockGetAssetView(...args),
  upsertAssetView: (...args: unknown[]) => mockUpsertAssetView(...args),
  ALL_TAGS: ['重要', '外协'],
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: { success: mockSuccess, error: mockError } }
})

/**
 * 资产面板（DeviceAssetPanel）的回归护栏。
 *
 * 面板原先有「第三栏 + 窄屏弹窗」两套壳，行为只在弹窗那套上有 spec；
 * 统一到 EditSurface 后壳只剩一份，spec 直接钉面板本身：
 * 加载回填、接口失败降级、快速切设备的旧响应不得覆盖、字段映射与保存结果。
 */

/** 读取指定 placeholder 的输入框当前值 */
function inputValue(wrapper: ReturnType<typeof mount>, placeholder: string): string {
  const input = wrapper.find(`input[placeholder="${placeholder}"]`).element as HTMLInputElement
  return input.value
}

async function settle() {
  await flushPromises()
  await nextTick()
}

function makeAsset(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: 'd1',
    assetNo: 'SN-001',
    vendor: '某厂',
    model: 'M1',
    location: '机房A',
    owner: '张三',
    purchasedAt: '2026-01-01',
    calibratedAt: '2026-06-01',
    tags: ['重要'],
    ...overrides,
  }
}

function mountPanel(deviceId = 'd1', canWrite = true) {
  return mount(DeviceAssetPanel, { props: { deviceId, canWrite } })
}

describe('DeviceAssetPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAssetView.mockResolvedValue(makeAsset())
    mockUpsertAssetView.mockResolvedValue(undefined)
  })

  it('打开时按 deviceId 拉取资产视图并回填', async () => {
    const wrapper = mountPanel()
    await settle()
    expect(mockGetAssetView).toHaveBeenCalledWith('d1')
    // 已登记的资产号应回填到表单
    expect(inputValue(wrapper, '请输入资产编号')).toBe('SN-001')
  })

  it('接口失败时按新增处理（空表单而不是崩溃）', async () => {
    mockGetAssetView.mockRejectedValue(new Error('404'))
    const wrapper = mountPanel('d2')
    await settle()
    expect(mockGetAssetView).toHaveBeenCalledWith('d2')
    expect(inputValue(wrapper, '请输入资产编号')).toBe('')
    expect(inputValue(wrapper, '请输入厂家')).toBe('')
  })

  it('快速切换设备时，旧设备的慢响应不能覆盖当前设备表单', async () => {
    let resolveFirst!: (value: ReturnType<typeof makeAsset>) => void
    const first = new Promise<ReturnType<typeof makeAsset>>((resolve) => { resolveFirst = resolve })
    // d1 先挂起；d2 立即返回独立资产号，便于确认最终展示的是当前设备。
    mockGetAssetView.mockImplementation((deviceId: string) => {
      if (deviceId === 'd1') return first
      return Promise.resolve(makeAsset({ deviceId: 'd2', assetNo: 'SN-D2-CURRENT' }))
    })
    const wrapper = mountPanel('d1')
    await nextTick()

    await wrapper.setProps({ deviceId: 'd2' })
    await settle()
    expect(inputValue(wrapper, '请输入资产编号')).toBe('SN-D2-CURRENT')

    resolveFirst(makeAsset({ deviceId: 'd1', assetNo: 'SN-D1-OLD' }))
    await settle()
    expect(inputValue(wrapper, '请输入资产编号')).toBe('SN-D2-CURRENT')
    wrapper.unmount()
  })

  it('保存时把表单值转成后端字段并通知宿主关闭', async () => {
    const wrapper = mountPanel()
    await settle()

    await wrapper.find('input[placeholder="请输入资产编号"]').setValue('SN-002')
    await settle()

    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存'))
    expect(saveBtn).toBeTruthy()
    await saveBtn!.trigger('click')
    await settle()

    expect(mockUpsertAssetView).toHaveBeenCalledWith({
      device_id: 'd1',
      asset_no: 'SN-002',
      vendor: '某厂',
      model: 'M1',
      location: '机房A',
      owner: '张三',
      purchased_at: '2026-01-01',
      calibrated_at: '2026-06-01',
      tags: ['重要'],
    })
    expect(mockSuccess).toHaveBeenCalledWith('资产信息已保存')
    // 保存成功后由宿主（EditSurface）关闭编辑面
    expect(wrapper.emitted('saved')).toHaveLength(1)
  })

  it('保存失败时提示错误且不通知关闭', async () => {
    mockUpsertAssetView.mockRejectedValue(new Error('网络异常'))
    const wrapper = mountPanel()
    await settle()

    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存'))
    expect(saveBtn).toBeTruthy()
    await saveBtn!.trigger('click')
    await settle()

    expect(mockError).toHaveBeenCalled()
    expect(wrapper.emitted('saved')).toBeUndefined()
  })

  it('无写权限时保存按钮禁用', async () => {
    const wrapper = mountPanel('d1', false)
    await settle()
    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存'))
    expect(saveBtn?.attributes('disabled')).toBeDefined()
  })

  it('取消只发 close，不发 saved（宿主据此区分放弃与已保存）', async () => {
    const wrapper = mountPanel()
    await settle()
    const cancelBtn = wrapper.findAll('button').find((b) => b.text().includes('取消'))
    await cancelBtn!.trigger('click')
    await settle()
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(wrapper.emitted('saved')).toBeUndefined()
  })
})
