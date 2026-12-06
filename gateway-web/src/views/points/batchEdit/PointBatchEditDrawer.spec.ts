import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElMessage } from 'element-plus'
import PointBatchEditDrawer from './PointBatchEditDrawer.vue'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import { mapIdFields } from '@/utils/case/keys'
import type { DeviceConfig, PointConfig } from '@/api/types'

const mocks = vi.hoisted(() => ({
  batchEditPoints: vi.fn(),
  exportPoints: vi.fn(),
  getPointAddressIndex: vi.fn(),
}))

vi.mock('@/api/acquisition/points', () => ({
  batchEditPoints: mocks.batchEditPoints,
  exportPoints: mocks.exportPoints,
  getPointAddressIndex: mocks.getPointAddressIndex,
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  }
})

function makePoint(overrides: Partial<PointConfig> = {}): PointConfig {
  return defaultPointConfig({
    id: 'p1', name: '电压', device_id: 'dev1', bus: 'bus1', protocol: 'modbus',
    address: '40001', slave_id: 1, interval: 5, ...overrides,
  })
}

const wrappers: VueWrapper[] = []

async function settle(): Promise<void> {
  await flushPromises()
  await nextTick()
}

async function mountDrawer(
  point = makePoint(),
  options: { mode?: 'edit' | 'generate' | 'wizard'; device?: DeviceConfig } = {},
) {
  const device = options.device ?? {
    id: 'dev1', name: '电表', bus: 'bus1', protocol: 'modbus', address: '1', slave_id: 1,
    template: '', address_map: null, interval: 1,
  }
  const wrapper = mount(PointBatchEditDrawer, {
    props: {
      modelValue: true,
      selection: options.mode ? [] : [mapIdFields(point)],
      points: options.mode ? [] : [point],
      selectedDevice: device.id,
      devices: [device],
      mode: options.mode ?? 'edit',
    },
    attachTo: document.body,
  })
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.exportPoints.mockResolvedValue({ total: 1, points: [makePoint()] })
  // 默认模拟旧网关：没有轻量寻址索引，预检退回 export。
  mocks.getPointAddressIndex.mockRejectedValue(new Error('404 not found'))
  mocks.batchEditPoints.mockResolvedValue({ status: 'ok', added: 0, updated: 1, deleted: 0 })
})

afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount())
  document.body.innerHTML = ''
})

