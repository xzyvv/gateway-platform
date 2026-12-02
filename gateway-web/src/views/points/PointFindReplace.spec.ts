import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElCheckbox, ElMessage, ElSelect } from 'element-plus'

/**
 * 点位查找替换会直接批量改名 / 改地址 / 改单位，误写可能让采集与上报语义同时失真。
 * 本套件守住范围、预览、二次确认、空匹配和真实下发参数，不用快照替代交互断言。
 */
const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  apply: vi.fn(),
  confirm: vi.fn(),
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  }
})
vi.mock('@/api/acquisition/pointsOps', () => ({
  findReplaceSearchView: mocks.search,
  findReplaceApplyView: mocks.apply,
}))
vi.mock('@/utils/ui/confirm', () => ({ confirmAction: mocks.confirm }))

import PointFindReplace from './PointFindReplace.vue'
import type { SearchResultView } from '@/api/acquisition/pointsOps'

function makeResults(): SearchResultView[] {
  return [
    {
      id: 'p1', field: 'address', deviceName: '配电柜', pointName: 'A 相电压',
      oldValue: '40001', newValue: null, selected: false,
    },
    {
      id: 'p2', field: 'address', deviceName: '配电柜', pointName: 'B 相电压',
      oldValue: '40003', newValue: null, selected: false,
    },
  ]
}

async function settle() {
  await flushPromises()
  await nextTick()
}

function mountPage() {
  return mount(PointFindReplace)
}

function button(wrapper: ReturnType<typeof mountPage>, text: string) {
  const btn = wrapper.findAll('button').find((b) => b.text().trim() === text)
  expect(btn, `找不到按钮「${text}」`).toBeTruthy()
  return btn!
}

async function search(
  wrapper: ReturnType<typeof mountPage>,
  keyword = '4000',
  scope: 'all' | 'name' | 'address' | 'unit' = 'address',
) {
  await wrapper.get('input[placeholder="输入关键词"]').setValue(keyword)
  wrapper.findComponent(ElSelect).vm.$emit('update:modelValue', scope)
  await settle()
  await button(wrapper, '查找').trigger('click')
  await settle()
}

async function selectFirstRow(wrapper: ReturnType<typeof mountPage>) {
  const checkbox = wrapper.findAllComponents(ElCheckbox)[0]
  expect(checkbox, '匹配行必须提供勾选框').toBeTruthy()
  checkbox!.vm.$emit('update:modelValue', true)
  await settle()
}

async function prepareReplace(wrapper: ReturnType<typeof mountPage>) {
  await search(wrapper)
  await selectFirstRow(wrapper)
  await wrapper.get('input[placeholder="替换为"]').setValue('5000')
  await settle()
}

