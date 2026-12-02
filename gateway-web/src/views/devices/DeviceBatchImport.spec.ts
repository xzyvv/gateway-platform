import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElMessage, ElRadioGroup } from 'element-plus'

/**
 * 设备 / 点位批量导入页面级契约。
 *
 * 这些操作会成片改写现场配置：本套件挂真实父子组件，只 mock API 与下载副作用，
 * 守住无效行不下发、有效行请求体、部分失败呈现，以及粘贴 JSON 的校验边界。
 */
const mocks = vi.hoisted(() => ({
  listTemplates: vi.fn(),
  createDevice: vi.fn(),
  batchImportPoints: vi.fn(),
  exportPoints: vi.fn(),
  downloadTemplate: vi.fn(),
  downloadCsvText: vi.fn(),
  routerPush: vi.fn(),
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  }
})
vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.routerPush }) }))
vi.mock('@/api/acquisition/templates', () => ({ listTemplates: mocks.listTemplates }))
vi.mock('@/api/acquisition/devices', () => ({ createDevice: mocks.createDevice }))
vi.mock('@/api/acquisition/points', () => ({
  batchImportPoints: mocks.batchImportPoints,
  exportPoints: mocks.exportPoints,
}))
vi.mock('@/utils/csv/batchImportCsv', async () => {
  const actual = await vi.importActual<typeof import('@/utils/csv/batchImportCsv')>('@/utils/csv/batchImportCsv')
  return { ...actual, downloadTemplate: mocks.downloadTemplate }
})
vi.mock('@/utils/csv/exportCsv', () => ({ downloadCsvText: mocks.downloadCsvText }))

import DeviceBatchImport from './DeviceBatchImport.vue'
import DeviceImportBranch from './batchImport/DeviceImportBranch.vue'
import PointImportBranch from './batchImport/PointImportBranch.vue'
import ImportFileUpload from './batchImport/ImportFileUpload.vue'
import ImportValidatePreview from './batchImport/ImportValidatePreview.vue'
import ImportResultPanel from './batchImport/ImportResultPanel.vue'
import PointJsonInputStep from './batchImport/PointJsonInputStep.vue'
import DataTable from '@/components/DataTable.vue'
import type { DeviceConfig, PointConfig } from '@/api/types'

const HEADER = '设备名称,设备 ID,所属总线,协议,从站地址,模板,地址'
const JSON_PARTIAL = JSON.stringify([
  { id: 'p1', name: '温度', bus: 'bus1', protocol: 'modbus', address: '40001', slave_id: 1, interval: 10, on_change: false },
  { id: 'bad-point' },
])

async function settle() {
  await flushPromises()
  await nextTick()
}

function mountPage() {
  return mount(DeviceBatchImport)
}

function button(wrapper: ReturnType<typeof mountPage>, text: string) {
  const btn = wrapper.findAll('button').find((b) => b.text().trim() === text)
  expect(btn, `找不到按钮「${text}」`).toBeTruthy()
  return btn!
}

async function switchTarget(wrapper: ReturnType<typeof mountPage>, target: 'device' | 'point') {
  const group = wrapper.findAllComponents(ElRadioGroup)
    .find((g) => g.attributes('aria-label') === '导入对象')
  expect(group, '页面必须提供导入对象切换').toBeTruthy()
  group!.vm.$emit('update:modelValue', target)
  await settle()
}

async function switchPointMode(wrapper: ReturnType<typeof mountPage>, mode: 'csv' | 'json') {
  const group = wrapper.findAllComponents(ElRadioGroup)
    .find((g) => g.attributes('aria-label') === '导入方式')
  expect(group, '点位分支必须提供 CSV / JSON 切换').toBeTruthy()
  group!.vm.$emit('update:modelValue', mode)
  await settle()
}

/** 设备分支：上传真实 File，等待 FileReader 回写后进入校验预览。 */
async function deviceToPreview(wrapper: ReturnType<typeof mountPage>, csv: string) {
  await button(wrapper, '下一步').trigger('click')
  await settle()
  const file = new File([csv], 'devices.csv', { type: 'text/csv' })
  wrapper.findComponent(ImportFileUpload).vm.$emit('file-change', { name: file.name, raw: file })
  await vi.waitFor(() => {
    expect(wrapper.findComponent(ImportFileUpload).props('rawText')).toContain('设备名称')
  })
  await button(wrapper, '下一步').trigger('click')
  await settle()
}