describe('PointBatchEditDrawer', () => {
  it('逐格修改后只调用一次 batchEditPoints，并展示后端整批计数与提交回执', async () => {
    const wrapper = await mountDrawer()
    const nameInput = wrapper.get('input[aria-label="第 1 行 name"]')
    await nameInput.setValue('新电压')
    await settle()

    const submit = wrapper.findAll('button').find((b) => b.text().includes('一次提交'))
    expect(submit).toBeTruthy()
    await submit!.trigger('click')
    await settle()

    expect(mocks.batchEditPoints).toHaveBeenCalledTimes(1)
    const payload = mocks.batchEditPoints.mock.calls[0]![0] as {
      add: PointConfig[]; update: PointConfig[]; delete: string[]
    }
    expect(payload.add).toEqual([])
    expect(payload.update).toHaveLength(1)
    expect(payload.update[0]).toMatchObject({ id: 'p1', name: '新电压', device_id: 'dev1' })
    expect(payload.delete).toEqual([])
    expect(wrapper.text()).toContain('新增 0，修改 1，删除 0')
    expect(wrapper.emitted('submitted')).toHaveLength(1)
    expect(ElMessage.success).toHaveBeenCalledWith(expect.stringContaining('接受 1 项'))
  })

  it('展示逐项 skipped / error 与原因，而不是只报整批成功', async () => {
    mocks.batchEditPoints.mockResolvedValue({
      status: 'partial',
      accepted: 0,
      skipped: 1,
      errors: 0,
      saved: false,
      added: 0,
      updated: 0,
      deleted: 0,
      results: [{
        action: 'update',
        id: 'p1',
        status: 'skipped',
        reason_code: 'not_found',
        reason: '待更新 id 不存在，可能已被其它操作删除',
      }],
    })
    const wrapper = await mountDrawer()
    await wrapper.get('input[aria-label="第 1 行 name"]').setValue('新电压')
    await settle()

    const submit = wrapper.findAll('button').find((b) => b.text().includes('一次提交'))
    await submit!.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('接受 0，跳过 1，错误 0')
    const problems = wrapper.find('[data-testid="batch-result-problems"]')
    expect(problems.exists()).toBe(true)
    expect(problems.text()).toContain('not_found')
    expect(problems.text()).toContain('待更新 id 不存在')
    expect(wrapper.text()).toContain('需复核')
    expect(ElMessage.warning).toHaveBeenCalled()
  })

  it('DI 冲突逐项显示原因码、规范化 DI 和冲突点位，不被整批计数掩盖', async () => {
    mocks.batchEditPoints.mockResolvedValue({
      status: 'partial',
      accepted: 0,
      skipped: 0,
      errors: 1,
      saved: false,
      results: [{
        action: 'update',
        id: 'p1',
        status: 'error',
        reason_code: 'point_data_id_dup',
        reason: "点位 'p1' 的 DI 与 'p2' 重复",
        data_id: '00010000',
        conflict_with: 'p2',
      }],
    })
    const meterDevice: DeviceConfig = {
      id: 'dev1', name: '电表', bus: 'bus1', protocol: 'dlt645', address: '123456789012',
      slave_id: null, template: '', address_map: null, interval: 1,
    }
    const wrapper = await mountDrawer(
      makePoint({ protocol: 'dlt645', data_id: '00020000' }),
      { device: meterDevice },
    )
    await wrapper.get('input[aria-label="第 1 行 data_id"]').setValue('00010000')
    await settle()

    const submit = wrapper.findAll('button').find((b) => b.text().includes('一次提交'))
    await submit!.trigger('click')
    await settle()

    const problems = wrapper.find('[data-testid="batch-result-problems"]')
    expect(problems.text()).toContain('point_data_id_dup')
    expect(problems.text()).toContain("DI 与 'p2' 重复")
    // 重新读取核对后，表格行仍应保留后端原因码，而不是退化成通用“需复核”。
    expect(wrapper.text()).toContain('（point_data_id_dup）')
  })

  it('存在标红错误时禁止提交，不发请求', async () => {
    const wrapper = await mountDrawer()
    const busInput = wrapper.get('input[aria-label="第 1 行 bus"]')
    await busInput.setValue('')
    await settle()

    expect(wrapper.text()).toContain('bus 不能为空')
    const submit = wrapper.findAll('button').find((b) => b.text().includes('一次提交'))
    expect((submit!.element as HTMLButtonElement).disabled).toBe(true)
    expect(mocks.batchEditPoints).not.toHaveBeenCalled()
  })

  it('export 不可用时用轻量寻址索引做 ID 预检（含模板展开点位）', async () => {
    mocks.exportPoints.mockRejectedValue(new Error('forbidden: export scope required'))
    mocks.getPointAddressIndex.mockResolvedValue({
      total: 1,
      explicit_total: 0,
      template_total: 1,
      template_expanded: true,
      template_error: null,
      points: [
        { id: 'meter1_模板电量', device_id: 'meter1', protocol: 'dlt645', data_id: '00010000', address: '00010000', bus: 'COM2', name: '模板电量', source: 'template' },
      ],
    })
    const wrapper = await mountDrawer()
    await settle()

    expect(mocks.getPointAddressIndex).toHaveBeenCalledTimes(1)
    // 索引里没有 p1，说明预检确实使用索引而非当前清单/export。
    expect(wrapper.text()).toContain('待更新 id「p1」已不存在')
    expect(wrapper.text()).toContain('轻量寻址索引已读取，但完整点位导出失败')
  })

  it('向导新增表计行预填设备通信地址，data_id 保持独立且不改变旧 Modbus 默认值', async () => {
    const device: DeviceConfig = {
      id: 'meter1', name: '电表', bus: 'COM2', protocol: 'dlt645', address: '000000000001',
      slave_id: null, template: '', address_map: null, interval: 1,
    }
    const wrapper = await mountDrawer(makePoint(), { mode: 'wizard', device })
    const address = wrapper.get<HTMLInputElement>('input[aria-label="第 1 行 address"]')
    const dataId = wrapper.get<HTMLInputElement>('input[aria-label="第 1 行 data_id"]')
    expect(address.element.value).toBe('000000000001')
    expect(dataId.element.value).toBe('')

    const modbus = await mountDrawer()
    expect(modbus.get<HTMLInputElement>('input[aria-label="第 1 行 address"]').element.value).toBe('40001')
  })

  it('提交失败保留抽屉、输入和错误提示，不发出成功事件', async () => {
    mocks.batchEditPoints.mockRejectedValue(new Error('配置热重载失败'))
    const wrapper = await mountDrawer()
    await wrapper.get('input[aria-label="第 1 行 name"]').setValue('保留我')
    await settle()
    const submit = wrapper.findAll('button').find((b) => b.text().includes('一次提交'))
    await submit!.trigger('click')
    await settle()

    expect(wrapper.get<HTMLInputElement>('input[aria-label="第 1 行 name"]').element.value).toBe('保留我')
    expect(wrapper.emitted('submitted')).toBeUndefined()
    expect(ElMessage.error).toHaveBeenCalledWith(expect.stringContaining('配置热重载失败'))
  })
})