describe('PointFindReplace 点位查找替换', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.search.mockReset().mockImplementation(async () => makeResults())
    mocks.apply.mockReset().mockResolvedValue({ count: 1 })
    mocks.confirm.mockReset().mockResolvedValue(true)
  })

  it('空关键词禁止发起全库匹配，避免把漏填误认为零匹配', async () => {
    const wrapper = mountPage()
    await button(wrapper, '查找').trigger('click')
    await settle()

    expect(mocks.search).not.toHaveBeenCalled()
    expect(ElMessage.warning).toHaveBeenCalledWith('请先填写要查找的关键词')
    expect(wrapper.text()).not.toContain('匹配结果')
  })

  it('按点位地址范围查找，结果展示原值且替换前仅显示预览占位', async () => {
    const wrapper = mountPage()
    await search(wrapper)

    expect(mocks.search).toHaveBeenCalledWith('4000', 'address')
    expect(wrapper.text()).toContain('匹配结果（2 项，已选 0）')
    expect(wrapper.text()).toContain('A 相电压')
    expect(wrapper.text()).toContain('40001')
    expect(wrapper.text()).toContain('40003')
    // 尚未确认替换时不能提前伪装出“替换后”的值。
    expect(wrapper.findAll('.placeholder')).toHaveLength(2)
    expect(wrapper.findAll('.new')).toHaveLength(0)
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('零匹配给出明确空态，替换按钮保持禁用且不会发写请求', async () => {
    mocks.search.mockResolvedValueOnce([])
    const wrapper = mountPage()
    await wrapper.get('input[placeholder="替换为"]').setValue('5000')
    await search(wrapper, '不存在的地址')

    expect(wrapper.text()).toContain('匹配结果（0 项，已选 0）')
    expect(wrapper.text()).toContain('没有匹配的点位')
    expect(ElMessage.info).toHaveBeenCalledWith('找到 0 项匹配')
    expect(button(wrapper, '替换选中').attributes('disabled')).toBeDefined()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('二次确认取消后不生成替换值，也不调用写接口', async () => {
    mocks.confirm.mockResolvedValueOnce(false)
    const wrapper = mountPage()
    await prepareReplace(wrapper)
    await button(wrapper, '替换选中').trigger('click')
    await settle()

    expect(mocks.confirm).toHaveBeenCalledWith({
      message: '将把已选 1 个点位的「点位地址」中「4000」替换为「5000」。此操作不可撤销，确定继续吗？',
      title: '批量替换确认',
      confirmText: '确认替换',
    })
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(wrapper.findAll('.new')).toHaveLength(0)
    expect(mocks.search).toHaveBeenCalledTimes(1)
  })

  it('确认后仅选中行生成新值，地址字段与替换文本原样下发并刷新', async () => {
    let resolveApply!: (value: { count: number }) => void
    mocks.apply.mockImplementationOnce(() => new Promise<{ count: number }>((resolve) => {
      resolveApply = resolve
    }))
    const wrapper = mountPage()
    await prepareReplace(wrapper)
    await button(wrapper, '替换选中').trigger('click')
    await settle()

    // 请求未返回时先核对页面预览，防止预览与真正写参使用两套算法。
    expect(wrapper.find('.new').text()).toBe('50001')
    expect(mocks.apply).toHaveBeenCalledTimes(1)
    const [targets, field, from, to] = mocks.apply.mock.calls[0]! as [
      SearchResultView[], string, string, string,
    ]
    expect(field).toBe('address')
    expect(from).toBe('4000')
    expect(to).toBe('5000')
    // 写接口只接收本组选中行，未选中的行不下发
    expect(targets.map((row) => row.id)).toEqual(['p1'])
    expect(targets[0]).toMatchObject({ id: 'p1', oldValue: '40001', newValue: '50001' })

    resolveApply({ count: 1 })
    await settle()
    expect(ElMessage.success).toHaveBeenCalledWith('已替换 1 项')
    expect(mocks.search).toHaveBeenCalledTimes(2)
  })

  it('「全部」范围按每行实际命中字段分组替换，地址命中行不再被写成名称字段', async () => {
    mocks.search.mockImplementation(async () => [
      {
        id: 'p1', field: 'address', deviceName: '配电柜', pointName: 'A 相电压',
        oldValue: '40001', newValue: null, selected: false,
      },
      {
        id: 'p2', field: 'name', deviceName: '配电柜', pointName: '4000 电表',
        oldValue: '4000 电表', newValue: null, selected: false,
      },
    ])
    const wrapper = mountPage()
    await search(wrapper, '4000', 'all')
    const boxes = wrapper.findAllComponents(ElCheckbox)
    expect(boxes).toHaveLength(2)
    boxes[0]!.vm.$emit('update:modelValue', true)
    boxes[1]!.vm.$emit('update:modelValue', true)
    await wrapper.get('input[placeholder="替换为"]').setValue('5000')
    await settle()
    await button(wrapper, '替换选中').trigger('click')
    await settle()

    expect(mocks.confirm).toHaveBeenCalledWith({
      message: '将把已选 2 个点位的各自命中的字段（点位地址 1 项、点位名称 1 项）中「4000」替换为「5000」。此操作不可撤销，确定继续吗？',
      title: '批量替换确认',
      confirmText: '确认替换',
    })
    expect(mocks.apply).toHaveBeenCalledTimes(2)
    const calls = mocks.apply.mock.calls as [SearchResultView[], string, string, string][]
    expect(calls[0]![0].map((row) => row.id)).toEqual(['p1'])
    expect(calls[0]![1]).toBe('address')
    expect(calls[1]![0].map((row) => row.id)).toEqual(['p2'])
    expect(calls[1]![1]).toBe('name')
    expect(ElMessage.success).toHaveBeenCalledWith('已替换 2 项')
  })

  it('结果已勾选后清空关键词仍禁止替换，避免把现场字段整片清空', async () => {
    const wrapper = mountPage()
    await prepareReplace(wrapper)
    await wrapper.get('input[placeholder="输入关键词"]').setValue('')
    await settle()

    // 按钮此时仍可点，业务守卫必须真正拦截，不能只靠前期 disabled 状态。
    expect(button(wrapper, '替换选中').attributes('disabled')).toBeUndefined()
    await button(wrapper, '替换选中').trigger('click')
    await settle()

    expect(ElMessage.warning).toHaveBeenCalledWith('查找关键词不能为空，否则会清空所选点位的字段内容')
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('替换接口失败时可见报错、不刷新结果且不谎报成功', async () => {
    mocks.apply.mockRejectedValueOnce(new Error('配置被占用'))
    const wrapper = mountPage()
    await prepareReplace(wrapper)
    await button(wrapper, '替换选中').trigger('click')
    await settle()

    expect(ElMessage.error).toHaveBeenCalledWith('替换失败，请稍后重试')
    expect(ElMessage.success).not.toHaveBeenCalled()
    expect(mocks.search).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.new').text()).toBe('50001')
  })
})
