import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import FilterToolbar, { type FilterField } from './FilterToolbar.vue'

/**
 * 查询/重置按钮是日志与审计页的唯一手动检索入口。
 * search/reset 一旦声明为 emits，监听器就不会再出现在 $attrs 里，
 * 因此「是否渲染按钮」必须依据 vnode.props 判断，否则按钮会整页消失。
 */
const fields: FilterField[] = [
  { key: 'kw', type: 'input', placeholder: '关键词' },
  { key: 'level', type: 'select', placeholder: '级别', options: ['info', 'error'] },
]

function mountToolbar(props: Record<string, unknown> = {}) {
  return mount(FilterToolbar, {
    props: { modelValue: { kw: '', level: '' }, fields, ...props },
  })
}

describe('FilterToolbar 查询/重置按钮', () => {
  it('父组件监听 @search 时必须渲染按钮，点击分别发出 search/reset', async () => {
    const wrapper = mountToolbar({ onSearch: () => {}, onReset: () => {} })

    const searchBtn = wrapper.findAll('button').find((b) => b.text().includes('查询'))
    const resetBtn = wrapper.findAll('button').find((b) => b.text().includes('重置'))
    expect(searchBtn, '监听 @search 时查询按钮必须存在').toBeTruthy()
    expect(resetBtn, '监听 @reset 时重置按钮必须存在').toBeTruthy()

    await searchBtn!.trigger('click')
    await resetBtn!.trigger('click')
    expect(wrapper.emitted('search')).toHaveLength(1)
    expect(wrapper.emitted('reset')).toHaveLength(1)
  })

  it('纯本地过滤（未监听 @search/@reset）时不渲染按钮', () => {
    const wrapper = mountToolbar()
    expect(wrapper.findAll('button').some((b) => b.text().includes('查询'))).toBe(false)
    expect(wrapper.findAll('button').some((b) => b.text().includes('重置'))).toBe(false)
  })

  it('输入框回车可触发查询，避免只能点按钮', async () => {
    const wrapper = mountToolbar({ onSearch: () => {} })
    await wrapper.get('input[placeholder="关键词"]').trigger('keyup.enter')
    expect(wrapper.emitted('search')).toHaveLength(1)
  })

  it('下拉字段变更立即下发新筛选值并触发查询', async () => {
    const wrapper = mountToolbar({ onSearch: () => {} })
    const select = wrapper.findComponent({ name: 'ElSelect' })
    select.vm.$emit('update:modelValue', 'error')
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({ kw: '', level: 'error' })
    expect(wrapper.emitted('search')).toHaveLength(1)
  })

  it('文本输入 300ms 防抖：连续键入只落最终值，避免每键一次路由写入与全量重算', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mountToolbar()
      const input = wrapper.get('input[placeholder="关键词"]')
      await input.setValue('a')
      await input.setValue('ab')
      await input.setValue('abc')

      // 防抖窗口内不落值
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      vi.advanceTimersByTime(299)
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()

      vi.advanceTimersByTime(1)
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      expect(wrapper.emitted('update:modelValue')![0]![0]).toEqual({ kw: 'abc', level: '' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('回车立即落地防抖中的输入，且不会在窗口结束时重复下发', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mountToolbar({ onSearch: () => {} })
      const input = wrapper.get('input[placeholder="关键词"]')
      await input.setValue('abc')
      await input.trigger('keyup.enter')

      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      expect(wrapper.emitted('update:modelValue')![0]![0]).toEqual({ kw: 'abc', level: '' })
      expect(wrapper.emitted('search')).toHaveLength(1)

      vi.advanceTimersByTime(300)
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      expect(wrapper.emitted('search')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('点「查询」前先落地防抖中的值，避免查到上一版条件', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mountToolbar({ onSearch: () => {} })
      await wrapper.get('input[placeholder="关键词"]').setValue('abc')
      await wrapper.findAll('button').find((b) => b.text().includes('查询'))!.trigger('click')

      expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({ kw: 'abc', level: '' })
      expect(wrapper.emitted('search')).toHaveLength(1)

      vi.advanceTimersByTime(300)
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      expect(wrapper.emitted('search')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('高级条件默认收起，生效数量与清除计数包含自定义控件', async () => {
    const advancedFields: FilterField[] = [
      ...fields,
      { key: 'slave', type: 'select', placeholder: '从站地址', advanced: true, options: ['1'] },
      { key: 'limit', type: 'select', placeholder: '条数', advanced: true, defaultValue: 200, options: [200] },
    ]
    const wrapper = mountToolbar({
      fields: advancedFields,
      modelValue: { kw: '', level: 'error', slave: '1', limit: 200 },
      extraActiveCount: 1,
      onClear: () => {},
    })

    expect(wrapper.text()).toContain('更多筛选')
    expect(wrapper.text()).toContain('清除筛选(3)')
    expect(wrapper.find('.advanced-fields').isVisible()).toBe(false)

    await wrapper.findAll('button').find((b) => b.text().includes('更多筛选'))!.trigger('click')
    expect(wrapper.text()).toContain('收起筛选')
    expect(wrapper.findAll('.advanced-fields .el-select')).toHaveLength(2)
    expect(wrapper.find('.advanced-fields').isVisible()).toBe(true)

    await wrapper.get('button.clear-filters-button').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({
      kw: '', level: '', slave: '', limit: 200,
    })
    expect(wrapper.emitted('clear')).toHaveLength(1)
  })
})
