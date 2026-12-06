import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import MeterAddressRepairDrawer from './MeterAddressRepairDrawer.vue'
import type { DeviceConfig, PointConfig } from '@/api/types'

const mocks = vi.hoisted(() => ({
  exportPoints: vi.fn(),
  getConfig: vi.fn(),
  listDevices: vi.fn(),
  batchEditPoints: vi.fn(),
  createPoint: vi.fn(),
  updatePoint: vi.fn(),
  downloadTableCsv: vi.fn(),
}))

vi.mock('@/api/acquisition/points', () => ({
  exportPoints: mocks.exportPoints,
  batchEditPoints: mocks.batchEditPoints,
  createPoint: mocks.createPoint,
  updatePoint: mocks.updatePoint,
}))
vi.mock('@/api/uplink/config', () => ({ getConfig: mocks.getConfig }))
vi.mock('@/api/acquisition/devices', () => ({ listDevices: mocks.listDevices }))
vi.mock('@/utils/csv/exportCsv', () => ({ downloadTableCsv: mocks.downloadTableCsv }))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() } }
})

const device: DeviceConfig = {
  id: 'meter1', name: '1 号电表', bus: 'COM1', protocol: 'dlt645', address: '000000000001',
  slave_id: null, template: '', address_map: null, interval: 5,
}

function point(overrides: Partial<PointConfig> = {}): PointConfig {
  return {
    id: 'p1', name: '电量', device_id: 'meter1', bus: 'COM1', protocol: 'dlt645',
    address: '00010000', data_id: null, slave_id: null, address_num: null,
    function_code: null, data_type: 'u32', interval: 5, ...overrides,
  } as PointConfig
}

async function mountDrawer(points: PointConfig[] = [point()]) {
  const wrapper = mount(MeterAddressRepairDrawer, {
    attachTo: document.body,
    props: { modelValue: true, devices: [device], points },
  })
  await flushPromises()
  await nextTick()
  return wrapper
}

describe('MeterAddressRepairDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    mocks.exportPoints.mockResolvedValue({ total: 1, points: [point()] })
    mocks.getConfig.mockResolvedValue({ devices: [device], buses: [] })
    mocks.listDevices.mockResolvedValue([device])
  })

  it('扫描展示前后对照，且不调用任何写入 API', async () => {
    const wrapper = await mountDrawer()
    const text = document.body.textContent || ''
    expect(text).toContain('只读预览')
    expect(text).toContain('00010000')
    expect(text).toContain('000000000001')
    expect(text).toContain('可核对迁移 1')
    expect(text).toContain('待现场确认')
    expect(mocks.exportPoints).toHaveBeenCalledTimes(1)
    expect(mocks.getConfig).toHaveBeenCalledTimes(1)
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    expect(mocks.createPoint).not.toHaveBeenCalled()
    expect(mocks.updatePoint).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('应用修复')
    wrapper.unmount()
  })

  it('全量 export 失败时降级当前点位并明确不是全库结果，仍不写配置', async () => {
    mocks.exportPoints.mockRejectedValue(new Error('forbidden: point export scope required'))
    const wrapper = await mountDrawer([point({ id: 'current-only' })])
    const text = document.body.textContent || ''
    expect(text).toContain('已降级为当前页面传入的点位')
    expect(text).toContain('这不是全库扫描结果')
    expect(text).toContain('current-only')
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('全量失败且降级范围为空时明确“未完成扫描”，重试成功后才显示未发现异常', async () => {
    mocks.exportPoints.mockRejectedValue(new Error('forbidden'))
    mocks.getConfig.mockResolvedValue({ devices: [device], buses: [] })
    mocks.listDevices.mockResolvedValue([device])
    const wrapper = await mountDrawer([])
    expect(document.body.textContent).toContain('全量扫描未完成')
    expect(document.body.textContent).not.toContain('未发现缺 data_id')
    mocks.exportPoints.mockResolvedValue({ total: 0, points: [] })
    const retry = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === '重新扫描')
    expect(retry).toBeTruthy()
    retry!.click()
    await flushPromises()
    await nextTick()
    expect(document.body.textContent).toContain('未发现缺 data_id')
    wrapper.unmount()
  })

  it('导出的是扫描预览 CSV，不触发写入', async () => {
    const wrapper = await mountDrawer()
    const button = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('导出预览 CSV'))
    button!.click()
    expect(mocks.downloadTableCsv).toHaveBeenCalledTimes(1)
    const [header, rows, filename] = mocks.downloadTableCsv.mock.calls[0]!
    expect(filename).toMatch(/^meter-address-repair-preview-.*\.csv$/)
    expect(header).toContain('point_id')
    expect(rows[0]).toContain('p1')
    expect(rows[0]).toContain('电量')
    expect(rows[0]).toContain('00010000')
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