function devicePreviewProps(wrapper: ReturnType<typeof mountPage>) {
  return wrapper.findComponent(ImportValidatePreview).props() as unknown as {
    total: number
    valid: number
    invalid: number
    rows: Array<{ id: string; valid: boolean; error?: string }>
  }
}

function pointPreviewProps(wrapper: ReturnType<typeof mountPage>) {
  return wrapper.findComponent(ImportValidatePreview).props() as unknown as {
    total: number
    valid: number
    invalid: number
    rows: Array<{ id: string; valid: boolean }>
  }
}

function tableRows(wrapper: ReturnType<typeof mountPage>, index: number) {
  const table = wrapper.findAllComponents(DataTable)[index]
  expect(table, `找不到第 ${index + 1} 张结果表`).toBeTruthy()
  return (table!.props() as unknown as { data: Array<Record<string, unknown>> }).data
}

describe('DeviceBatchImport 设备 / 点位批量导入', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listTemplates.mockReset().mockResolvedValue([
      { name: '温控模板', protocol: 'modbus-tcp', points: [] },
    ])
    mocks.createDevice.mockReset().mockResolvedValue({})
    mocks.batchImportPoints.mockReset().mockResolvedValue({ status: 'ok' })
    mocks.exportPoints.mockReset().mockResolvedValue({ total: 0, points: [] })
  })

  it('模板库协议传入设备校验，下载入口触发真实模板动作', async () => {
    const wrapper = mountPage()
    await settle()

    // 模板列表若没传到子分支，错误模板会绕过本地校验，直到批量写入才失败。
    expect(wrapper.findComponent(DeviceImportBranch).props('templates')).toEqual([
      { name: '温控模板', protocol: 'modbus-tcp' },
    ])
    await button(wrapper, '下载 CSV 模板').trigger('click')
    expect(mocks.downloadTemplate).toHaveBeenCalledOnce()
    expect(ElMessage.success).toHaveBeenCalledWith('模板已开始下载')
  })

  it('设备 CSV 校验后只写有效行，部分失败逐条呈现且历史不吞掉无效行', async () => {
    mocks.createDevice
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('设备 dev-fail 已存在'))
    const wrapper = mountPage()
    await settle()
    await deviceToPreview(wrapper, [
      HEADER,
      '温控器,dev-ok,TCP-1,modbus-tcp,7,温控模板,',
      '电表,dev-fail,TCP-1,modbus-tcp,8,温控模板,',
      ',dev-invalid,TCP-1,modbus-tcp,9,温控模板,',
    ].join('\n'))

    const preview = devicePreviewProps(wrapper)
    expect(preview).toMatchObject({ total: 3, valid: 2, invalid: 1 })
    expect(preview.rows[2]).toMatchObject({ id: 'dev-invalid', valid: false })
    expect(preview.rows[2]!.error).toContain('缺少设备名称')
    expect(wrapper.text()).toContain('共 3 行，有效 2 行，无效 1 行')

    await button(wrapper, '下一步').trigger('click')
    await settle()
    expect(wrapper.findComponent(ImportResultPanel).props('subTitle'))
      .toBe('共 2 台有效设备，跳过 1 台无效设备')
    await button(wrapper, '确认导入').trigger('click')
    await settle()

    // 无效行绝不能混入 POST；Modbus 从站必须转数字，空地址按从站补齐。
    expect(mocks.createDevice).toHaveBeenCalledTimes(2)
    const payloads = mocks.createDevice.mock.calls.map((call) => call[0] as DeviceConfig)
    expect(payloads.map((p) => p.id)).toEqual(['dev-ok', 'dev-fail'])
    expect(payloads[0]).toEqual({
      id: 'dev-ok', name: '温控器', template: '温控模板', bus: 'TCP-1',
      protocol: 'modbus-tcp', address: '7', slave_id: 7, address_map: null, interval: null,
    })
    expect(payloads[1]).toMatchObject({ id: 'dev-fail', address: '8', slave_id: 8 })

    expect(wrapper.findComponent(ImportResultPanel).props('title'))
      .toBe('成功导入 1 台设备，失败 1 台')
    const outcomes = tableRows(wrapper, 0)
    expect(outcomes).toHaveLength(2)
    expect(outcomes[0]).toMatchObject({ id: 'dev-ok', ok: true })
    expect(outcomes[1]).toMatchObject({ id: 'dev-fail', ok: false, error: '设备 dev-fail 已存在' })
    expect(wrapper.text()).toContain('设备 dev-fail 已存在')
    // 历史失败数 = 后端失败 1 + 本地无效 1，不能少报导致现场误以为脏行已导入。
    expect(tableRows(wrapper, 1)[0]).toMatchObject({ total: 3, success: 1, failed: 2 })
    expect(ElMessage.warning).toHaveBeenCalledWith('导入完成：成功 1 台，失败 1 台，详见下方结果')
  })

  it('设备 CSV 全部校验失败时拒绝创建任何设备', async () => {
    const wrapper = mountPage()
    await settle()
    await deviceToPreview(wrapper, [
      HEADER,
      ',dev-invalid,TCP-1,modbus-tcp,9,温控模板,',
    ].join('\n'))

    expect(devicePreviewProps(wrapper)).toMatchObject({ total: 1, valid: 0, invalid: 1 })
    await button(wrapper, '下一步').trigger('click')
    await settle()
    await button(wrapper, '确认导入').trigger('click')
    await settle()

    expect(mocks.createDevice).not.toHaveBeenCalled()
    expect(ElMessage.warning).toHaveBeenCalledWith('没有可导入的有效设备')
  })

  it('点位分支提供精简与完整 CSV 模板，避免现场手拼危险列名', async () => {
    const wrapper = mountPage()
    await settle()
    await switchTarget(wrapper, 'point')
    expect(wrapper.findComponent(PointImportBranch).exists()).toBe(true)

    await button(wrapper, '下载 CSV 模板').trigger('click')
    await button(wrapper, '下载完整字段模板').trigger('click')

    expect(mocks.downloadCsvText).toHaveBeenCalledTimes(2)
    expect(mocks.downloadCsvText.mock.calls[0]![0]).toContain('id,name,device_id')
    expect(mocks.downloadCsvText.mock.calls[0]![1]).toBe('points_template.csv')
    expect(mocks.downloadCsvText.mock.calls[1]![0]).toContain('ct_ratio')
    expect(mocks.downloadCsvText.mock.calls[1]![1]).toBe('points_template_full.csv')
  })

  it('粘贴 JSON 的部分无效行被拦截，确认后按原值批量提交有效点位', async () => {
    const wrapper = mountPage()
    await settle()
    await switchTarget(wrapper, 'point')
    await switchPointMode(wrapper, 'json')
    wrapper.findComponent(PointJsonInputStep).vm.$emit('update:text', JSON_PARTIAL)
    await settle()
    await button(wrapper, '校验数据').trigger('click')
    await settle()

    expect(ElMessage.warning).toHaveBeenCalledWith(expect.stringContaining('1 条点位校验失败（已忽略）'))
    expect(pointPreviewProps(wrapper)).toMatchObject({ total: 1, valid: 1, invalid: 0 })
    expect(pointPreviewProps(wrapper).rows[0]).toMatchObject({ id: 'p1', valid: true })

    await button(wrapper, '下一步：确认导入').trigger('click')
    await settle()
    await button(wrapper, '确认导入').trigger('click')
    await vi.waitFor(() => expect(mocks.batchImportPoints).toHaveBeenCalledOnce())

    const payload = mocks.batchImportPoints.mock.calls[0]![0] as PointConfig[]
    expect(payload).toHaveLength(1)
    expect(payload[0]).toMatchObject({
      id: 'p1', name: '温度', bus: 'bus1', protocol: 'modbus',
      address: '40001', slave_id: 1, interval: 10, on_change: false,
    })
    // JSON 路径不是 CSV 合并写，不能额外拉现有点位覆盖用户输入。
    expect(mocks.exportPoints).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('成功导入 1 个点位')
  })

  it('粘贴 JSON 全部无效时停在输入步，不发批量写请求', async () => {
    const wrapper = mountPage()
    await settle()
    await switchTarget(wrapper, 'point')
    await switchPointMode(wrapper, 'json')
    wrapper.findComponent(PointJsonInputStep).vm.$emit('update:text', JSON.stringify([{ id: 'bad-point' }]))
    await settle()
    await button(wrapper, '校验数据').trigger('click')
    await settle()

    expect(ElMessage.warning).toHaveBeenCalledWith('第 1 条 bus 字段必填且必须是非空字符串')
    expect(wrapper.findComponent(ImportValidatePreview).exists()).toBe(false)
    expect(wrapper.findAll('button').some((b) => b.text().trim() === '确认导入')).toBe(false)
    expect(mocks.batchImportPoints).not.toHaveBeenCalled()
  })
})
