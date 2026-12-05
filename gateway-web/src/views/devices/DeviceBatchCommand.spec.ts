// BatchCommand.vue 冒烟测试：批量读写命令是核心写操作页（向 4 步向导下发指令）。
// mock 三个数据源（设备/点位/即时读写），验证挂载加载与向导骨架。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { listDevices } from '@/api/acquisition/devices'
import { listPointsBatch } from '@/api/acquisition/points'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import BatchCommand from './DeviceBatchCommand.vue'
import type { PointConfig } from '@/api/types'

// vi.hoisted：vi.mock 工厂被提升到文件顶部执行，工厂内直接引用顶层 const 会 TDZ 报错，
// 必须用 vi.hoisted 让 mock 函数与 vi.mock 一起提升。
const { readPointNow, writePoints } = vi.hoisted(() => ({
  readPointNow: vi.fn(async () => ({ status: 'ok', value: 20 })),
  writePoints: vi.fn(async (writes: { id: string; value: number }[]) => ({
    status: 'ok',
    total: writes.length,
    succeeded: writes.length,
    failed: 0,
    results: writes.map((w) => ({ point_id: w.id, status: 'ok', value: w.value })),
  })),
}))

vi.mock('@/api/acquisition/devices', () => ({
  listDevices: vi.fn(async () => [
    { id: 'dev_1', name: '电表1' },
    { id: 'dev_2', name: '温控器2' },
  ]),
}))

vi.mock('@/api/acquisition/points', async () => {
  const actual = await vi.importActual<typeof import('@/api/acquisition/points')>('@/api/acquisition/points')
  return {
    ...actual,
    BATCH_POINTS_MAX_DEVICES: 200,
    listPointsBatch: vi.fn(async (deviceIds: string[]) => ({
      items: deviceIds.map((deviceId) => ({ id: `${deviceId}_p1`, name: '温度', device_id: deviceId })),
      missingDeviceIds: [],
    })),
    readPointNow,
    writePoints,
  }
})

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }
})

async function settle() {
  await flushPromises()
  await nextTick()
}

