import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import MeterAddressRepairDrawer from './MeterAddressRepairDrawer.vue'
import type { DeviceConfig, PointConfig } from '@/api/types'

const mocks = vi.hoisted(() => ({
  exportPoints: vi.fn(),
  getPointAddressIndex: vi.fn(),
  getConfig: vi.fn(),
  listDevices: vi.fn(),
  batchEditPoints: vi.fn(),
  createPoint: vi.fn(),
  updatePoint: vi.fn(),
  downloadTableCsv: vi.fn(),
}))

vi.mock('@/api/acquisition/points', () => ({
  exportPoints: mocks.exportPoints,
  getPointAddressIndex: mocks.getPointAddressIndex,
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

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button'))
    .find((button) => button.textContent?.trim().includes(label)) as HTMLButtonElement | undefined
}

function selectFirstRepairRow(): void {
  const box = document.body.querySelector('.repair-table-section .el-table__body tbody input[type="checkbox"]') as HTMLInputElement | null
  box!.click()
}

describe('MeterAddressRepairDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    mocks.exportPoints.mockResolvedValue({ total: 1, points: [point()] })
    // 默认模拟旧网关：没有轻量寻址索引，扫描退回 export。
    mocks.getPointAddressIndex.mockRejectedValue(new Error('404 not found'))
    mocks.getConfig.mockResolvedValue({ devices: [device], buses: [] })
    mocks.listDevices.mockResolvedValue([device])
  })

  it('扫描展示前后对照；写回需要显式勾选，初始不调用写入 API', async () => {
    const wrapper = await mountDrawer()
    const text = document.body.textContent || ''
    expect(text).toContain('表计地址误存扫描与修复')
    expect(text).toContain('00010000')
    expect(text).toContain('000000000001')
    expect(text).toContain('可核对迁移 1')
    expect(text).toContain('可勾选修复')
    expect(text).toContain('应用修复（0）')
    expect(mocks.exportPoints).toHaveBeenCalledTimes(1)
    expect(mocks.getConfig).toHaveBeenCalledTimes(1)
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    expect(mocks.createPoint).not.toHaveBeenCalled()
    expect(mocks.updatePoint).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('全量 export 失败时降级当前点位并明确不是全库结果，仍不写配置', async () => {
    mocks.exportPoints.mockRejectedValue(new Error('forbidden: point export scope required'))
    const wrapper = await mountDrawer([point({ id: 'current-only' })])
    const text = document.body.textContent || ''
    expect(text).toContain('已降级为当前页面传入的点位')
    expect(text).toContain('这不是全库扫描结果')
    expect(text).toContain('current-only')
    expect(text).toContain('可核对迁移 0')
    expect(text).toContain('索引不完整 1')
    expect(text).toContain('无法排除未返回点位已占用该 data_id')
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('全量 export 的 total 与点位数不一致时不信任快照，不显示 ready', async () => {
    mocks.exportPoints.mockResolvedValue({ total: 2, points: [point({ id: 'truncated' })] })
    const wrapper = await mountDrawer([point({ id: 'truncated' })])
    const text = document.body.textContent || ''
    expect(text).toContain('export 响应不完整')
    expect(text).toContain('可核对迁移 0')
    expect(text).toContain('索引不完整 1')
    expect(text).toContain('需人工核对')
    wrapper.unmount()
  })

  it('界面展示已有 data_id 占用者和冲突汇总，且仍不写配置', async () => {
    mocks.exportPoints.mockResolvedValue({
      total: 2,
      points: [
        point({ id: 'misplaced' }),
        point({ id: 'already-using-di', data_id: '00010000' }),
      ],
    })
    const wrapper = await mountDrawer()
    const text = document.body.textContent || ''
    expect(text).toContain('已有 DI 冲突 1')
    expect(text).toContain('already-using-di')
    expect(text).toContain('迁移后会重复采集')
    expect(text).toContain('可核对迁移 0')
    expect(mocks.updatePoint).not.toHaveBeenCalled()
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

  it('轻量寻址索引可用时无需 export 也能完成扫描，并排除模板展开 DI 占用', async () => {
    mocks.exportPoints.mockRejectedValue(new Error('forbidden: export scope required'))
    mocks.getPointAddressIndex.mockResolvedValue({
      total: 2,
      explicit_total: 1,
      template_total: 1,
      template_expanded: true,
      template_error: null,
      points: [
        { id: 'p1', device_id: 'meter1', protocol: 'dlt645', data_id: null, address: '00010000', bus: 'COM1', name: '电量', source: 'config' },
        { id: 'meter1_模板电量', device_id: 'meter1', protocol: 'dlt645', data_id: '00010000', address: '00010000', bus: 'COM1', name: '模板电量', source: 'template' },
      ],
    })
    const wrapper = await mountDrawer([point()])
    const text = document.body.textContent || ''
    expect(mocks.getPointAddressIndex).toHaveBeenCalledTimes(1)
    expect(text).not.toContain('这不是全库扫描结果')
    expect(text).toContain('运行期索引 2')
    expect(text).toContain('已有 DI 冲突 1')
    expect(text).toContain('meter1_模板电量')
    expect(text).toContain('可核对迁移 0')
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('索引模板展开失败时保守阻断，不把显式点位判定为 ready', async () => {
    mocks.getPointAddressIndex.mockResolvedValue({
      total: 1,
      explicit_total: 1,
      template_total: 0,
      template_expanded: false,
      template_error: 'template not found: broken',
      points: [
        { id: 'p1', device_id: 'meter1', protocol: 'dlt645', data_id: null, address: '00010000', bus: 'COM1', name: '电量', source: 'config' },
      ],
    })
    const wrapper = await mountDrawer([point()])
    const text = document.body.textContent || ''
    expect(text).toContain('未能展开全部模板设备')
    expect(text).toContain('索引不完整 1')
    expect(text).toContain('可核对迁移 0')
    wrapper.unmount()
  })

  it('数千条结果按页渲染；翻页保留勾选，筛选后回到第一页，CSV 始终导出完整扫描结果', async () => {
    const many = Array.from({ length: 65 }, (_, index) => point({
      id: `p${String(index + 1).padStart(3, '0')}`,
      name: `电量${index + 1}`,
      address: (0x00010000 + index).toString(16).padStart(8, '0'),
      data_id: null,
    }))
    mocks.exportPoints.mockResolvedValue({ total: many.length, points: many })
    const wrapper = await mountDrawer(many)

    expect(document.body.querySelectorAll('.repair-table-section .el-table__body tbody tr')).toHaveLength(50)
    expect(document.body.textContent).toContain('筛选命中 65 项')
    expect(document.body.textContent).toContain('当前第 1 / 2 页')

    // 第一页全选 50 条，翻到第二页再选 15 条：跨页计数必须为 65。
    const selectPage = document.body.querySelector('.repair-table-section .el-table__header input[type="checkbox"]') as HTMLInputElement
    selectPage.click()
    await nextTick()
    expect(document.body.textContent).toContain('已跨页勾选 50 项')

    const next = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.repair-table-section .table-pager button'))
      .find((button) => button.getAttribute('aria-label')?.includes('下一页') || button.classList.contains('btn-next'))
    expect(next, '应有下一页按钮').toBeTruthy()
    next!.click()
    await flushPromises()
    await nextTick()
    expect(document.body.querySelectorAll('.repair-table-section .el-table__body tbody tr')).toHaveLength(15)
    const secondPageFirst = document.body.querySelector('.repair-table-section .el-table__body tbody input[type="checkbox"]') as HTMLInputElement
    secondPageFirst.click()
    await nextTick()
    expect(document.body.textContent).toContain('已跨页勾选 51 项')

    // 设备筛选变化应回到第一页；当前只有一台设备，改为只看人工核对以验证页码复位。
    const reviewBox = Array.from(document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      .find((box) => box.closest('label')?.textContent?.includes('只看需人工核对'))
    expect(reviewBox).toBeTruthy()
    reviewBox!.click()
    await nextTick()
    expect(document.body.textContent).toContain('当前设备/筛选条件下没有记录')

    findButton('导出预览 CSV')!.click()
    expect(mocks.downloadTableCsv).toHaveBeenCalledTimes(1)
    const [, filteredRows] = mocks.downloadTableCsv.mock.calls[0]!
    // 当前筛选为 0 行，但审计 CSV 仍保留完整 65 项，不能只导出当前页或筛选视图。
    expect(filteredRows).toHaveLength(65)
    reviewBox!.click()
    await nextTick()
    expect(document.body.textContent).toContain('当前第 1 / 2 页')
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

  it('勾选后先展示最终 diff，未二次确认时不写回', async () => {
    const wrapper = await mountDrawer()
    selectFirstRepairRow()
    await nextTick()

    const apply = findButton('应用修复（1）')
    expect(apply).toBeTruthy()
    apply!.click()
    await flushPromises()

    const diff = document.querySelector('[data-testid="repair-diff"]')
    expect(diff?.textContent).toContain('p1')
    expect(diff?.textContent).toContain('00010000')
    expect(diff?.textContent).toContain('000000000001')
    expect(document.body.textContent).toContain('确认写入 1 项')
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('二次确认后按最新快照写回，保留 point.id 且只改 address / data_id', async () => {
    mocks.batchEditPoints.mockResolvedValue({
      status: 'ok',
      accepted: 1,
      skipped: 0,
      errors: 0,
      saved: true,
      results: [{ action: 'update', id: 'p1', status: 'accepted', reason_code: 'updated', reason: '已写入配置' }],
    })
    const wrapper = await mountDrawer()
    selectFirstRepairRow()
    await nextTick()
    findButton('应用修复（1）')!.click()
    await flushPromises()

    findButton('确认写入 1 项')!.click()
    await flushPromises()

    expect(mocks.batchEditPoints).toHaveBeenCalledTimes(1)
    const payload = mocks.batchEditPoints.mock.calls[0]![0]
    expect(payload.add).toEqual([])
    expect(payload.delete).toEqual([])
    expect(payload.update).toHaveLength(1)
    expect(payload.update[0]).toMatchObject({
      id: 'p1',
      address: '000000000001',
      data_id: '00010000',
    })
    // 其它字段来自最新完整配置，不能被裁剪成只有寻址字段。
    expect(payload.update[0].name).toBe('电量')
    expect(payload.update[0].bus).toBe('COM1')
    wrapper.unmount()
  })

  it('后端逐项跳过时在写回结果中展示原因，不清零为成功', async () => {
    mocks.batchEditPoints.mockResolvedValue({
      status: 'partial',
      accepted: 0,
      skipped: 1,
      errors: 0,
      saved: false,
      results: [{
        action: 'update',
        id: 'p1',
        status: 'skipped',
        reason_code: 'not_found',
        reason: '待更新 id 不存在，可能已被其它操作删除',
      }],
    })
    const wrapper = await mountDrawer()
    selectFirstRepairRow()
    await nextTick()
    findButton('应用修复（1）')!.click()
    await flushPromises()
    findButton('确认写入 1 项')!.click()
    await flushPromises()

    const panel = document.querySelector('[data-testid="repair-write-result"]')
    expect(panel?.textContent).toContain('已跳过')
    expect(panel?.textContent).toContain('not_found')
    expect(panel?.textContent).toContain('本次没有保存')
    wrapper.unmount()
  })

  it('确认时发现最新配置已变化则不写入任何条目', async () => {
    const wrapper = await mountDrawer()
    selectFirstRepairRow()
    await nextTick()
    findButton('应用修复（1）')!.click()
    await flushPromises()

    // 预览之后 data_id 已被补上：写回前重新扫描必须阻断。
    mocks.exportPoints.mockResolvedValue({ total: 1, points: [point({ data_id: '00010000' })] })
    findButton('确认写入 1 项')!.click()
    await flushPromises()

    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
    const panel = document.querySelector('[data-testid="repair-write-result"]')
    expect(panel?.textContent).toContain('最新扫描中该点位不再缺 data_id')
    expect(panel?.textContent).toContain('本次没有保存')
    wrapper.unmount()
  })
})