describe('BatchCommand.vue 冒烟', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('挂载渲染向导，下一步后显示已加载的待选点位', async () => {
    const wrapper = mount(BatchCommand)
    await settle()

    // step 0：选择操作
    expect(wrapper.text()).toContain('选择操作')
    expect(wrapper.text()).toContain('批量读取')

    // step 0 → step 1：待选列表（每台设备的全部点位）
    const nextBtn = wrapper.findAll('button').find((b) => b.text().includes('下一步'))
    expect(nextBtn, '未找到「下一步」按钮').toBeTruthy()
    await nextBtn!.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('温度')
    expect(wrapper.text()).toContain('电表1')
    wrapper.unmount()
  })

  it('listPointsBatch 一次加载全部设备，不再逐设备 N+1 请求', async () => {
    const { listPointsBatch } = await import('@/api/acquisition/points')
    mount(BatchCommand)
    await settle()

    expect(listPointsBatch).toHaveBeenCalledTimes(1)
    expect(listPointsBatch).toHaveBeenCalledWith(['dev_1', 'dev_2'])
  })

  it('设备超过 200 台时按上限分批，而不是退回逐设备请求', async () => {
    vi.mocked(listDevices).mockResolvedValueOnce(
      Array.from({ length: 201 }, (_, i) => ({ id: `dev_${i}`, name: `设备${i}` })) as Awaited<ReturnType<typeof listDevices>>,
    )
    mount(BatchCommand)
    await settle()

    expect(listPointsBatch).toHaveBeenCalledTimes(2)
    expect(vi.mocked(listPointsBatch).mock.calls[0]![0]).toHaveLength(200)
    expect(vi.mocked(listPointsBatch).mock.calls[1]![0]).toEqual(['dev_200'])
  })

  it('响应标记缺失设备：列出失败设备、阻止下一步，重试完整后可继续', async () => {
    const { listPointsBatch } = await import('@/api/acquisition/points')
    const item: Pick<PointConfig, 'id' | 'name' | 'device_id'> = {
      id: 'dev_1_p1',
      name: '温度',
      device_id: 'dev_1',
    }
    vi.mocked(listPointsBatch).mockResolvedValueOnce({
      items: [item as PointConfig],
      missingDeviceIds: ['dev_2'],
    })
    const wrapper = mount(BatchCommand)
    await settle()

    await wrapper.findAll('button').find((b) => b.text().includes('下一步'))!.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('目标清单不完整：1 台设备的点位加载失败')
    expect(wrapper.text()).toContain('温控器2')
    expect(wrapper.text()).toContain('设备不存在或已被删除')

    // 即使把成功设备的点位全部加入，也不能在失败设备未恢复时进入确认页。
    await wrapper.findAll('button').find((b) => b.text().includes('全部加入'))!.trigger('click')
    const next = wrapper.findAll('button').find((b) => b.text().includes('下一步'))!
    expect(next.attributes('disabled')).toBeDefined()

    await wrapper.findAll('button').find((b) => b.text().includes('重新加载目标'))!.trigger('click')
    await settle()
    expect(wrapper.text()).not.toContain('目标清单不完整')
    // 重试不会替用户自动全选；原已选目标保留，新恢复的设备仍需显式加入。
    expect(wrapper.text()).toContain('已选目标 (1)')
    const retryNext = wrapper.findAll('button').find((b) => b.text().includes('下一步'))!
    expect(retryNext.attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('批量点位请求失败：整批设备列为失败，避免把请求错误当成空点位', async () => {
    const { listPointsBatch } = await import('@/api/acquisition/points')
    vi.mocked(listPointsBatch).mockRejectedValueOnce(new Error('查询超时'))
    const wrapper = mount(BatchCommand)
    await settle()

    await wrapper.findAll('button').find((b) => b.text().includes('下一步'))!.trigger('click')
    await settle()
    expect(wrapper.text()).toContain('目标清单不完整：2 台设备的点位加载失败')
    expect(wrapper.text()).toContain('查询超时')
    expect(wrapper.findAll('button').find((b) => b.text().includes('下一步'))!.attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('设备清单整体失败：不静默成空列表，重试成功前禁止继续', async () => {
    const { listDevices } = await import('@/api/acquisition/devices')
    vi.mocked(listDevices).mockRejectedValueOnce(new Error('网关配置不可用'))
    const wrapper = mount(BatchCommand)
    await settle()

    await wrapper.findAll('button').find((b) => b.text().includes('下一步'))!.trigger('click')
    await settle()
    expect(wrapper.text()).toContain('设备清单加载失败，已阻止继续执行')
    expect(wrapper.text()).toContain('网关配置不可用')
    expect(wrapper.findAll('button').find((b) => b.text().includes('下一步'))!.attributes('disabled')).toBeDefined()

    await wrapper.findAll('button').find((b) => b.text().includes('重新加载目标'))!.trigger('click')
    await settle()
    expect(wrapper.text()).not.toContain('设备清单加载失败')
    wrapper.unmount()
  })

  it('批量读取走真实即时读取接口', async () => {
    const wrapper = mount(BatchCommand)
    await settle()

    // 选操作 → 选目标（全部加入）→ 确认 → 执行
    const nextBtns = wrapper.findAll('button').filter((b) => b.text().includes('下一步'))
    await nextBtns[0]!.trigger('click')
    await settle()
    const addAllBtn = wrapper.findAll('button').find((b) => b.text().includes('全部加入'))
    expect(addAllBtn).toBeTruthy()
    await addAllBtn!.trigger('click')
    await settle()
    const nextBtns2 = wrapper.findAll('button').filter((b) => b.text().includes('下一步'))
    await nextBtns2[nextBtns2.length - 1]!.trigger('click')
    await settle()

    const execBtn = wrapper.findAll('button').find((b) => b.text().includes('执行'))
    expect(execBtn).toBeTruthy()
    await execBtn!.trigger('click')
    await settle()

    expect(readPointNow).toHaveBeenCalled()
    expect(wrapper.text()).toContain('执行完成')
    wrapper.unmount()
  })

  // B2：批量写入不再逐点拼端点，整批一次调用统一入口 writePoints，
  // 单/批分发由后端按条数决定（前端只传数组）。
  it('批量写入整批一次调用统一入口 writePoints', async () => {
    const wrapper = mount(BatchCommand)
    await settle()

    // step 0：切到「批量写入」并填写写入值
    const radios = wrapper.findAll('.el-radio-button input')
    expect(radios.length).toBe(2)
    await radios[1]!.setValue(true)
    await settle()
    const valueInput = wrapper.find('input[placeholder="请输入要写入的数值"]')
    expect(valueInput.exists()).toBe(true)
    await valueInput.setValue('42')
    await settle()

    await wrapper.findAll('button').find((b) => b.text().includes('下一步'))!.trigger('click')
    await settle()
    await wrapper.findAll('button').find((b) => b.text().includes('全部加入'))!.trigger('click')
    await settle()
    const nextBtns = wrapper.findAll('button').filter((b) => b.text().includes('下一步'))
    await nextBtns[nextBtns.length - 1]!.trigger('click')
    await settle()
    await wrapper.findAll('button').find((b) => b.text().includes('执行'))!.trigger('click')
    await settle()

    expect(writePoints).toHaveBeenCalledTimes(1)
    // 第二个参数为写上下文（操作人/幂等键）；批量命令不填时为空对象
    expect(writePoints).toHaveBeenCalledWith(
      [
        { id: 'dev_1_p1', value: 42 },
        { id: 'dev_2_p1', value: 42 },
      ],
      {},
    )
    expect(readPointNow).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('执行完成')
    wrapper.unmount()
  })
})
